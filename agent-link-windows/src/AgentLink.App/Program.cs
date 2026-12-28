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
    internal static bool RestartRequested { get; set; }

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
        var adminClicks = "off";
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
                await Task.WhenAll(catalog.RefreshAsync(), EngineCatalog.RefreshAsync());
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
            new(TrayMenuEntryKind.Header, Ui.RecentSessions),
            .. catalog.Current.Sessions.Take(3).Select(SessionItem),
            .. catalog.Current.Sessions.Length > 3 ? new TrayMenuEntry[]
            {
                new(TrayMenuEntryKind.Submenu, Ui.MoreSessions, Children:
                [
                    .. catalog.Current.Sessions.Skip(3).Take(5).Select(SessionItem),
                    new(TrayMenuEntryKind.Item, Ui.AllRecentSessions, Action: "openRecent"),
                ]),
            } : [],
            new(TrayMenuEntryKind.Separator, ""),
            new(TrayMenuEntryKind.Submenu, pendingPairings > 0 ? $"{Ui.ConnectPhone}  ·  {Ui.PendingCount(pendingPairings)}" : Ui.ConnectPhone, Icon: "phone", Children:
                [
                    new(TrayMenuEntryKind.Item, Ui.PairComputer, Action: "openPhone", Id: "pair", Icon: "pair"),
                    new(TrayMenuEntryKind.Item, Ui.DownloadControlApp, Action: "openPhone", Id: "download"),
                    new(TrayMenuEntryKind.Item, pendingPairings > 0 ? $"{Ui.PendingRequests}  ({pendingPairings})" : Ui.PendingRequests,
                        Action: "openPhone", Id: "requests", Icon: "check"),
                ]),
            new(TrayMenuEntryKind.Submenu, Ui.NewSession, Icon: "invite", Children:
                EngineCatalog.VisibleEngines(catalog.Current.Sessions.Select(item => item.Engine))
                .Where(engine => engine is "codex-desktop" or "codex" or "claude-desktop" or "claude" or "opencode")
                .Select(engine => new TrayMenuEntry(TrayMenuEntryKind.Item, NativeSessions.Name(engine),
                    Action: "newSession", Id: engine, Badge: engine)).ToArray()),
            new(TrayMenuEntryKind.CheckItem, adminClicks == "pending"
                ? Ui.T("等待管理员确认（点击取消）", "Waiting for approval (cancel)")
                : Ui.T("允许操作管理员窗口", "Allow clicks in administrator windows"),
                Action: "adminClicks", Checked: adminClicks == "on", Id: adminClicks),
            new(TrayMenuEntryKind.Item, Ui.OpenMainWindow, Action: "openMain", Icon: "open"),
            new(TrayMenuEntryKind.Submenu, Ui.SettingsConnections, Icon: "settings", Children:
                new[] { "手机列表", "Agent 接入", "设备列表", "会员信息", "用量", "MCP 连接", "启动与后台" }
                .Select(page => new TrayMenuEntry(TrayMenuEntryKind.Item, Ui.PageLabel(page), Action: "openPage", Id: page))
                .Concat(StartupEntry.UpdatesAvailable
                    ? [new(TrayMenuEntryKind.Item, Ui.CheckUpdates, Action: "linkUpdate")]
                    : Array.Empty<TrayMenuEntry>()).ToArray()),
            new(TrayMenuEntryKind.Separator, ""),
            new(TrayMenuEntryKind.Item, Ui.ExitApp, Action: "exit", Icon: "exit"),
        ];

        async Task DispatchAsync(TrayMenuEntry entry)
        {
            switch (entry.Action)
            {
                case "openMain": main.Open(); break;
                case "adminClicks":
                    await ToggleAdminClicksAsync(entry.Id == "off");
                    break;
                case "openRecent": main.Open("", showRecent: true); break;
                case "openPage": main.Open(entry.Id); break;
                case "openPhone": main.OpenPhone(entry.Id ?? "pair"); break;
                case "newSession" when entry.Id is { } engine: main.OpenSession(engine, null); break;
                case "openSession":
                    var session = catalog.Current.Sessions.FirstOrDefault(item => item.Id == entry.Id && item.Engine == entry.Value);
                    if (session is not null) main.OpenSession(session.Engine, session);
                    else main.ShowError(Ui.SessionGone);
                    break;
                case "linkUpdate" when StartupEntry.LauncherPath is { } bootstrap:
                    try
                    {
                        var start = new ProcessStartInfo(bootstrap) { UseShellExecute = false };
                        start.ArgumentList.Add("--check-update");
                        using var update = Process.Start(start) ?? throw new IOException("Launcher did not start.");
                        await update.WaitForExitAsync();
                        if (update.ExitCode != 0) main.ShowError(Ui.UpdateCheckFailed);
                    }
                    catch (Exception error) when (error is IOException or System.ComponentModel.Win32Exception)
                    { main.ShowError(Ui.UpdateLaunchFailed); }
                    break;
                case "exit": await ExitAsync(confirm: true); break;
            }
        }

        async Task ToggleAdminClicksAsync(bool enable)
        {
            if (enable && MessageBox.Show(Ui.T(
                "允许有屏幕操作权限的已配对手机在本次运行中左键和右键点击管理员窗口。仅点击组件会请求管理员权限，不能操作锁屏或安全桌面。请只在信任已配对手机时开启，用完后在托盘关闭。",
                "Paired phones with control permission can left- and right-click elevated windows for this session. Only the click component requests elevation. Locked and secure desktops remain unavailable. Enable only for trusted phones and turn off in the tray when done."),
                Ui.T("允许操作管理员窗口？", "Allow administrator window clicks?"),
                MessageBoxButton.OKCancel, MessageBoxImage.Warning, MessageBoxResult.Cancel) != MessageBoxResult.OK) return;
            try
            {
                var reply = await LinkProtocol.CallAsync(new("adminClicks", enable ? "enable" : "disable"));
                adminClicks = reply.Ok ? reply.Data?.GetValue<string>() ?? "off" : "off";
                if (enable && adminClicks == "off")
                    main.ShowError(Ui.T("管理员点击未开启。请在本机确认 Windows 授权。", "Administrator clicks are off. Confirm elevation on this PC."));
            }
            catch (Exception error) when (MainWindow.IsUnavailable(error))
            {
                if (!stopping.IsCancellationRequested)
                    main.ShowError(Ui.T("无法确认管理员点击状态，请重新打开托盘。", "Cannot confirm click permissions. Reopen the tray."));
            }
        }

        async Task ExitAsync(bool confirm)
        {
            if (exiting) return;
            if (confirm && MessageBox.Show(Ui.ExitConfirm, Ui.Name,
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
                var previous = adminClicks;
                adminClicks = reply.Data?["adminClicks"]?.GetValue<string>() ?? "off";
                if (previous == "pending" && adminClicks == "off" && !exiting)
                    main.ShowError(Ui.T("未完成 Windows 授权，管理员点击已关闭。", "Elevation was not confirmed. Administrator clicks are off."));
                pendingPairings = state.PendingCount;
                DirectoryAccessRequests.Set(state.DirectoryRequests ?? []);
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
        if (RestartRequested && !WindowsSession.IsEnding)
            Process.Start(new ProcessStartInfo(Environment.ProcessPath!) {
                UseShellExecute = false, WorkingDirectory = AppContext.BaseDirectory
            })?.Dispose();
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
        if (WindowsSession.IsEnding || LinkUpdateTransition.IsHeld()) return;
        using var child = Process.Start(new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "AgentLink.Host.exe"))
        {
            UseShellExecute = false, CreateNoWindow = true,
        });
    }
}
