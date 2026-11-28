using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Threading;

namespace AgentLink;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args is ["--autostart-on"] or ["--autostart-off"])
        {
            StartupEntry.Set(args[0] == "--autostart-on");
            return 0;
        }
        var background = args is ["--background"];
        if (background && Environment.GetEnvironmentVariable("AGENT_LINK_WINDOWS_RESUMING_UPDATE") != "1" &&
            StartupEntry.DisabledByWindows()) return 0;
        using var mutex = new Mutex(false, LinkProtocol.UiLock);
        var existing = false;
        try { existing = !mutex.WaitOne(0); }
        catch (AbandonedMutexException) { }
        if (existing)
        {
            if (!background)
            {
                try
                {
                    using var pipe = new NamedPipeClientStream(".", LinkProtocol.UiPipe, PipeDirection.Out,
                        PipeOptions.CurrentUserOnly);
                    pipe.Connect(2000);
                    pipe.WriteByte(1);
                }
                catch (IOException) { }
                catch (TimeoutException) { }
            }
            return 0;
        }

        var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(app.Dispatcher));
        using var stopping = new CancellationTokenSource();
        var catalog = new NativeSessions();
        var main = new MainWindow(catalog);
        app.MainWindow = main;
        TrayMenuWindow? menu = null;
        using var icon = new TrayIcon();
        var exiting = false;
        var pendingPairings = 0;
        icon.ToggleRequested += () => { menu?.Hide(); main.Open(); };
        main.ExitRequested += () => _ = ExitAsync(confirm: false);
        var loadingMenu = false;
        icon.MenuRequested += async _ =>
        {
            if (menu?.IsVisible == true) { menu.Hide(); return; }
            if (menu is null)
            {
                menu = new TrayMenuWindow(BuildTray(), DispatchAsync);
                menu.SizeChanged += (_, _) => icon.PositionPanel(menu);
            }
            menu.ShowEntries(BuildTray());
            icon.ShowPanel(menu);
            if (loadingMenu) return;
            loadingMenu = true;
            try
            {
                await catalog.RefreshAsync();
                try { await RefreshPairingBadgeAsync(); }
                catch (Exception error) when (MainWindow.IsUnavailable(error)) { }
                if (menu.IsVisible) menu.ShowEntries(BuildTray(), resetNavigation: false);
            }
            finally { loadingMenu = false; }
        };

        TrayMenuEntry SessionItem(NativeSession session) =>
            new(TrayMenuEntryKind.Item, session.Title, Action: "openSession", Id: session.Id,
                Badge: session.Engine, Value: session.Engine, Detail: main.SessionSource(session));

        IReadOnlyList<TrayMenuEntry> BuildTray() =>
        [
            new(TrayMenuEntryKind.Header, "最近会话"),
            .. catalog.Current.Sessions.Take(3).Select(SessionItem),
            .. catalog.Current.Sessions.Length > 3 ? new TrayMenuEntry[]
            {
                new(TrayMenuEntryKind.Submenu, "更多会话", Children:
                [
                    .. catalog.Current.Sessions.Skip(3).Take(5).Select(SessionItem),
                    new(TrayMenuEntryKind.Item, "查看全部最近会话", Action: "openRecent"),
                ]),
            } : [],
            new(TrayMenuEntryKind.Separator, ""),
            new(TrayMenuEntryKind.Submenu, pendingPairings > 0 ? $"连接手机  ·  {pendingPairings} 待批准" : "连接手机", Icon: "phone", Children:
                [
                    new(TrayMenuEntryKind.Item, "配对这台电脑", Action: "openPhone", Id: "pair", Icon: "pair"),
                    new(TrayMenuEntryKind.Item, "下载 Control App", Action: "openPhone", Id: "download"),
                    new(TrayMenuEntryKind.Item, pendingPairings > 0 ? $"待批准的请求  ({pendingPairings})" : "待批准的请求",
                        Action: "openPhone", Id: "requests", Icon: "check"),
                ]),
            new(TrayMenuEntryKind.Submenu, "新建会话", Icon: "invite", Children:
                new[] { "codex-desktop", "codex", "claude-desktop", "claude" }
                .Select(engine => new TrayMenuEntry(TrayMenuEntryKind.Item, NativeSessions.Name(engine),
                    Action: "newSession", Id: engine, Badge: engine)).ToArray()),
            new(TrayMenuEntryKind.Item, "打开主窗口", Action: "openMain", Icon: "open"),
            new(TrayMenuEntryKind.Submenu, "配置与连接", Icon: "settings", Children:
                new[] { "通用设置", "工作区", "手机列表", "设备列表", "会员信息", "用量", "MCP 连接" }
                .Select(page => new TrayMenuEntry(TrayMenuEntryKind.Item, page, Action: "openPage", Id: page))
                .Concat(StartupEntry.UpdatesAvailable
                    ? [new(TrayMenuEntryKind.Item, "检查 Agent Link 更新", Action: "linkUpdate")]
                    : Array.Empty<TrayMenuEntry>()).ToArray()),
            new(TrayMenuEntryKind.Separator, ""),
            new(TrayMenuEntryKind.Item, "退出 Agent Link", Action: "exit", Icon: "exit"),
        ];

        async Task DispatchAsync(TrayMenuEntry entry)
        {
            switch (entry.Action)
            {
                case "openMain": main.Open(); break;
                case "openRecent": main.Open("", showRecent: true); break;
                case "openPage": main.Open(entry.Id); break;
                case "openPhone": main.OpenPhone(entry.Id ?? "pair"); break;
                case "newSession" when entry.Id is { } engine: main.OpenSession(engine, null); break;
                case "openSession":
                    var session = catalog.Current.Sessions.FirstOrDefault(item => item.Id == entry.Id && item.Engine == entry.Value);
                    if (session is not null) main.OpenSession(session.Engine, session);
                    else main.ShowError("该会话已不在本机索引中，请刷新后重试。");
                    break;
                case "linkUpdate" when StartupEntry.LauncherPath is { } bootstrap:
                    try
                    {
                        var start = new ProcessStartInfo(bootstrap) { UseShellExecute = false };
                        start.ArgumentList.Add("--check-update");
                        using var update = Process.Start(start) ?? throw new IOException("Launcher did not start.");
                        await update.WaitForExitAsync();
                        if (update.ExitCode != 0) main.ShowError("更新检查暂未完成。");
                    }
                    catch (Exception error) when (error is IOException or System.ComponentModel.Win32Exception)
                    { main.ShowError("无法启动更新检查。"); }
                    break;
                case "exit": await ExitAsync(confirm: true); break;
            }
        }

        async Task ExitAsync(bool confirm)
        {
            if (exiting) return;
            if (confirm && MessageBox.Show("退出后，手机将暂时无法连接这台电脑。", "Agent Link",
                MessageBoxButton.OKCancel, MessageBoxImage.Question) != MessageBoxResult.OK) return;
            exiting = true;
            try { await LinkProtocol.CallAsync(new("exit")); }
            catch (Exception error) when (MainWindow.IsUnavailable(error)) { }
            app.Shutdown();
        }

        async Task RefreshPairingBadgeAsync()
        {
            var reply = await LinkProtocol.CallAsync(new("status"));
            if (reply.Ok && reply.Data?.Deserialize<LinkStatus>(LinkProtocol.Json) is { } state)
            {
                pendingPairings = state.PendingCount;
                main.SetPendingPairings(pendingPairings);
            }
        }

        var health = new DispatcherTimer { Interval = TimeSpan.FromSeconds(2) };
        var checking = false;
        var misses = 0;
        DateTimeOffset retryAt = default;
        health.Tick += async (_, _) =>
        {
            icon.EnsureRegistered();
            if (checking) return;
            checking = true;
            try
            {
                await RefreshPairingBadgeAsync();
                misses = 0;
            }
            catch (Exception error) when (error is TimeoutException or IOException or OperationCanceledException)
            {
                if (++misses >= 5 && DateTimeOffset.UtcNow >= retryAt)
                {
                    StartHost();
                    retryAt = DateTimeOffset.UtcNow.AddSeconds(30);
                }
            }
            finally { checking = false; }
        };
        StartHost();
        _ = ListenForActivationAsync(app.Dispatcher, () => { menu?.Hide(); main.Open(); }, app.Shutdown, stopping.Token);
        if (!background) main.Open();
        health.Start();
        var updates = new DispatcherTimer { Interval = TimeSpan.FromMinutes(1) };
        if (StartupEntry.ScheduledUpdatesAvailable && StartupEntry.LauncherPath is { } updateLauncher)
        {
            var schedule = new WindowsUpdateSchedule(LinkProtocol.Root);
            updates.Tick += (_, _) =>
            {
                if (!schedule.CanStart(DateTimeOffset.UtcNow)) return;
                try
                {
                    var start = new ProcessStartInfo(updateLauncher) { UseShellExecute = false };
                    start.ArgumentList.Add("--check-update-background");
                    using var update = Process.Start(start);
                }
                catch (Exception error) when (error is IOException or System.ComponentModel.Win32Exception) { }
            };
            updates.Start();
        }
        app.Run();
        updates.Stop();
        health.Stop();
        stopping.Cancel();
        mutex.ReleaseMutex();
        return 0;
    }

    private static async Task ListenForActivationAsync(Dispatcher dispatcher, Action show, Action close,
        CancellationToken cancellation)
    {
        try
        {
            while (!cancellation.IsCancellationRequested)
            {
                await using var pipe = new NamedPipeServerStream(LinkProtocol.UiPipe, PipeDirection.In, 1,
                    PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                await pipe.WaitForConnectionAsync(cancellation);
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
                deadline.CancelAfter(TimeSpan.FromSeconds(2));
                var signal = new byte[1];
                try
                {
                    if (await pipe.ReadAsync(signal, deadline.Token) != 1) continue;
                    if (signal[0] == 1) await dispatcher.InvokeAsync(show);
                    if (signal[0] == 2)
                    {
                        var operationId = await LinkProtocol.ReadAsync<string>(pipe, deadline.Token);
                        if (LinkUpdateTransition.Matches(operationId)) await dispatcher.InvokeAsync(close);
                    }
                }
                catch (OperationCanceledException) { }
                catch (IOException) { }
                catch (JsonException) { }
            }
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested) { }
    }

    private static void StartHost()
    {
        if (LinkUpdateTransition.IsHeld()) return;
        using var child = Process.Start(new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "host", "AgentLink.Host.exe"))
        {
            UseShellExecute = false, CreateNoWindow = true,
        });
    }
}
