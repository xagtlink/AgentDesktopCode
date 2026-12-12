using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using static AgentLink.ConnectionProbe;
using static AgentLink.Ui;

namespace AgentLink;

internal partial class ConnectionTestWindow : Window
{
    private CancellationTokenSource? running;
    private string? report;
    private string? last;
    private DirectPlan? plan;
    private VpnClient? detected;
    private Site[] suggested = [];
    private bool changing;
    internal static string Label => T("连接测试", "Connection test");

    internal ConnectionTestWindow()
    {
        InitializeComponent();
        MaxHeight = Math.Max(MinHeight, SystemParameters.WorkArea.Height - 30);
        LinkTheme.Apply(Resources);
        Title = Label + " · Beta";
        Heading.Text = Label;
        LanTitle.Text = T("局域网 · 手机连接", "LAN · Phone connection");
        ApiTitle.Text = T("德国 · Beta 服务", "Germany · Beta service");
        RelayTitle.Text = T("电脑到中继节点", "PC to relay");
        Legend.Text = T("建连包含 DNS、TCP、TLS 和 WebSocket 握手。往返取三次 PING 的中位数，越低越好。",
            "Setup includes DNS, TCP, TLS and the WebSocket upgrade. RTT is the median of three pings. Lower is better.");
        Note.Text = T("仅测电脑到节点的延迟。测速不改配置，优化前可预览规则。",
            "PC to relay only. Tests are read-only. Review the rules before applying.");
        VpnOptions.Content = T("VPN 规则…", "VPN rules…");
        Copy.Content = T("复制结果", "Copy results");
        Closed += (_, _) => running?.Cancel();
        Closing += (_, e) => e.Cancel = changing;
        Loaded += async (_, _) => await RunAsync();
    }

    private async void Run_Click(object sender, RoutedEventArgs e)
    {
        if (running != null) running.Cancel();
        else await RunAsync();
    }

    private async Task RunAsync()
    {
        if (changing || running != null) return;
        using var source = new CancellationTokenSource();
        var token = source.Token;
        running = source;
        report = null;
        Copy.IsEnabled = false;
        Optimize.IsEnabled = VpnOptions.IsEnabled = false;
        detected = null;
        suggested = [];
        Optimize.Content = T("查看优化", "Review");
        plan = null;
        ClientTitle.Text = T("正在识别 VPN 客户端…", "Checking VPN client…");
        ClientNote.Text = T("比较直连与默认路径，检查当前配置。", "Comparing direct and default routes against the active profile.");
        Run.Content = T("取消测试", "Cancel");
        Progress.Text = T("正在检查本机和 Beta 节点…", "Checking this PC and Beta nodes…");
        Lan.Text = Tail.Text = Service.Text = "…";
        EnvironmentNote.Text = T("正在检查 VPN / TUN、系统代理和手机监听端口…",
            "Checking VPN / TUN, system proxy and the phone listener…");
        Summary.Text = T("正在比较三条网络路径", "Comparing three network paths");
        Advice.Text = T("默认网络可能经过 VPN。系统代理仅供对照。", "The default path may use a VPN. The proxy is a comparison only.");
        Previous.Text = last;
        Previous.Visibility = last == null ? Visibility.Collapsed : Visibility.Visible;
        var results = new List<Result>();
        DrawRows(results);
        try
        {
            var localTask = Task.Run(() => LocalConnection.ReadAsync(token), token);
            var readyTask = Task.Run(() => ReadyAsync(token), token);
            var probes = (from site in Enum.GetValues<Site>() from path in Enum.GetValues<Route>()
                          select Task.Run(() => MeasureAsync(site, path, token), token)).ToList();
            var local = await localTask;
            token.ThrowIfCancellationRequested();
            ShowLocal(local);
            while (probes.Count != 0)
            {
                var completed = await Task.WhenAny(probes).WaitAsync(token);
                probes.Remove(completed);
                results.Add(await completed);
                token.ThrowIfCancellationRequested();
                DrawRows(results);
                Progress.Text = T($"正在检查中继路径 · {results.Count}/6", $"Checking relay paths · {results.Count}/6");
            }
            var ready = await readyTask;
            plan = await Task.Run(() => ClashOptimizer.PreviewAsync(results, token), token);
            try { detected = VpnClient.Unique(VpnClient.Running().Keys); }
            catch (Exception) { detected = null; }
            if (detected?.Name != plan?.Client.Name) plan = null;
            token.ThrowIfCancellationRequested();
            Service.Text = ready ? T("服务就绪", "Ready") : T("未确认就绪", "Not ready or unreachable");
            Service.SetResourceReference(ForegroundProperty, ready ? "LinkReady" : "LinkWarn");
            Complete(results, ready, local);
            ShowPlan(results);
        }
        catch (OperationCanceledException) { Incomplete(T("已取消测试", "Test cancelled")); }
        catch (Exception)
        {
            // System proxy or interface enumeration can fail during a VPN change.
            source.Cancel();
            Incomplete(T("未完成测试，请在网络稳定后重试", "Incomplete test. Retry when the connection is stable."));
        }
        finally
        {
            running = null;
            Run.Content = T("重新测试", "Test again");
            Copy.IsEnabled = report != null;
            VpnOptions.IsEnabled = true;
        }
    }

    private void Incomplete(string reason)
    {
        Progress.Text = Summary.Text = reason;
        Advice.Text = T("本轮不参与比较。", "This run is excluded from comparisons.");
        EnvironmentNote.Text = "";
        Lan.Text = Tail.Text = Service.Text = "—";
        ClientTitle.Text = T("VPN 直连规则", "VPN direct rules");
        ClientNote.Text = reason;
        DrawRows([], stopped: true);
    }

    private void ShowLocal(LocalConnection local)
    {
        Lan.Text = !local.Ready ? T("后台未就绪", "Host unavailable") :
            !local.Enabled ? T("手机连接已关闭", "Phone access off") :
            local.Lan ? T("本机已监听", "Listening locally") : T("未检测到监听", "No listener found");
        Tail.Text = local.Tail switch
        {
            TailState.Unavailable => T("未检测到客户端状态", "Status unavailable"),
            TailState.Offline => T("未连接", "Offline"),
            _ => (local.Tail == TailState.ExitNode ? T("在线 · 使用出口节点", "Online · exit node") : T("在线", "Online"))
                + (local.TailListener ? T(" · 已监听", " · listening") : T(" · 未确认监听", " · listener unverified"))
        };
        EnvironmentNote.Text = (local.Tunnel ? T("检测到 VPN / TUN 网卡", "VPN / TUN adapter detected")
            : T("未检测到常见 VPN / TUN 网卡", "No common VPN / TUN adapter detected"))
            + T("。默认网络遵循系统路由，系统代理仅供对照。", ". Default follows OS routes. Proxy results are for comparison.");
    }

    private static string Region(Site site) => site == Site.HongKong ? T("香港", "Hong Kong") : T("德国", "Germany");
    private static string PathName(Route path, bool tunnel) => path switch
    {
        Route.Proxy => T("系统代理", "System proxy"),
        Route.Physical => T("物理网卡直连", "Physical NIC"),
        _ => tunnel ? T("默认 · TUN", "Default · TUN") : T("默认网络", "Default")
    };
    private static string Ms(int? ms) => ms is int value ? $"{value} ms" : "—";
    private static string ErrorText(Failure error) => error switch
    {
        Failure.NoProxy => T("无适用代理", "No proxy"),
        Failure.NoPublicAddress => T("无真实地址", "No public IP"),
        Failure.NoAdapter => T("网卡不明确", "No unique NIC"),
        Failure.Dns => T("DNS 失败", "DNS failed"),
        Failure.Tcp => T("TCP 失败", "TCP failed"),
        Failure.Tls => T("TLS 失败", "TLS failed"),
        Failure.Timeout => T("超时", "Timeout"),
        Failure.Upgrade => T("握手失败", "WS failed"),
        Failure.Protocol => T("响应异常", "Bad reply"),
        _ => T("网络错误", "Network error")
    };

    private void DrawRows(List<Result> results, bool stopped = false)
    {
        Rows.Children.Clear();
        AddRow([T("节点", "Node"), T("路径", "Path"), T("建连", "Setup"), T("往返采样 (ms)", "Samples (ms)"), T("中位数", "Median")], true);
        foreach (var site in Enum.GetValues<Site>())
        foreach (var path in Enum.GetValues<Route>())
        {
            var result = results.Find(r => r.Site == site && r.Path == path);
            var label = result == null ? (stopped ? "—" : "…") :
                result.Median.HasValue ? Ms(result.Median) : ErrorText(result.Error);
            var values = result?.Samples is { Length: > 0 } samples ? string.Join("  /  ", samples) : "—";
            var style = result == null || result.Error is Failure.NoProxy or Failure.NoPublicAddress ? "LinkSecondary" :
                result.Error == Failure.None ? "LinkReady" : "LinkWarn";
            AddRow([$"{Region(site)} · {Endpoint(site).Port}", PathName(path, result?.Tunnel == true), Ms(result?.ConnectMs), values, label], false, style);
            ((Border)Rows.Children[^1]).ToolTip = Endpoint(site).ToString();
        }
    }

    private void AddRow(string[] cells, bool header, string color = "LinkSecondary")
    {
        var grid = new Grid { Margin = new Thickness(16, 6, 10, 6) };
        foreach (var weight in new[] { 1.05, 1.35, 1.05, 2.0, 1.1 })
            grid.ColumnDefinitions.Add(new() { Width = new GridLength(weight, GridUnitType.Star) });
        for (int i = 0; i < cells.Length; i++)
        {
            var text = new TextBlock { Text = cells[i], TextWrapping = TextWrapping.Wrap, FontSize = header ? 13 : 14,
                FontWeight = !header && i == 4 ? FontWeights.SemiBold : FontWeights.Normal };
            text.SetResourceReference(ForegroundProperty, header ? "LinkSecondary" : i == 4 ? color : "LinkText");
            Grid.SetColumn(text, i);
            grid.Children.Add(text);
        }
        var row = new Border { Child = grid, BorderThickness = new Thickness(0, header ? 0 : 1, 0, 0) };
        row.SetResourceReference(BorderBrushProperty, "LinkLine");
        Rows.Children.Add(row);
    }

    private void Complete(List<Result> results, bool ready, LocalConnection local)
    {
        var now = DateTime.Now;
        Progress.Text = T($"测试完成 · {now:HH:mm:ss}", $"Completed · {now:HH:mm:ss}");
        var best = Preferred(results);
        var defaults = results.Where(r => r.Path == Route.Default).OrderBy(r => r.Site).ToList();
        var quickestProxy = results.Where(r => r.Path == Route.Proxy && r.Median != null).OrderBy(r => r.Median).FirstOrDefault();
        var close = defaults[0].Median is int hk && defaults[1].Median is int de && Similar(hk, de);
        Summary.Text = best == null ? T("默认网络未能完成中继测试", "No default path completed the relay test") :
            close ? T("默认网络下两地延迟接近，建议保留当前节点", "Similar latency on the default paths. Keep the current node.")
            :
            T($"默认网络优先试{Region(best.Site)} · {Ms(best.Median)}", $"Try {Region(best.Site)} on the default path · {Ms(best.Median)}");
        var tips = new List<string>();
        if (!ready) tips.Add(T("德国 Beta 服务未就绪，登录可能受影响。", "Beta API readiness unconfirmed. Sign-in may fail."));
        if (local.Lan || local.TailListener)
            tips.Add(T("同一 Wi-Fi 优先局域网。异地可让手机和电脑加入同一 Tailscale 网络，再从手机验证直连。",
                "Use LAN on the same Wi-Fi. Away from home, try both devices on the same tailnet and verify from the phone."));
        else if (!local.Enabled || !local.Ready)
            tips.Add(T("先检查本机后台和「手机连接」开关。", "Check the local service and phone access switch first."));
        if (quickestProxy?.Median is int proxyMs && (best?.Median is not int bestMs || (proxyMs < bestMs && !Similar(proxyMs, bestMs))))
            tips.Add(T($"系统代理下{Region(quickestProxy.Site)}为 {Ms(quickestProxy.Median)}，不会自动启用。",
                $"Proxy to {Region(quickestProxy.Site)} measured {Ms(quickestProxy.Median)}. It is not enabled automatically."));
        if (plan == null && (defaults.Any(r => r.Tunnel) || local.Tunnel))
            tips.Add(T("可切换 VPN 线路后重测，比较默认网络的结果。", "Retry with another VPN route and compare the default paths."));
        if (defaults.Any(r => r.Error != Failure.None))
            tips.Add(T("检查网络是否允许香港 9443 和德国 443 的 WSS 连接。", "Check WSS access to port 9443 in Hong Kong and 443 in Germany."));
        Advice.Text = string.Join(" ", tips);
        var formatted = results.OrderBy(r => r.Site).ThenBy(r => r.Path).Select(r =>
            $"{Region(r.Site)} {Endpoint(r.Site).Authority} · {PathName(r.Path,r.Tunnel)} · {Ms(r.ConnectMs)} · [{string.Join(", ",r.Samples ?? [])}] · " +
            (r.Median.HasValue ? Ms(r.Median) : ErrorText(r.Error)));
        report = string.Join(Environment.NewLine, new[] { $"Beta · {now:yyyy-MM-dd HH:mm:ss}", $"{LanTitle.Text} {Lan.Text} · Tailscale {Tail.Text} · {ApiTitle.Text} {Service.Text}",
            EnvironmentNote.Text, T("节点 · 路径 · 建连 · 采样 (ms) · 中位数", "Node · Route · Setup · Samples (ms) · Median") }
            .Concat(formatted).Append(Summary.Text).Append(Advice.Text));
        last = T($"上次默认网络 · {now:HH:mm:ss}  ", $"Previous default paths · {now:HH:mm:ss}  ") +
            string.Join("     ", defaults.Select(r => $"{Region(r.Site)} {Ms(r.Median)}"));
    }

    private void ShowPlan(List<Result> results)
    {
        ClientTitle.Text = T("VPN 直连规则", "VPN direct rules");
        if (plan == null)
        {
            ClientTitle.Text = detected?.Name ?? T("VPN 直连规则", "VPN direct rules");
            if (detected is { Managed: false })
            {
                suggested = VpnRules.Suggest(results);
                var namesToTry = string.Join(" / ", suggested.Select(Region));
                ClientNote.Text = suggested.Length == 0
                    ? T("可导出客户端专用规则。请在导入后重测。", "Export rules for this client and retest after import.")
                    : T($"物理直连更快 · {namesToTry}。导入后请重测。", $"Direct was faster for {namesToTry}. Retest after import.");
                Optimize.Content = T("预览规则…", "Preview rules…");
                Optimize.IsEnabled = true;
            }
            else
                ClientNote.Text = T("可在“VPN 规则”选择客户端。自动优化要求只运行一款受支持的客户端并使用规则模式。",
                    "Choose a client in VPN rules. Automatic changes require a single supported client in Rule mode.");
            report += Environment.NewLine + ClientTitle.Text + Environment.NewLine + ClientNote.Text;
            return;
        }
        ClientTitle.Text = plan.Client.Name + (plan.Tun ? T(" · TUN 已开启", " · TUN on") : T(" · TUN 已关闭", " · TUN off"));
        if (plan.Sites.Length == 0)
        {
            ClientNote.Text = !plan.Tun
                ? T("默认连接按系统路由发送。未发现需要优化的本机代理路径。",
                    "The default connection follows Windows routing. No local proxy improvement was found.")
                : T("没有测到明显更快的直连路径，建议保留原配置。",
                    "No clear improvement from direct access. Keep the current profile.");
            return;
        }
        var names = string.Join(" / ", plan.Sites.Select(Region));
        ClientTitle.Text += " · " + (plan.Active ? T("直连规则已生效", "DIRECT rules active") :
            plan.Restore ? T("可恢复原规则", "Restore available") : T("建议直连", "Direct recommended")) + " · " + names;
        Optimize.Content = plan.Restore ? T("恢复原配置…", "Restore…") : T("预览并优化…", "Review & apply…");
        Optimize.IsEnabled = true;
        int? After(Site site) => plan.Active
            ? results.Single(r => r.Site == site && r.Path == plan.Path).Median : plan.Physical[(int)site];
        var comparison = string.Join("     ", plan.Sites.Select(s =>
            $"{Region(s)} {Ms(plan.Before[(int)s])} → {Ms(After(s))}"));
        var proxy = plan.Path == Route.Proxy;
        ClientNote.Text = (plan.Active
            ? proxy ? T("代理优化前 → 当前", "Proxy before → now") : T("优化前 → 当前", "Before → now")
            : proxy ? T("系统代理与物理直连对比", "System proxy vs direct") : T("默认与物理直连对比", "Default vs direct"))
            + "    " + comparison;
        if (!plan.Tun)
            ClientNote.Text += T("。仅影响经过该代理的流量。", ". Only traffic through this proxy is affected.");
        else if (plan.Active && results.Any(r => r.Tunnel))
            ClientNote.Text += T("。流量进入 TUN 后按域名直连。", ". TUN routes these domains DIRECT.");
        report += Environment.NewLine + ClientTitle.Text + Environment.NewLine + ClientNote.Text + Environment.NewLine + plan.Preview;
    }

    private async void VpnOptions_Click(object sender, RoutedEventArgs e)
    {
        if (changing || running != null) return;
        var picker = new VpnRulesWindow(plan, detected, suggested) { Owner = this };
        picker.ShowDialog();
        if (picker.TestAgain) await RunAsync();
        else if (picker.ReviewManaged) await ReviewAsync();
    }

    private async void Optimize_Click(object sender, RoutedEventArgs e)
    {
        if (detected is { Managed: false }) VpnOptions_Click(sender, e);
        else await ReviewAsync();
    }

    private async Task ReviewAsync()
    {
        if (plan is not { Sites.Length: > 0 } selected || changing || running != null) return;
        var title = selected.Client.Name + (selected.Restore
            ? T(" · 恢复原配置", " · Restore rules") : T(" · 为 Beta 域名启用直连", " · Use DIRECT for Beta domains"));
        var action = selected.Restore
            ? T("移除以下规则并恢复当前订阅原有的规则扩展。", "Remove these rules and restore the original profile rules.")
            : T("备份当前订阅的规则扩展，再将以下规则加到最前面。验证失败时会尝试恢复。", "Back up the profile rules and prepend these entries. A failed check triggers a rollback attempt.");
        var scope = T("匹配所有应用对上述域名的访问。德国域名也用于 Beta 登录。将重载 Clash 配置，现有连接可能需要重连。不会更换代理节点或写入 Windows 路由。",
            "Applies to these domains in all apps. Germany also hosts Beta sign-in. Clash will reload. Existing connections may need to reconnect. Proxy selection and Windows routes are left alone.");
        if (!selected.Tun) scope += T(" TUN 已关闭，此操作只影响经过该代理的流量。",
            " TUN is off. Only traffic sent through this proxy is affected.");
        if (MessageBox.Show(this, action + "\n\n" + selected.Preview + "\n\n" + scope, title,
            MessageBoxButton.OKCancel, MessageBoxImage.Information, MessageBoxResult.Cancel) != MessageBoxResult.OK) return;
        changing = true;
        Optimize.IsEnabled = Run.IsEnabled = Copy.IsEnabled = VpnOptions.IsEnabled = false;
        Progress.Text = T("正在更新并核对 Clash 规则，请稍候…", "Updating and checking Clash rules…");
        DirectOutcome outcome;
        try { outcome = await Task.Run(() => ClashOptimizer.ChangeAsync(selected)); }
        catch (Exception) { outcome = DirectOutcome.Changed; }
        finally { changing = false; Run.IsEnabled = true; }
        if (outcome is not (DirectOutcome.Applied or DirectOutcome.Restored))
        {
            var error = outcome switch
            {
                DirectOutcome.RecoveryRequired => T("未能确认恢复结果。已保留备份，请检查当前客户端的规则。",
                    "Recovery could not be confirmed. The backup was kept. Check the active client rules."),
                DirectOutcome.RolledBack => T("本次验证失败，已撤销本次更改。", "Verification failed. This change was rolled back."),
                _ => T("配置有变动或当前无法更新，请重新检查。", "The profile changed or could not be updated. Review it again.")
            };
            MessageBox.Show(this, error, title, MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        await RunAsync();
    }

    private void Copy_Click(object sender, RoutedEventArgs e)
    {
        if (report == null) return;
        try { Clipboard.SetText(report); Progress.Text = T("已复制结果，不含账号或 IP 地址", "Copied without account details or IP addresses"); }
        catch (ExternalException) { Progress.Text = T("剪贴板忙，请重试", "Clipboard busy. Try again."); }
    }
}
