using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using static AgentLink.ConnectionProbe;
using static AgentLink.Ui;

namespace AgentLink;

internal partial class ConnectionTestWindow : Window
{
    private CancellationTokenSource? running;
    private DirectPlan? plan;
    private readonly List<Result> current = [];
    private readonly List<Result> comparisons = [];
    private string? currentVersion, comparisonVersion;
    private VpnClient? detected;
    private Site[] suggested = [];
    private bool changing;
    internal static string Label => T("连接测试", "Connection test");

    internal ConnectionTestWindow()
    {
        InitializeComponent();
        LinkTheme.Apply(Resources);
        Title = Label + " · Beta";
        Heading.Text = Label;
        LanTitle.Text = T("局域网 · 手机连接", "LAN · Phone");
        ApiTitle.Text = T("Beta 服务", "Beta service");
        RelayTitle.Text = T("主机到中继节点", "Host to relay nodes");
        ViewConfig.Content = T("查看配置", "View settings");
        Optimize.Content = T("优化配置", "Optimize settings");
        Refresh.Content = T("刷新", "Refresh");
        Guide.Content = T("使用说明", "Guide");
        Run.Content = T("测试连接", "Test connections");
        DrawRows();
        Closed += (_, _) => running?.Cancel();
        Closing += (_, e) => e.Cancel = changing;
        SizeChanged += (_, _) => KeepOnScreen();
        Loaded += async (_, _) =>
        {
            KeepOnScreen();
            await RunAsync(ProbeGroup.Current);
        };
    }

    private void KeepOnScreen()
    {
        if (!IsLoaded || WindowState != WindowState.Normal) return;
        var area = System.Windows.Forms.Screen.FromHandle(new WindowInteropHelper(this).Handle).WorkingArea;
        var scale = VisualTreeHelper.GetDpi(this).DpiScaleY;
        MaxHeight = Math.Max(1, area.Height / scale - 16);
        var bottom = area.Bottom / scale - 8;
        if (Top + ActualHeight > bottom) Top = Math.Max(area.Top / scale + 8, bottom - ActualHeight);
    }

    private async void Refresh_Click(object sender, RoutedEventArgs e)
    {
        if (running != null) running.Cancel();
        else await RunAsync(ProbeGroup.Current);
    }

    private async void Run_Click(object sender, RoutedEventArgs e)
    {
        if (running != null) running.Cancel();
        else await RunAsync(ProbeGroup.Comparison);
    }

    private async Task RunAsync(ProbeGroup group)
    {
        if (changing || running != null || !IsLoaded) return;
        using var source = new CancellationTokenSource();
        var token = source.Token;
        running = source;
        bool refresh = group == ProbeGroup.Current;
        var rows = refresh ? current : comparisons;
        var status = refresh ? Progress : CompareStatus;
        var targets = Targets(group);
        rows.Clear();
        plan = null;
        suggested = [];
        ViewConfig.IsEnabled = Optimize.IsEnabled = false;
        ConfigPanel.Visibility = Visibility.Collapsed;
        ViewConfig.Content = T("查看配置", "View settings");
        ConfigText.Clear();
        Refresh.IsEnabled = refresh;
        Run.IsEnabled = !refresh;
        if (refresh)
        {
            currentVersion = null;
            Refresh.Content = T("取消", "Cancel");
            Progress.Text = T("默认网络 · 刷新中…", "Default network · Refreshing…");
            Lan.Text = Service.Text = "…";
            Lan.SetResourceReference(ForegroundProperty, "LinkSecondary");
            Service.SetResourceReference(ForegroundProperty, "LinkSecondary");
            DrawCurrent(pending: true);
        }
        else
        {
            comparisonVersion = null;
            Run.Content = T("取消测试", "Cancel");
            CompareStatus.Text = $"0/{targets.Length}";
        }
        DrawRows(pending: !refresh);
        try
        {
            var localTask = refresh ? Task.Run(() => LocalConnection.ReadAsync(token), token) : null;
            var readyTask = refresh ? Task.Run(() => ReadyAsync(token), token) : null;
            var probes = targets.Select(t =>
                Task.Run(() => MeasureAsync(t.Site, t.Path, token), token)).ToList();
            while (probes.Count != 0)
            {
                var completed = await Task.WhenAny(probes).WaitAsync(token);
                probes.Remove(completed);
                rows.Add(await completed);
                token.ThrowIfCancellationRequested();
                if (refresh) DrawCurrent(pending: true);
                else
                {
                    CompareStatus.Text = $"{rows.Count}/{targets.Length}";
                    DrawRows(pending: true);
                }
            }
            if (localTask != null && readyTask != null)
            {
                ShowLocal(await localTask);
                var ready = await readyTask;
                Service.Text = ready ? T("服务就绪", "Ready") : T("未确认就绪", "Unverified");
                Service.SetResourceReference(ForegroundProperty, ready ? "LinkReady" : "LinkWarn");
            }
            token.ThrowIfCancellationRequested();
            var results = current.Concat(comparisons).ToList();
            plan = await Task.Run(() => ClashOptimizer.PreviewAsync(results, token), token);
            try { detected = VpnClient.Unique(VpnClient.Running().Keys); }
            catch (Exception) { detected = null; }
            token.ThrowIfCancellationRequested();
            if (detected?.Name != plan?.Client.Name) plan = null;
            if (refresh) currentVersion = plan?.Version;
            else comparisonVersion = plan?.Version;
            // Never offer a write based on samples from different profiles.
            if (plan is { Restore: false, Client.Kind: not ClashKind.Sparkle } && currentVersion != comparisonVersion)
                plan = plan with { Sites = [] };
            suggested = currentVersion == comparisonVersion ? VpnRules.Suggest(results) : [];
            ClientTitle.Text = detected?.Name ?? "VPN";
            ConfigText.Text = DescribeConfig(results);
            var now = DateTime.Now;
            status.Text = refresh ? T($"默认网络 · {now:HH:mm:ss}", $"Default network · {now:HH:mm:ss}")
                : $"{rows.Count}/{targets.Length}  ·  {now:HH:mm:ss}";
            ViewConfig.IsEnabled = Optimize.IsEnabled = true;
            DrawRows();
        }
        catch (OperationCanceledException) { Incomplete(T("已取消", "Cancelled")); }
        catch (Exception)
        {
            source.Cancel();
            Incomplete(T("未完成，请重试", "Incomplete. Try again."));
        }
        finally
        {
            running = null;
            Refresh.IsEnabled = Run.IsEnabled = true;
            Refresh.Content = T("刷新", "Refresh");
            Run.Content = T("测试连接", "Test connections");
        }

        void Incomplete(string reason)
        {
            rows.Clear();
            status.Text = reason;
            if (refresh)
            {
                Lan.Text = Service.Text = "—";
                TailPanel.Visibility = Visibility.Collapsed;
                DrawCurrent();
            }
            DrawRows();
            plan = null;
            ConfigText.Text = DescribeConfig(current);
            ViewConfig.IsEnabled = Optimize.IsEnabled = current.Count != 0 || comparisons.Count != 0;
        }
    }

    private void DrawCurrent(bool pending = false)
    {
        Set(Site.Relay, RelayPath, RelayLatency);
        Set(Site.Service, ServicePath, ServiceLatency);
        void Set(Site site, TextBlock title, TextBlock latency)
        {
            var result = current.FirstOrDefault(r => r.Site == site);
            var path = result?.Direct is bool direct ? PathName(direct) : result?.Tunnel == true ? "VPN" : null;
            var name = NodeTitle(site);
            title.Text = path == null ? name : $"{name} · {path}";
            latency.Text = result == null ? pending ? "…" : "—" :
                result.Median.HasValue ? Ms(result.Median) : ErrorText(result.Error);
            latency.SetResourceReference(ForegroundProperty, result == null ? "LinkSecondary" :
                result.Median.HasValue ? "LinkReady" : "LinkWarn");
        }
    }

    private void ShowLocal(LocalConnection local)
    {
        Lan.Text = !local.Ready ? T("后台未就绪", "Host unavailable") :
            !local.Enabled ? T("已关闭", "Off") :
            local.Lan ? T("本机已监听", "Listening") : T("未确认监听", "Unverified");
        Lan.SetResourceReference(ForegroundProperty, local.Lan ? "LinkReady" : "LinkSecondary");
        TailPanel.Visibility = Visibility.Collapsed;
        if (local.Tail is not (TailState.Online or TailState.ExitNode)) return;
        TailPanel.Visibility = Visibility.Visible;
        Tail.Text = T("在线", "Online");
        TailPhone.Text = local.TailListener ? T("手机连接  已监听", "Phone  Listening") : T("手机连接  未确认监听", "Phone  Unverified");
        TailExit.Text = local.Tail == TailState.ExitNode ? T("出口节点  已启用", "Exit node  Enabled") : T("出口节点  未启用", "Exit node  Off");
    }

    internal static string NodeTitle(Site site)
    {
        var role = site == Site.Relay ? T("中继", "Relay") : T("服务", "Service");
        return $"{role} · {NodeCode(site)}";
    }

    private static string PathName(bool direct) => direct ? T("直连", "Direct") : T("代理", "Proxy");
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

    private void DrawRows(bool pending = false)
    {
        Rows.Children.Clear();
        AddRow([T("节点代号", "Node code"), T("路径", "Path"), T("建连", "Setup"),
            T("往返采样 (ms)", "Samples (ms)"), T("中位数", "Median")], header: true);
        foreach (var (site, path) in Targets(ProbeGroup.Comparison))
        {
            var name = NodeCode(site);
            var label = PathName(path == Route.Physical);
            var r = comparisons.FirstOrDefault(row => row.Site == site && row.Path == path);
            if (r == null)
            {
                AddRow([name, label, "—", "—", pending ? "…" : "—"]);
                continue;
            }
            if (path == Route.Proxy && r.ObservedDirect == true) label = T("代理 → 直连", "Proxy → Direct");
            var samples = r.Samples is { Length: > 0 } ? string.Join("  /  ", r.Samples) : "—";
            var value = r.Median.HasValue ? Ms(r.Median) : ErrorText(r.Error);
            var color = r.Median.HasValue ? "LinkReady" :
                r.Error is Failure.NoAdapter or Failure.NoPublicAddress or Failure.NoProxy ? "LinkSecondary" : "LinkWarn";
            var badge = MarkDefault(current.FirstOrDefault(row => row.Site == site), r);
            AddRow([name, label, Ms(r.ConnectMs), samples, value], badge: badge, color: color);
        }
    }

    private void AddRow(string[] cells, bool header = false, bool badge = false, string color = "LinkSecondary")
    {
        var grid = new Grid { Margin = new Thickness(16, 9, 12, 9) };
        foreach (var width in new[] { 1.2, 1.34, 1.0, 1.94, 1.05 })
            grid.ColumnDefinitions.Add(new() { Width = new GridLength(width, GridUnitType.Star) });
        for (int i = 0; i < cells.Length; i++)
        {
            var text = new TextBlock { Text = cells[i], TextWrapping = TextWrapping.Wrap, FontSize = header ? 13 : 14,
                VerticalAlignment = VerticalAlignment.Center,
                FontWeight = !header && i == 4 ? FontWeights.SemiBold : FontWeights.Normal };
            text.SetResourceReference(ForegroundProperty, header ? "LinkSecondary" : i == 4 ? color : "LinkText");
            if (i == 1 && badge)
            {
                var label = new TextBlock { Text = T("默认", "Default"), FontSize = 11, FontWeight = FontWeights.SemiBold };
                label.SetResourceReference(ForegroundProperty, "LinkLibraryAccent");
                var tag = new Border { Child = label, CornerRadius = new CornerRadius(4),
                    Padding = new Thickness(6, 1, 6, 1), Margin = new Thickness(7, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center };
                tag.SetResourceReference(BackgroundProperty, "LinkSelection");
                var stack = new StackPanel { Orientation = Orientation.Horizontal, Children = { text, tag } };
                Grid.SetColumn(stack, i);
                grid.Children.Add(stack);
            }
            else
            {
                Grid.SetColumn(text, i);
                grid.Children.Add(text);
            }
        }
        var row = new Border { Child = grid, BorderThickness = new Thickness(0, header ? 0 : 1, 0, 0) };
        row.SetResourceReference(BorderBrushProperty, "LinkLine");
        Rows.Children.Add(row);
    }

    private string DescribeConfig(List<Result> results)
    {
        var tun = plan?.Tun == true || results.Any(r => r.Tunnel) ? T("已开启", "On") :
            plan?.Tun == false ? T("已关闭", "Off") : T("未确认", "Unknown");
        var lines = new List<string> { $"{ClientTitle.Text}     TUN  {tun}" };
        foreach (var r in results.Where(r => r.Path == Route.Default).OrderBy(r => r.Site))
        {
            var path = r.Direct is bool direct ? PathName(direct) : T("未确认", "Unverified");
            var setup = T("建连", "Setup");
            var samples = r.Samples is { Length: > 0 } ? string.Join(" / ", r.Samples) + " ms" : "—";
            lines.Add($"{NodeCode(r.Site)}    {Endpoint(r.Site).Host}:{Endpoint(r.Site).Port}    {path}    {setup} {Ms(r.ConnectMs)}    {samples}");
        }
        if (plan is { Active: true }) lines.Add(plan.Preview);
        else if (plan is { Restore: true }) lines.Add(T("已保留原配置备份", "Previous profile backed up"));
        if (plan?.Active == true)
            foreach (var site in plan.Sites)
            {
                var now = results.FirstOrDefault(r => r.Site == site && r.Path == plan.Path)?.Median;
                if (now.HasValue) lines.Add($"{NodeCode(site)}    {Ms(plan.Before[(int)site])} → {Ms(now)}");
            }
        return string.Join(Environment.NewLine, lines);
    }

    private void Guide_Click(object sender, RoutedEventArgs e) =>
        new VpnGuideWindow { Owner = this }.ShowDialog();

    private void ViewConfig_Click(object sender, RoutedEventArgs e)
    {
        var open = ConfigPanel.Visibility != Visibility.Visible;
        ConfigPanel.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
        ViewConfig.Content = open ? T("收起配置", "Hide settings") : T("查看配置", "View settings");
    }

    private async void Optimize_Click(object sender, RoutedEventArgs e)
    {
        if (changing || running != null) return;
        var picker = new VpnRulesWindow(plan, detected, suggested, current.Count > 0 && comparisons.Count > 0 && currentVersion == comparisonVersion) { Owner = this };
        picker.ShowDialog();
        if (picker.TestAgain) await RetestAsync();
        else if (picker.ReviewManaged is { } selected) await ReviewAsync(selected);
    }

    private async Task ReviewAsync(DirectPlan selected)
    {
        if (selected.Sites.Length == 0 || changing || running != null) return;
        var title = selected.Client.Name + (selected.Restore
            ? T(" · 恢复原配置", " · Restore rules") : T(" · 为 Beta 域名启用直连", " · Use DIRECT for Beta domains"));
        var action = selected.Restore
            ? T("移除以下规则并恢复当前订阅原有的规则扩展。", "Remove these rules and restore the original profile rules.")
            : T("备份当前订阅的规则扩展，再将以下规则加到最前面。验证失败时会尝试恢复。", "Back up the profile rules and prepend these entries. A failed check triggers a rollback attempt.");
        var scope = T("匹配所有应用对上述域名的访问。服务节点也用于 Beta 登录。将重载 Clash 配置，现有连接可能需要重连。不会更换代理节点或写入 Windows 路由。",
            "Applies to these domains in all apps. The service node also handles Beta sign-in. Clash will reload. Existing connections may need to reconnect. Proxy selection and Windows routes are left alone.");
        if (selected.Client.Kind == ClashKind.Sparkle && !selected.Restore)
            action = T("为当前订阅保存独立覆写，重载并验证直连。验证失败时会尝试恢复。",
                "Save a separate override for this profile, reload and verify DIRECT. Failed checks trigger rollback.");
        if (selected.SwitchMode)
            scope += selected.Restore
                ? T(" 将恢复 Sparkle 全局模式。", " Sparkle will return to global mode.")
                : T(" 将临时从全局切到规则模式，所有应用都将按现有规则分流。重启 Sparkle 后请确认规则模式。", " Switching from global to rule mode affects all apps. Check the mode after restarting Sparkle.");
        if (!selected.Tun) scope += T(" TUN 已关闭，此操作只影响经过该代理的流量。",
            " TUN is off. Only traffic sent through this proxy is affected.");
        if (MessageBox.Show(this, action + "\n\n" + selected.Preview + "\n\n" + scope, title,
            MessageBoxButton.OKCancel, MessageBoxImage.Information, MessageBoxResult.Cancel) != MessageBoxResult.OK) return;
        changing = true;
        Refresh.IsEnabled = Optimize.IsEnabled = Run.IsEnabled = ViewConfig.IsEnabled = false;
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
        else
        {
            var message = outcome == DirectOutcome.Applied
                ? T("规则已应用，新测试连接已确认直连。原有长连接可能需要重新连接。", "Rules applied. New test connections are direct. Existing connections may need to reconnect.")
                : T("已恢复原有规则。", "Original rules restored.");
            MessageBox.Show(this, message, title, MessageBoxButton.OK, MessageBoxImage.Information);
        }
        await RetestAsync();
    }

    private async Task RetestAsync()
    {
        comparisons.Clear();
        comparisonVersion = null;
        CompareStatus.Text = "";
        await RunAsync(ProbeGroup.Current);
        if (IsLoaded && current.Count != 0) await RunAsync(ProbeGroup.Comparison);
    }
}
