using System.ComponentModel;
using System.IO;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;

namespace AgentLink;

public partial class MainWindow
{
    private async Task RenderDevicesAsync(int version)
    {
        var body = SetPage("设备列表", null, LibraryButton("刷新", () => _ = RenderAsync()));
        var deviceIcon = "M1,2 H15 V11 H1 Z M8,11 V14 M4,14 H12";
        body.Children.Add(SettingsRow(Environment.MachineName, "Windows", LibraryGlyph(deviceIcon, "LinkSecondary", 20), Text("本机", 12, "LinkLibraryAccent")));
        var hint = Text("正在读取账号状态…", 13, "LinkSecondary");
        hint.Margin = new(5, 12, 0, 0);
        body.Children.Add(hint);
        try
        {
            var status = await LinkProtocol.CallAsync(new("status"));
            if (version != pageVersion) return;
            if (!status.Ok || status.Data is null) { hint.Text = "暂时无法读取账号状态。"; return; }
            if (status.Data["memberSignedIn"]?.GetValue<bool>() != true && ToText(status.Data["memberState"]) != "LINKED")
            {
                body.Children.Remove(hint);
                return;
            }
            hint.Text = "正在读取会员设备…";
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(25));
            var seen = new HashSet<string>();
            string? cursor = null;
            string? instance = null;
            var devices = new List<JsonObject>();
            bool computersOnly;
            string? center = null;
            do
            {
                var reply = await LinkProtocol.CallFilesAsync(new("memberDeviceDirectory", cursor, new JsonObject { ["instance"] = instance }), deadline.Token);
                if (version != pageVersion) return;
                if (!reply.Ok || reply.Data?["items"] is not JsonArray items) { hint.Text = reply.Error ?? "暂时无法读取会员设备。"; return; }
                computersOnly = reply.Data["computersOnly"]?.GetValue<bool>() == true;
                instance = ToText(reply.Data["instance"]);
                center = ToText(reply.Data["memberDevicesUrl"]);
                foreach (var item in items.OfType<JsonObject>())
                    if (item["thisDevice"]?.GetValue<bool>() != true && ToText(item["deviceId"]) is { } id && seen.Add(id)) devices.Add(item);
                var next = ToText(reply.Data["nextCursor"]);
                if (next is not null && (!int.TryParse(next, out var offset) || offset <= int.Parse(cursor ?? "0")))
                    throw new IOException("设备分页无效。");
                cursor = next;
            } while (cursor is not null);
            hint.Text = computersOnly ? "已同步会员电脑。完整设备列表可在会员中心查看。" :
                devices.Count == 0 ? "当前账号仅有这台设备。" : $"此账号的其他设备 · {devices.Count}";
            if (computersOnly && Uri.TryCreate(center, UriKind.Absolute, out var link) && link.Scheme == Uri.UriSchemeHttps)
            {
                var all = LibraryButton("在会员中心查看全部设备 ↗", () =>
                {
                    try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(link.AbsoluteUri) { UseShellExecute = true }); }
                    catch (Win32Exception) { hint.Text = "无法打开浏览器。"; }
                });
                all.HorizontalAlignment = HorizontalAlignment.Left;
                body.Children.Add(all);
            }
            foreach (var device in devices)
            {
                var pc = ToText(device["kind"]) == "pc";
                var kind = ToText(device["platform"]) ?? (pc ? "电脑" : ToText(device["kind"]) == "phone" ? "手机" : "设备");
                var presence = ToText(device["presence"]) switch
                {
                    "online" => "在线", "offline" => "离线", "recently_active" => "最近活跃", "last_active" => "曾经活跃",
                    "local_only" => "本地配对", "legacy" => "文件设备", _ => "",
                };
                body.Children.Add(SettingsRow(ToText(device["name"]) ?? kind, kind, LibraryGlyph(pc ? deviceIcon : "M4,1 H12 V15 H4 Z M7,12 H9", "LinkSecondary", 19),
                    Text(presence, 12, presence == "在线" ? "LinkReady" : "LinkSecondary")));
            }
        }
        catch (Exception error) when (IsUnavailable(error)) { if (version == pageVersion) hint.Text = "暂时无法读取设备，请刷新重试。"; }
    }

    private Task<string>? accountReading;

    private async Task RenderUsageAsync(int version)
    {
        var refresh = LibraryButton("刷新", () => _ = RenderAsync(force: true));
        var body = SetPage("Agent 账户用量", "查看本机登录的 Agent 账户套餐、剩余额度和重置时间。", refresh);
        var hint = Text("正在查询账户额度…", 13, "LinkSecondary");
        body.Children.Add(hint);
        refresh.IsEnabled = false;
        var reading = accountReading ??= NativeSessions.ReadNodeAsync(Path.Combine("components", "gateway", "device-gateway.mjs"),
            TimeSpan.FromSeconds(45), "--account-usage");
        try
        {
            var result = JsonNode.Parse(await reading);
            if (version != pageVersion) return;
            if (result?["reports"] is not JsonArray reports) throw new IOException();
            body.Children.Remove(hint);
            if (reports.Count == 0) body.Children.Add(SectionLabel("尚未读取到 Codex 或 Claude 订阅账户，请在对应 Agent 登录后刷新。"));
            foreach (var entry in reports.OfType<JsonObject>())
            {
                var provider = ToText(entry["sourceLabel"]) ?? "Agent";
                var report = entry["report"];
                var name = ToText(entry["account"]?["label"]);
                var plan = ToText(report?["planLabel"]);
                body.Children.Add(SettingsRow(provider, name ?? "本机登录账户", Badge(provider == "Claude" ? "claude-desktop" : "codex-desktop", 28),
                    string.IsNullOrEmpty(plan) ? null : Text(plan.ToUpperInvariant() + " 套餐", 13, "LinkLibraryAccent")));
                if (ToText(report?["status"]) != "available")
                {
                    var reason = ToText(report?["problem"]?["kind"]);
                    body.Children.Add(SectionLabel(reason is "expired" or "rejected" ? "登录已过期或无法读取额度，请在 " + provider + " 中确认账号后刷新。" : "暂时无法取得账户额度，请稍后刷新。"));
                    continue;
                }
                var windows = report?["windows"] as JsonArray;
                var balances = report?["balances"] as JsonArray;
                foreach (var limit in windows?.OfType<JsonObject>() ?? [])
                {
                    var label = ToText(limit["id"]) switch { "weekly" or "seven_day" => "每周限额", "five_hour" => "5 小时限额", _ => ToText(limit["label"]) ?? "账户限额" };
                    var left = limit["remainingPct"]?.GetValue<double>();
                    var row = new DockPanel { Margin = new(3, 12, 3, 4) };
                    var amount = Text(left is null ? "未提供" : $"剩余 {left:0.#}%", 14);
                    DockPanel.SetDock(amount, Dock.Right);
                    row.Children.Add(amount);
                    row.Children.Add(Text(label, 14));
                    body.Children.Add(row);
                    if (left is not null)
                    {
                        var bar = new ProgressBar { Value = Math.Clamp(left.Value, 0, 100), Height = 4, BorderThickness = new(0), Margin = new(3, 1, 3, 2) };
                        bar.SetResourceReference(ForegroundProperty, "LinkLibraryAccent");
                        bar.SetResourceReference(BackgroundProperty, "LinkSubtle");
                        body.Children.Add(bar);
                    }
                    if (DateTimeOffset.TryParse(ToText(limit["resetsAt"]), out var reset))
                        body.Children.Add(Text(reset.ToLocalTime().ToString("M 月 d 日 HH:mm") + " 重置", 12, "LinkSecondary"));
                }
                foreach (var balance in balances?.OfType<JsonObject>() ?? [])
                    if (balance["remaining"] is JsonNode remaining) body.Children.Add(SectionLabel($"可用额度   {remaining} {ToText(balance["unit"])}"));
                if ((windows?.Count ?? 0) + (balances?.Count ?? 0) == 0) body.Children.Add(SectionLabel("该账户未返回限额明细。"));
            }
        }
        catch (Exception error) when (IsUnavailable(error) || error is Win32Exception)
        {
            if (version == pageVersion) hint.Text = "暂时无法查询账户额度，请刷新重试。";
        }
        finally
        {
            if (ReferenceEquals(accountReading, reading)) accountReading = null;
            refresh.IsEnabled = true;
        }
    }
}

