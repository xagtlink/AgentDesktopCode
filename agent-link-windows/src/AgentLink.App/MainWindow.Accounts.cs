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
        var summary = Text("会员账号下的电脑和手机 · 查看接入时间或删除设备时需验证会员身份。", 13, "LinkSecondary");
        body.Children.Add(summary);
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
                hint.Text = "登录会员后可查看该账号下的电脑和手机。";
                return;
            }
            var member = ToText(status.Data["memberId"]);
            var origin = ToText(status.Data["memberServiceOrigin"]);
            var service = MemberDeviceManager.Center(origin);
            void Manage(string? target)
            {
                if (member is not { Length: > 0 } || service == null) return;
                new MemberDeviceManager(service, member, target) { Owner = this }.ShowDialog();
                if (version == pageVersion) _ = RenderAsync();
            }
            if (member is { Length: > 0 } && service != null)
            {
                var manage = LibraryButton("接入时间与删除设备…", () => Manage(null));
                manage.HorizontalAlignment = HorizontalAlignment.Left;
                manage.Margin = new Thickness(0, 10, 0, 10);
                body.Children.Add(manage);
            }
            hint.Text = "正在读取会员设备…";
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(25));
            string? cursor = "0";
            string? instance = null;
            var devices = new List<JsonObject>();
            bool computersOnly;
            string? centerUrl = null;
            do
            {
                var request = new LinkRequest("memberDeviceDirectory", cursor, new JsonObject { ["instance"] = instance });
                LinkReply reply;
                try { reply = await LinkProtocol.CallFilesAsync(request, deadline.Token); }
                catch (Exception error) when (IsUnavailable(error) && !deadline.IsCancellationRequested)
                {
                    await Task.Delay(500, deadline.Token);
                    reply = await LinkProtocol.CallFilesAsync(request, deadline.Token);
                }
                if (!reply.Ok && !deadline.IsCancellationRequested && version == pageVersion)
                {
                    await Task.Delay(500, deadline.Token);
                    reply = await LinkProtocol.CallFilesAsync(request, deadline.Token);
                }
                if (version != pageVersion) return;
                if (!reply.Ok || reply.Data?["items"] is not JsonArray items) { hint.Text = reply.Error ?? "暂时无法读取会员设备。"; return; }
                computersOnly = reply.Data["computersOnly"]?.GetValue<bool>() == true;
                if (ToText(reply.Data["instance"]) is not { Length: > 0 } currentInstance ||
                    instance != null && instance != currentInstance) throw new IOException("会员账号已切换。");
                instance = currentInstance;
                centerUrl = ToText(reply.Data["memberDevicesUrl"]);
                devices.AddRange(items.OfType<JsonObject>());
                var next = ToText(reply.Data["nextCursor"]);
                if (next is not null && (!int.TryParse(next, out var offset) || offset <= int.Parse(cursor ?? "0")))
                    throw new IOException("设备分页无效。");
                cursor = next;
            } while (cursor is not null);
            var visible = MemberDeviceRows.Visible(devices, instance).ToArray();
            var phones = MemberPhone.FromRows(visible).ToDictionary(p => p.Key);
            using var probe = CancellationTokenSource.CreateLinkedTokenSource(deadline.Token);
            probe.CancelAfter(TimeSpan.FromSeconds(3));
            var paired = phones.Count == 0 ? null : await LinkWindow.ReadListAsync("devices", probe.Token);
            var current = await MemberPhones.StatusAsync(deadline.Token);
            if (version != pageVersion) return;
            if (current is not { MemberSignedIn: true } || current.MemberId != member)
            {
                hint.Text = "会员账号已切换，请刷新设备列表。";
                return;
            }
            hint.Text = computersOnly ? "已同步会员电脑。完整设备列表可在会员中心查看。" :
                visible.Length == 0 ? "账号暂无设备。" : $"电脑 · {visible.Length - phones.Count}　手机 · {phones.Count}";
            if (computersOnly && Uri.TryCreate(centerUrl, UriKind.Absolute, out var link) && link.Scheme == Uri.UriSchemeHttps)
            {
                var all = LibraryButton("在会员中心查看全部设备 ↗", () =>
                {
                    try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(link.AbsoluteUri) { UseShellExecute = true }); }
                    catch (Win32Exception) { hint.Text = "无法打开浏览器。"; }
                });
                all.HorizontalAlignment = HorizontalAlignment.Left;
                body.Children.Add(all);
            }
            foreach (var device in visible.OrderByDescending(d => ToText(d["kind"]) == "pc"))
            {
                var pc = ToText(device["kind"]) == "pc";
                var self = MemberDeviceRows.Current(device, instance);
                var kind = self ? "Windows · 本机" : ToText(device["platform"]) ?? "电脑";
                var title = ToText(device["name"]) ?? kind;
                var presence = MemberDeviceRows.Presence(ToText(device["presence"]));
                if (!pc && ToText(device["deviceId"]) is { } phoneId)
                {
                    var phone = phones[MemberPhone.KeyFor(phoneId)];
                    var grant = paired?.OfType<JsonObject>().Where(g =>
                            ToText(g["memberPhoneKey"]) == phone.Key && ToText(g["state"]) == "ACTIVE" &&
                            (bool?)g["grantActive"] != false)
                        .OrderByDescending(PhoneActivity.LastSeen).FirstOrDefault();
                    var caption = PhoneCaption.For(phone, ToText(grant?["label"]), showShortId: true);
                    title = caption.Title;
                    kind = caption.Detail + " · 登记尾号 " + phoneId[^Math.Min(8, phoneId.Length)..];
                    if (grant != null && PhoneActivity.Connected(grant, current.Ready && current.Enabled, DateTimeOffset.UtcNow))
                        presence = "已连接本机";
                }
                var trailing = new StackPanel { Orientation = Orientation.Horizontal };
                trailing.Children.Add(Text(presence, 12, presence is "在线" or "已连接本机" ? "LinkReady" : "LinkSecondary"));
                if (!self && !computersOnly && member is { Length: > 0 } && service != null)
                {
                    var button = LibraryButton("详情与删除…", () => Manage(ToText(device["deviceId"])));
                    button.Margin = new Thickness(12, 0, 0, 0);
                    trailing.Children.Add(button);
                }
                body.Children.Add(SettingsRow(title, kind,
                    LibraryGlyph(pc ? deviceIcon : "M4,1 H12 V15 H4 Z M7,12 H9", "LinkSecondary", 19), trailing));
            }
        }
        catch (Exception error) when (IsUnavailable(error)) { if (version == pageVersion) hint.Text = "暂时无法读取设备，请刷新重试。"; }
    }

    private async Task RenderUsageAsync(int version, bool force)
    {
        var refresh = LibraryButton("刷新", () => _ = RenderAsync(force: true));
        var body = SetPage("Agent 账户用量", "查看本机登录的 Agent 账户套餐、剩余额度和重置时间。", refresh);
        var hint = Text("正在查询账户额度…", 13, "LinkSecondary");
        body.Children.Add(hint);
        refresh.IsEnabled = false;
        try
        {
            var ok = await AgentQuotaStore.RefreshAsync(force);
            if (version != pageVersion) return;
            if (!ok || AgentQuotaStore.Reports is not JsonArray reports)
            {
                hint.Text = AgentQuotaStore.LastError ?? "暂时无法查询账户额度，请刷新重试。";
                return;
            }
            body.Children.Remove(hint);
            if (!reports.OfType<JsonObject>().Any(r => ToText(r["sourceId"]) == "claude"))
                body.Children.Add(SectionLabel("Claude 未检测到本机订阅登录。API 或第三方渠道的余额请在服务商处查看。"));
            foreach (var entry in reports.OfType<JsonObject>())
            {
                var provider = ToText(entry["sourceLabel"]) ?? "Agent";
                var report = entry["report"];
                var name = ToText(entry["account"]?["label"]);
                if (ToText(report?["status"]) == "error" && entry["lastSuccessful"]?["report"] is JsonObject previous &&
                    DateTimeOffset.TryParse(ToText(entry["lastSuccessful"]?["fetchedAt"]), out var at))
                {
                    report = previous;
                    body.Children.Add(SectionLabel($"{provider} 刷新失败，以下为 {at.ToLocalTime():HH:mm} 的历史额度。"));
                }
                var plan = ToText(report?["planLabel"]);
                var source = ToText(entry["sourceId"]);
                body.Children.Add(SettingsRow(provider, name ?? "本机登录账户",
                    Badge(source is null ? "codex-desktop" : AgentQuotaStore.Source(source), 28),
                    string.IsNullOrEmpty(plan) ? null : Text(plan.ToUpperInvariant() + " 套餐", 13, "LinkLibraryAccent")));
                if (ToText(report?["status"]) != "available")
                {
                    var reason = ToText(report?["problem"]?["kind"]);
                    var detail = ToText(report?["problem"]?["detail"]);
                    body.Children.Add(SectionLabel(detail switch
                    {
                        "GROK_DESKTOP_TIMEOUT" => "Grok 额度查询超时，请检查网络后刷新。",
                        "GROK_DESKTOP_DAEMON_UNAVAILABLE" => "请启动 Grok Build 桌面版并登录，再点击刷新。",
                        "GROK_DESKTOP_NO_PERSONAL_QUOTA" => "当前 Grok 账号未提供个人套餐额度。",
                        "GROK_LOGIN_REQUIRED" => "请先登录 Grok CLI。",
                        _ when reason is "expired" or "rejected" => "请在 " + provider + " 中重新确认登录后刷新。",
                        _ => provider + " 暂未返回额度，请检查网络和登录状态后刷新。"
                    }));
                    continue;
                }
                var windows = report?["windows"] as JsonArray;
                var balances = report?["balances"] as JsonArray;
                foreach (var limit in windows?.OfType<JsonObject>() ?? [])
                {
                    var label = ToText(limit["label"]) switch { "Weekly" => "每周限额", "5-hour" => "5 小时限额", _ => ToText(limit["id"]) switch { "weekly" or "seven_day" => "每周限额", "monthly" => "每月限额", "five_hour" => "5 小时限额", _ => ToText(limit["label"]) ?? "账户限额" } };
                    var left = limit["remainingPct"]?.GetValue<double>();
                    var row = new DockPanel { Margin = new(3, 12, 3, 4) };
                    var amount = Text(left is null ? "未提供" : $"剩余 {left:0.#}%", 14, left is < 15 ? "LinkWarn" : "LinkText");
                    DockPanel.SetDock(amount, Dock.Right);
                    row.Children.Add(amount);
                    row.Children.Add(Text(label, 14));
                    body.Children.Add(row);
                    if (left is not null)
                    {
                        var bar = new ProgressBar { Value = Math.Clamp(left.Value, 0, 100), Height = 4, BorderThickness = new(0), Margin = new(3, 1, 3, 2) };
                        bar.SetResourceReference(ForegroundProperty, left.Value < 15 ? "LinkWarn" : "LinkQuota");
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
        finally { refresh.IsEnabled = true; }
    }
}

