using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;

namespace AgentLink;

// The Link service session is read-only. An explicit member-center sign-in
// is scoped to this dialog and never replaces the running Link account.
internal sealed class MemberDeviceManager : Window
{
    private readonly HttpClient http;
    private readonly StackPanel rows = new();
    private readonly TextBlock notice = new() { TextWrapping = TextWrapping.Wrap, Margin = new(0, 10, 0, 10) };
    private readonly string member;
    private readonly string? target;
    private string? instance;
    private bool busy;

    internal static Uri? Center(string? origin) =>
        Uri.TryCreate(origin, UriKind.Absolute, out var uri) && uri.Scheme == "https" && uri.IsDefaultPort &&
        uri.UserInfo.Length == 0 && uri.PathAndQuery == "/" && uri.Fragment.Length == 0 &&
        uri.Host is "api.steercrew.com" or "stg-api.steercrew.com" or "dev-api.steercrew.com"
            ? new Uri(uri, "/api/daily/v1/") : null;

    internal MemberDeviceManager(Uri center, string member, string? target)
    {
        this.member = member;
        this.target = target;
        http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false })
            { BaseAddress = center, Timeout = TimeSpan.FromSeconds(15) };
        Title = "会员设备管理";
        Width = 600;
        Height = 460;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        var panel = new DockPanel { Margin = new(22) };
        DockPanel.SetDock(notice, Dock.Top);
        panel.Children.Add(notice);
        panel.Children.Add(new ScrollViewer { Content = rows, VerticalScrollBarVisibility = ScrollBarVisibility.Auto });
        Content = panel;
        notice.Text = $"请验证当前会员账号，查看设备接入时间和管理权限。账号密码不会保存。\n{center.Host}";
        var name = new TextBox { Padding = new(6), MaxLength = 254 };
        var password = new PasswordBox { Padding = new(6), MaxLength = 512 };
        var signIn = new Button { Content = "验证并查看设备", Padding = new(14, 7, 14, 7),
            HorizontalAlignment = HorizontalAlignment.Left, IsDefault = true, Margin = new(0, 15, 0, 0) };
        rows.Children.Add(new TextBlock { Text = "会员邮箱", Margin = new(0, 10, 0, 5) });
        rows.Children.Add(name);
        rows.Children.Add(new TextBlock { Text = "密码", Margin = new(0, 10, 0, 5) });
        rows.Children.Add(password);
        rows.Children.Add(signIn);
        signIn.Click += async (_, _) => await RunAsync(async () =>
        {
            if (string.IsNullOrWhiteSpace(name.Text) || password.Password.Length == 0)
                throw new IOException("请输入会员邮箱和密码。");
            notice.Text = "正在验证会员身份…";
            var login = SendAsync(HttpMethod.Post, "auth/login", new { username = name.Text.Trim(), password = password.Password });
            password.Clear();
            await login;
            var state = await SendAsync(HttpMethod.Get, "member/center/session");
            if ((bool?)state["authenticated"] != true) throw new IOException("会员身份验证失败。");
            http.DefaultRequestHeaders.Remove("X-CSRF-Token");
            http.DefaultRequestHeaders.Remove("X-Daily-Generation");
            http.DefaultRequestHeaders.Add("X-CSRF-Token", (string?)state["csrfToken"]);
            http.DefaultRequestHeaders.Add("X-Daily-Generation", state["generation"]?.ToString());
            var session = await SendAsync(HttpMethod.Post, "member/session",
                new { clientId = "daily-member-web", scopes = new[] { "member:read", "account:manage" } });
            if ((string?)session["memberId"] != member || (string?)session["accessToken"] is not { Length: > 0 } token)
                throw new IOException("请使用与本机 Link 相同的会员账号。");
            http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
            await CheckAccountAsync();
            await LoadRowsAsync();
        });
        Closing += (_, e) => e.Cancel = busy;
        Closed += async (_, _) =>
        {
            if (!http.DefaultRequestHeaders.Contains("X-Daily-Generation")) { http.Dispose(); return; }
            http.DefaultRequestHeaders.Authorization = null;
            try { await SendAsync(HttpMethod.Post, "member/center/logout", new { }); }
            catch (Exception e) when (Expected(e)) { }
            finally { http.Dispose(); }
        };
    }

    private static bool Expected(Exception e) => e is HttpRequestException or IOException or OperationCanceledException
        or JsonException or InvalidOperationException or FormatException;

    private async Task RunAsync(Func<Task> work)
    {
        if (busy) return;
        busy = true;
        rows.IsEnabled = false;
        try { await work(); }
        catch (Exception e) when (Expected(e))
        {
            notice.Text = e is IOException ? e.Message : "操作未确认，请重新打开设备列表核对。";
        }
        finally { busy = false; rows.IsEnabled = true; }
    }

    private async Task<JsonObject> SendAsync(HttpMethod method, string path, object? body = null, bool mutation = false)
    {
        using var request = new HttpRequestMessage(method, path);
        if (body != null) request.Content = JsonContent.Create(body);
        if (mutation) request.Headers.Add("Idempotency-Key", Guid.NewGuid().ToString("N"));
        using var response = await http.SendAsync(request);
        if (!response.IsSuccessStatusCode) throw new IOException(path == "auth/login" ?
            "验证失败，请检查账号和密码。" : "会员操作未确认，请刷新列表核对。");
        return await response.Content.ReadFromJsonAsync<JsonObject>() ?? throw new IOException("会员服务返回空结果。");
    }

    private async Task CheckAccountAsync()
    {
        var status = await LinkProtocol.CallAsync(new("status"));
        if (!status.Ok || (string?)status.Data?["memberId"] != member ||
            Center((string?)status.Data?["memberServiceOrigin"]) != http.BaseAddress)
            throw new IOException("会员账号已切换，请重新打开设备列表。");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(14));
        var page = await LinkProtocol.CallFilesAsync(new("memberDeviceDirectory", "0"), timeout.Token);
        if (!page.Ok || (string?)page.Data?["instance"] is not { Length: > 0 } current ||
            instance != null && instance != current) throw new IOException("无法确认本机身份，请稍后重试。");
        instance = current;
    }

    private async Task LoadRowsAsync()
    {
        var devices = new List<JsonObject>();
        var offset = 0;
        do
        {
            var page = await SendAsync(HttpMethod.Get, $"member/center/devices?status=active&limit=80&cursor={offset}");
            if (page["items"] is not JsonArray items) throw new IOException("设备列表读取失败。");
            devices.AddRange(items.OfType<JsonObject>());
            if (page["nextCursor"] == null) break;
            if (!int.TryParse((string?)page["nextCursor"], out var next) || next <= offset)
                throw new IOException("设备列表分页错误。");
            offset = next;
        } while (true);
        notice.Text = "会员设备 · " + devices.Count;
        rows.Children.Clear();
        foreach (var d in devices.OrderByDescending(d => target == (string?)d["deviceId"]))
        {
            var name = (string?)d["name"] ?? "设备";
            var os = (string?)d["platform"];
            var description = string.Join(" · ", new[] { LinkWindow.PlatformName(os) ?? os ?? (string?)d["kind"],
                (string?)d["osVersion"], (string?)d["clientLabel"], (string?)d["appVersion"] }.Where(s => !string.IsNullOrWhiteSpace(s)));
            if ((string?)d["kind"] == "phone" && (string?)d["deviceId"] is { Length: > 0 } phoneId)
                description += " · 登记尾号 " + phoneId[^Math.Min(8, phoneId.Length)..];
            var time = DateTimeOffset.TryParse((string?)d["registeredAt"], out var date)
                ? date.ToLocalTime().ToString("yyyy-MM-dd HH:mm") : "未记录";
            var self = (string?)d["agentInstanceId"] == instance;
            var row = new DockPanel { Margin = new(0, 8, 0, 8) };
            if (Removal(d, instance!) is { } op)
            {
                var remove = new Button { Content = op.Local ? "移除记录" : "删除设备", Padding = new(10, 4, 10, 4),
                    VerticalAlignment = VerticalAlignment.Center };
                DockPanel.SetDock(remove, Dock.Right);
                row.Children.Add(remove);
                remove.Click += async (_, _) =>
                {
                    var effect = op.Local ? "仅移除此本地记录。" : "该设备的会员访问权限将被撤销。";
                    if (MessageBox.Show(this, $"确认移除 {name}？\n{description}\n接入时间 {time}\n{effect}",
                        "会员设备管理", MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) != MessageBoxResult.Yes) return;
                    await RunAsync(async () =>
                    {
                        await CheckAccountAsync();
                        var reply = await SendAsync(op.Local ? HttpMethod.Delete : HttpMethod.Post, op.Path,
                            op.Local ? null : new { revision = op.Revision }, true);
                        if (!Confirmed(reply, op.Id, op.Local)) throw new IOException("删除结果未确认，请刷新核对。");
                        await LoadRowsAsync();
                    });
                };
            }
            row.Children.Add(new TextBlock { Text = name + (self ? " · 本机" : "") + "\n" + description + "\n接入时间 " + time,
                TextWrapping = TextWrapping.Wrap, LineHeight = 21 });
            rows.Children.Add(row);
        }
    }

    internal static (string Id, string Path, bool Local, int Revision)? Removal(JsonObject d, string instance)
    {
        if (string.IsNullOrWhiteSpace(instance) || (string?)d["agentInstanceId"] == instance ||
            (string?)d["deviceId"] is not { Length: > 0 } id || id == "agent:" + instance || id is "." or ".." ||
            (string?)d["authorization"] != "active" || d["actions"] is not JsonArray actions) return null;
        var local = actions.Any(a => (string?)a == "remove_local");
        if (!local && !actions.Any(a => (string?)a is "revoke" or "revoke_file_access")) return null;
        var escaped = Uri.EscapeDataString(id);
        return (id, local ? $"member/center/local-devices/{escaped}" : $"member/center/devices/{escaped}/revoke",
            local, (int?)d["revision"] ?? 1);
    }

    internal static bool Confirmed(JsonObject response, string id, bool local) =>
        (string?)response["deviceId"] == id &&
        (local ? (bool?)response["removed"] == true : (string?)response["status"] == "revoked");
}
