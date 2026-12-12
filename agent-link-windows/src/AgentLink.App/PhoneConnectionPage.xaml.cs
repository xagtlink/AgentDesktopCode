using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;

namespace AgentLink;

public partial class PhoneConnectionPage : UserControl
{
    private const string DownloadUrl = "https://api.steercrew.com/downloads/ControlAndroid.apk";
    private readonly DispatcherTimer refresh = new() { Interval = TimeSpan.FromSeconds(1) };
    private readonly Action<string> navigate;
    private bool reading;
    private bool writing;
    private bool requestOnOpen;
    private string? target;
    private string? invite;
    private string? inviteId;
    private long expires;
    private string? requestSnapshot;

    internal PhoneConnectionPage(Action<string> navigate)
    {
        this.navigate = navigate;
        InitializeComponent();
        TestConnection.Content = ConnectionTestWindow.Label;
        DownloadQr.SetContent(DownloadUrl);
        IsVisibleChanged += (_, _) =>
        {
            if (IsVisible) refresh.Start();
            else refresh.Stop();
        };
        refresh.Tick += async (_, _) => await RefreshAsync();
    }

    internal void Open(string section)
    {
        target = section;
        requestOnOpen = section is "pair" or "download";
        Notice.Text = "";
        _ = RefreshAsync();
    }

    private async Task RefreshAsync()
    {
        if (reading || writing || !IsVisible) return;
        reading = true;
        try
        {
            var reply = await LinkProtocol.CallAsync(new("status"));
            var state = reply.Ok ? reply.Data?.Deserialize<LinkStatus>(LinkProtocol.Json) : null;
            if (state is null) { ShowUnavailable(); return; }
            Computer.Text = state.Ready && state.Enabled ? state.Computer + " · 本机" : state.Message;
            var slotsUsed = state.PairingSlotsUsed ?? state.DeviceCount;
            CapacityNotice.Visibility = state.Ready && slotsUsed >= LinkProtocol.DeviceSlotCap
                ? Visibility.Visible : Visibility.Collapsed;
            CapacityNotice.Text = $"配对名额已满（{slotsUsed}/{LinkProtocol.DeviceSlotCap}）。可在「已配对手机」中解除配对。";
            var member = state.MemberSignedIn;
            var canPair = state.Ready && state.Enabled && !member;
            AutoApprove.IsEnabled = canPair;
            AutoApprove.IsChecked = !state.PairingApprovalRequired;
            ApprovalPreference.Visibility = member ? Visibility.Collapsed : Visibility.Visible;
            ApprovalHint.Text = state.PairingApprovalRequired
                ? "手机从附近设备发起连接时，在这台电脑上核对校验码并批准。扫码直接配对。"
                : "从附近设备连接时，使用本机配对码即可自动通过。";
            CodeFrame.Visibility = member ? Visibility.Collapsed : Visibility.Visible;
            Renew.Visibility = Copy.Visibility = member ? Visibility.Collapsed : Visibility.Visible;
            Member.Visibility = MemberHint.Visibility = member ? Visibility.Visible : Visibility.Collapsed;
            Acs.Visibility = canPair && state.AcsSessionCreate ? Visibility.Visible : Visibility.Collapsed;
            Renew.IsEnabled = canPair;
            PairHint.Text = member
                ? state.MemberState switch
                {
                    "LINKED" => "会员已登录 · 自动连接",
                    "ERROR" => "会员连接暂不可用，请查看会员信息。",
                    _ => "正在建立会员连接…",
                }
                : "打开 Control App 扫一扫 · 手机和电脑在同一局域网";
            if (!canPair)
            {
                ClearInvite(state.Ready ? "手机连接已关闭" : "正在等待本机后台…");
                if (member) requestOnOpen = false;
            }
            else if (requestOnOpen)
            {
                requestOnOpen = false;
                if (invite is null || TimeLeft() <= 0) await GenerateAsync();
            }
            if (!member && invite is null && CodeStatus.Text.Length == 0) CodeStatus.Text = "生成配对码后，用 Control 扫码。";
            if (invite is not null)
            {
                var minutes = TimeLeft();
                if (minutes <= 0) ClearInvite("配对码已过期");
                else Expiry.Text = $"剩余 {minutes} 分钟";
            }
            if (state.Ready && (state.PendingCount > 0 || inviteId is not null || target == "requests"))
            {
                var requests = await LinkProtocol.CallAsync(new("requests"));
                if (requests.Ok && requests.Data is JsonArray rows)
                {
                    var claimed = inviteId is null ? null : rows.FirstOrDefault(row => Field(row, "inviteId") == inviteId);
                    if (claimed is not null) ClearInvite(Field(claimed, "state") switch
                    {
                        "PENDING" => "已收到配对请求，请核对后批准。",
                        "REDEEMED" => "手机已配对 · 可为下一台手机生成新码",
                        _ => "配对码已使用 · 可为下一台手机生成新码",
                    });
                    RenderRequests(rows);
                }
            }
            else RenderRequests([]);
            if (target is { } section)
            {
                target = null;
                if (section == "requests") RequestsSection.BringIntoView();
                else if (section == "download") DownloadCard.BringIntoView();
                else Scroller.ScrollToTop();
            }
        }
        catch (Exception error) when (MainWindow.IsUnavailable(error)) { ShowUnavailable(); }
        finally { reading = false; }
    }

    private async Task GenerateAsync()
    {
        Renew.IsEnabled = Copy.IsEnabled = Acs.IsEnabled = false;
        ClearInvite("正在生成配对码…");
        try
        {
            var reply = await LinkProtocol.CallAsync(new("invite", Args: new JsonObject { ["createAcs"] = Acs.IsChecked == true }));
            if (!reply.Ok || reply.Data is not JsonObject payload)
            {
                CodeStatus.Text = reply.Error ?? "生成失败，请重试。";
                return;
            }
            expires = payload["expiresAt"]!.GetValue<long>();
            inviteId = Field(payload, "inviteId");
            var pairingCode = Field(payload, "pairingCode");
            payload.Remove("pairingCode");
            invite = payload.ToJsonString(LinkProtocol.Json);
            InviteQr.SetContent(invite);
            CodeStatus.Text = "";
            Expiry.Text = $"剩余 {TimeLeft()} 分钟";
            TypedCode.Text = pairingCode ?? "";
            Copy.IsEnabled = true;
        }
        finally { Acs.IsEnabled = Renew.IsEnabled = true; }
    }

    private int TimeLeft() => (int)Math.Ceiling((expires - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) / 60_000d);

    private void ClearInvite(string message)
    {
        if (invite is not null) InviteQr.SetContent(null);
        invite = inviteId = null;
        CodeStatus.Text = message;
        Expiry.Text = TypedCode.Text = "";
        Copy.IsEnabled = false;
    }

    private void ShowUnavailable()
    {
        AutoApprove.IsEnabled = Renew.IsEnabled = false;
        Computer.Text = "正在等待本机后台…";
        CapacityNotice.Visibility = Visibility.Collapsed;
        if (invite is null) CodeStatus.Text = "后台暂不可用，请稍后重试。";
    }

    private void RenderRequests(JsonArray rows)
    {
        var pending = rows.OfType<JsonObject>().Where(row => Field(row, "state") == "PENDING").ToArray();
        var snapshot = string.Join('|', pending.Select(row => Field(row, "pairingRequestId")));
        if (snapshot == requestSnapshot) return;
        requestSnapshot = snapshot;
        Requests.Children.Clear();
        if (pending.Length == 0) Requests.Children.Add(Hint("暂无待批准的请求"));
        foreach (var request in pending)
        {
            if (Field(request, "pairingRequestId") is not { } id) continue;
            var label = Field(request, "label") ?? "手机";
            var words = Field(request, "checkWords") ?? "";
            var row = new DockPanel { Margin = new(0, 7, 0, 0) };
            var actions = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            DockPanel.SetDock(actions, Dock.Right);
            var reject = Decision("拒绝", "reject", id, label);
            var approve = Decision("批准配对", "approve", id, label);
            approve.SetResourceReference(BackgroundProperty, "LinkAccent");
            approve.SetResourceReference(ForegroundProperty, "LinkOnAccent");
            actions.Children.Add(reject);
            actions.Children.Add(approve);
            row.Children.Add(actions);
            var detail = new StackPanel();
            detail.Children.Add(new TextBlock { Text = label, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
            detail.Children.Add(Hint("核对手机上的校验码  " + words));
            row.Children.Add(detail);
            Requests.Children.Add(row);
        }
    }

    private static string? Field(JsonNode? node, string key) => node?[key]?.GetValue<string>();

    private static TextBlock Hint(string text)
    {
        var hint = new TextBlock { Text = text, FontSize = 12, TextWrapping = TextWrapping.Wrap };
        hint.SetResourceReference(ForegroundProperty, "LinkSecondary");
        return hint;
    }

    private Button Decision(string text, string operation, string id, string label)
    {
        var button = new Button { Content = text, Padding = new(9, 5, 9, 5), Margin = new(5, 0, 0, 0) };
        button.ToolTip = label;
        button.Click += async (_, _) => await ChangeAsync(new(operation, id),
            operation == "approve" ? $"已批准 {label}" : $"已拒绝 {label} 的配对请求");
        return button;
    }

    private async Task ChangeAsync(LinkRequest request, string? success = null)
    {
        if (writing) return;
        writing = true;
        AutoApprove.IsEnabled = Requests.IsEnabled = false;
        try
        {
            var reply = await LinkProtocol.CallAsync(request);
            Notice.Text = reply.Ok ? success ?? "" : reply.Error ?? "操作失败，请重试。";
        }
        catch (Exception error) when (MainWindow.IsUnavailable(error)) { Notice.Text = "后台暂不可用，请稍后重试。"; }
        finally { writing = false; Requests.IsEnabled = true; }
        await RefreshAsync();
    }

    private async void Renew_Click(object sender, RoutedEventArgs e)
    {
        if (reading || writing || !Renew.IsEnabled) return;
        writing = true;
        try { await GenerateAsync(); }
        catch (Exception error) when (MainWindow.IsUnavailable(error)) { ShowUnavailable(); }
        finally { writing = false; }
    }

    private async void Approval_Click(object sender, RoutedEventArgs e) =>
        await ChangeAsync(new("pairingApproval", Args: new JsonObject { ["required"] = AutoApprove.IsChecked != true }));

    private void Copy_Click(object sender, RoutedEventArgs e)
    {
        if (invite is null || TimeLeft() <= 0) return;
        try { Clipboard.SetText(invite); Notice.Text = "已复制配对邀请"; }
        catch (ExternalException) { Notice.Text = "暂时无法访问剪贴板，请重试。"; }
    }

    private void Download_Click(object sender, RoutedEventArgs e)
    {
        try { Process.Start(new ProcessStartInfo(DownloadUrl) { UseShellExecute = true }); }
        catch (Win32Exception) { Notice.Text = "无法打开浏览器，请用手机系统相机扫描下载码。"; }
    }

    private void TestConnection_Click(object sender, RoutedEventArgs e) =>
        new ConnectionTestWindow { Owner = Window.GetWindow(this) }.ShowDialog();

    private void Phones_Click(object sender, RoutedEventArgs e) => navigate("手机列表");
    private void Member_Click(object sender, RoutedEventArgs e) => navigate("会员信息");
}
