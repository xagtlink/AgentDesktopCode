using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;

namespace AgentLink;

public partial class MainWindow : Window
{
    private static readonly string[] NativeEngines = ["codex-desktop", "codex", "claude-desktop", "claude"];
    private static readonly string[] SettingsPages = ["通用设置", "工作区", "手机列表", "设备列表", "会员信息", "用量", "MCP 连接", "高级配置"];
    private readonly NativeSessions catalog;
    private readonly LinkWindow connection = new();
    private readonly PhoneConnectionPage phoneConnection;
    private readonly ConfigurationWindow advanced;
    private readonly HashSet<string> expanded = [];
    private IReadOnlyList<ManagedAgent> managed = [];
    private string current = "";
    private string phoneSection = "pair";
    private string? engine;
    private bool recent;
    private bool scopeBusy;
    private bool initializing = true;
    private int pageVersion;
    private string? notice;
    private string PreferencesPath => Path.Combine(LinkProtocol.Root, "main-window.json");
    private bool closeToTray = true;
    internal event Action? ExitRequested;

    internal MainWindow(NativeSessions catalog)
    {
        this.catalog = catalog;
        advanced = new(request => LinkProtocol.CallAsync(request), () => Open("手机列表"));
        InitializeComponent();
        phoneConnection = new(page => Open(page));
        connection.ConnectRequested += () => OpenPhone("pair");
        ConnectPhone.Click += (_, _) => OpenPhone("pair");
        ReturnToSessions.Click += (_, _) => Open("");
        LinkTheme.Apply(Resources);
        try { if (File.Exists(PreferencesPath)) closeToTray = JsonSerializer.Deserialize<bool>(File.ReadAllText(PreferencesPath)); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
        SectionButton.Click += (_, _) => Open(current.Length == 0 || current == "连接手机" ? "工作区" : "");
        Closing += (_, e) =>
        {
            e.Cancel = true;
            if (closeToTray) Hide();
            else Dispatcher.BeginInvoke(() => ExitRequested?.Invoke());
        };
        StateChanged += (_, _) =>
        {
            if (WindowState != WindowState.Minimized) return;
            Hide();
        };
        Activated += (_, _) => { LinkTheme.Apply(Resources); connection.ApplyTheme(); };
        initializing = false;
    }

    internal void Open(string? page = null, bool showRecent = false)
    {
        if (!IsVisible) Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        Activate();
        if (page is not null)
        {
            current = page;
            engine = null;
            recent = showRecent;
        }
        _ = RenderAsync();
    }

    internal void OpenPhone(string section)
    {
        phoneSection = section;
        Open("连接手机");
    }

    internal void SetPendingPairings(int count)
    {
        ConnectLabel.Text = count > 0 ? $"连接手机  {count}" : "连接手机";
        AutomationProperties.SetName(ConnectPhone, count > 0 ? $"连接手机，{count} 个待批准请求" : "连接手机");
    }

    internal void ShowError(string message)
    {
        Open();
        MessageBox.Show(this, message, "Agent Link", MessageBoxButton.OK, MessageBoxImage.Information);
    }

    internal void OpenSession(string engineId, NativeSession? session)
    {
        try { NativeSessions.Open(engineId, session, managed); }
        catch (Exception error) when (error is IOException or Win32Exception or InvalidOperationException or UnauthorizedAccessException)
        { ShowError(error.Message); }
    }

    private IEnumerable<string> Engines() => NativeEngines.Concat(managed.Select(item => item.Engine))
        .Concat(catalog.Current.Sessions.Select(item => item.Engine)).Distinct(StringComparer.Ordinal);

    private void Navigate()
    {
        Navigation.Children.Clear();
        ReturnToSessions.Visibility = current.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        SectionButton.Content = current.Length == 0 || current == "连接手机" ? "⚙  配置" : "‹  返回会话";
        if (current.Length != 0 && current != "连接手机")
        {
            AddNavLabel("配置");
            foreach (var page in SettingsPages) Navigation.Children.Add(NavButton(page, null, current == page, () => Open(page)));
            return;
        }
        Navigation.Children.Add(NavButton("全部 Agent", null, engine is null, () => SelectEngine(null)));
        AddNavLabel("运行状态");
        foreach (var entry in Engines())
        {
            var running = NativeSessions.IsRunning(entry, managed);
            var button = NavButton(NativeSessions.Name(entry), entry, engine == entry, () => SelectEngine(entry));
            AutomationProperties.SetName(button, NativeSessions.Name(entry) + (running ? "，运行中" : "，未运行"));
            var dot = Text("●", running ? 10 : 8, running ? "LinkReady" : "LinkSecondary");
            var content = (DockPanel)button.Content;
            DockPanel.SetDock(dot, Dock.Right);
            content.Children.Insert(1, dot);
            Navigation.Children.Add(button);
        }
    }

    private void SelectEngine(string? entry)
    {
        current = "";
        engine = entry;
        if (entry is not null) expanded.Add("engine:" + entry);
        _ = RenderAsync();
    }

    private Button NavButton(string label, string? entry, bool selected, Action click)
    {
        var content = new DockPanel();
        var badge = entry is null ? Text("›") : Badge(entry);
        badge.Margin = new(0, 0, 8, 0);
        content.Children.Add(badge);
        content.Children.Add(Text(label, 13));
        var button = Action(label, click);
        button.Style = (Style)Resources["PageButton"];
        button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        button.Content = content;
        AutomationProperties.SetName(button, label);
        if (selected) button.SetResourceReference(BackgroundProperty, "LinkHover");
        return button;
    }

    private void AddNavLabel(string title)
    {
        var label = Text(title, 12, "LinkSecondary");
        label.Margin = new(10, 14, 0, 6);
        Navigation.Children.Add(label);
    }

    private async Task RenderAsync(bool force = false)
    {
        if (initializing) return;
        var version = ++pageVersion;
        Navigate();
        try
        {
            switch (current)
            {
                case "连接手机":
                    Page.Content = phoneConnection;
                    phoneConnection.AutoApprove.Style = (Style)Resources["MobileSwitch"];
                    phoneConnection.Open(phoneSection);
                    return;
                case "手机列表": case "会员信息": case "通用设置":
                    Page.Content = connection;
                    if (current == "手机列表") connection.OpenConnectionTab();
                    else if (current == "会员信息") connection.OpenMemberTab();
                    else
                    {
                        connection.OpenSettings();
                        connection.SetCloseToTray(closeToTray, SetClosePreference);
                    }
                    await connection.RefreshAsync();
                    return;
                case "高级配置":
                    Page.Content = advanced;
                    await advanced.OpenAsync();
                    return;
                case "设备列表": await RenderDevicesAsync(version); return;
                case "用量": await RenderUsageAsync(version, "1"); return;
                case "MCP 连接": Page.Content = new McpPage(managed); return;
            }
            if (Page.Content is not ScrollViewer || current != "")
                SetPage(current == "" ? "工作区与会话" : current, "正在读取本机数据…");
            var native = catalog.RefreshAsync(force);
            var worker = ReadManagedAsync();
            await native;
            await worker;
            if (version != pageVersion) return;
            Navigate();
            if (current == "工作区") await RenderWorkspacesAsync(version);
            else RenderSessions();
        }
        catch (Exception error) when (IsUnavailable(error))
        {
            if (version == pageVersion) SetPage(current.Length > 0 ? current : "工作区与会话", "暂时无法读取，请刷新后重试。");
        }
    }

    private async Task ReadManagedAsync()
    {
        try
        {
            var reply = await LinkProtocol.CallAsync(new("managedAgents"));
            if (reply.Ok) managed = reply.Data?.Deserialize<List<ManagedAgent>>(LinkProtocol.Json) ?? [];
        }
        catch (Exception error) when (IsUnavailable(error)) { }
    }

    private void SetClosePreference(bool enabled)
    {
        try
        {
            Directory.CreateDirectory(LinkProtocol.Root);
            File.WriteAllText(PreferencesPath, JsonSerializer.Serialize(enabled));
            closeToTray = enabled;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            connection.SetCloseToTray(closeToTray, SetClosePreference);
            ShowError("暂时无法保存窗口设置。");
        }
    }

    private StackPanel SetPage(string title, string? description = null, params Button[] actions)
    {
        var body = new StackPanel { Margin = new Thickness(25, 19, 25, 22) };
        var header = new DockPanel { Margin = new(0, 0, 0, 12) };
        var buttons = new WrapPanel { HorizontalAlignment = HorizontalAlignment.Right };
        DockPanel.SetDock(buttons, Dock.Right);
        foreach (var action in actions) { action.Margin = new(5, 0, 0, 0); buttons.Children.Add(action); }
        header.Children.Add(buttons);
        var caption = Text(title, 24);
        caption.FontWeight = FontWeights.SemiBold;
        header.Children.Add(caption);
        body.Children.Add(header);
        if (!string.IsNullOrWhiteSpace(description))
        {
            var detail = Text(description, 13, "LinkSecondary");
            detail.TextWrapping = TextWrapping.Wrap;
            detail.Margin = new(0, 0, 0, 10);
            body.Children.Add(detail);
        }
        Page.Content = new ScrollViewer { Content = body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        return body;
    }

    private void RenderSessions()
    {
        var body = SetPage(engine is null ? "工作区与会话" : NativeSessions.Name(engine),
            string.Join(" · ", catalog.Current.Errors),
            Action(recent ? "按归属浏览" : "最近会话", () => { recent = !recent; RenderSessions(); }),
            Action("刷新", () => _ = RenderAsync(force: true)));
        var sessions = catalog.Current.Sessions.Where(row => engine is null || row.Engine == engine).ToArray();
        if (recent)
        {
            foreach (var row in sessions.Take(100)) body.Children.Add(SessionRow(row, showSource: true));
            if (sessions.Length == 0) body.Children.Add(Text("暂无最近会话", 13, "LinkSecondary"));
            return;
        }
        var rows = Workspaces();
        foreach (var entry in Engines().Where(value => engine is null || value == engine))
        {
            var workspaces = rows.Where(row => row.Engine == entry).ToArray();
            var contents = new StackPanel { Margin = new(18, 0, 0, 0) };
            foreach (var workspace in workspaces)
            {
                var matching = sessions.Where(s => s.WorkspaceKey == workspace.Key).ToArray();
                var leaves = SessionLeaves(matching);
                contents.Children.Add(Folder("session:" + workspace.Key, workspace.Name, workspace.Directory, leaves));
            }
            foreach (var session in sessions.Where(row => row.Engine == entry && row.WorkspaceKey is null))
                contents.Children.Add(SessionRow(session));
            if (contents.Children.Count == 0) contents.Children.Add(Text("暂无本机项目或会话", 12, "LinkSecondary"));
            body.Children.Add(Folder("engine:" + entry, NativeSessions.Name(entry),
                workspaces.Length == 0 ? null : workspaces.Length + (entry == "codex-desktop" ? " 个项目" : " 个工作区"),
                contents, Badge(entry), initiallyOpen: entry == "codex-desktop" || engine is not null));
        }
    }

    private NativeWorkspace[] Workspaces()
    {
        var found = catalog.Current.Workspaces.ToList();
        foreach (var agent in managed)
        {
            if (!found.Any(row => row.Engine == agent.Engine && PathsEqual(row.Directory, agent.Project)))
                found.Add(new("managed:" + agent.Key, agent.Engine, agent.Project, TrayMenuModel.WorkspaceName(agent)));
        }
        return [.. found];
    }

    private static bool PathsEqual(string first, string second) =>
        string.Equals(Path.TrimEndingDirectorySeparator(first), Path.TrimEndingDirectorySeparator(second), StringComparison.OrdinalIgnoreCase);

    private Button SessionRow(NativeSession session, bool showSource = false)
    {
        var row = new DockPanel();
        if (showSource)
        {
            var badge = Badge(session.Engine);
            badge.Margin = new(0, 0, 9, 0);
            row.Children.Add(badge);
        }
        var time = session.Updated > 0 && session.Updated < 253402300800000L
            ? DateTimeOffset.FromUnixTimeMilliseconds(session.Updated).ToLocalTime().ToString("MM-dd HH:mm") + "  ↗" : "↗";
        var external = Text(time, 12, "LinkSecondary");
        DockPanel.SetDock(external, Dock.Right);
        external.Margin = new(8, 0, 0, 0);
        row.Children.Add(external);
        row.Children.Add(Labels(session.Title, showSource ? SessionSource(session) : null));
        var button = Action(session.Title, () => OpenSession(session.Engine, session));
        button.Style = (Style)Resources["PageButton"];
        button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        button.Content = row;
        button.ToolTip = SessionSource(session);
        AutomationProperties.SetName(button, session.Title + " · " + NativeSessions.Name(session.Engine));
        return button;
    }

    internal string SessionSource(NativeSession session)
    {
        var title = catalog.Current.Workspaces.FirstOrDefault(row => row.Key == session.WorkspaceKey)?.Name;
        return NativeSessions.Name(session.Engine) + (title is null ? "" : " · " + title);
    }

    private Expander Folder(string key, string title, string? detail, FrameworkElement contents, FrameworkElement? icon = null,
        bool initiallyOpen = false)
    {
        var header = new DockPanel { Margin = new(5, 5, 0, 5) };
        if (icon is not null) { icon.Margin = new(0, 0, 8, 0); header.Children.Add(icon); }
        header.Children.Add(Labels(title, detail));
        var expander = new Expander
        {
            Header = header, Content = contents, Foreground = (Brush)Resources["LinkText"],
            IsExpanded = expanded.Contains(key) || initiallyOpen && !expanded.Contains("closed:" + key),
            Margin = new(0, 1, 0, 1),
        };
        expander.Expanded += (_, e) => { if (e.Source == expander) { expanded.Remove("closed:" + key); expanded.Add(key); } };
        expander.Collapsed += (_, e) => { if (e.Source == expander) { expanded.Remove(key); expanded.Add("closed:" + key); } };
        return expander;
    }

    private async Task RenderWorkspacesAsync(int version)
    {
        JsonNode? access = null;
        try
        {
            var result = await LinkProtocol.CallAsync(new("workspaceAccess"));
            if (result.Ok) access = result.Data;
        }
        catch (Exception error) when (IsUnavailable(error)) { }
        if (version != pageVersion) return;
        var selected = access?["selected"]?.Deserialize<LaunchScope[]>(LinkProtocol.Json)?.ToHashSet() ?? [];
        var available = access?["available"]?.Deserialize<LaunchScope[]>(LinkProtocol.Json) ?? [];
        var pending = access?["pending"]?.Deserialize<string[]>(LinkProtocol.Json)?.ToHashSet(StringComparer.Ordinal) ?? [];
        var backend = access?["source"] as JsonObject;
        var backends = (backend?["backends"] as JsonArray)?.OfType<JsonObject>().ToArray()
            ?? (backend is null ? [] : [backend]);
        var body = SetPage("工作区", notice ?? (access is null ? "后台未就绪。工作区仍可在本机浏览。" :
            $"手机控制已开启 {selected.Count} 项。开关适用于已配对的手机。"),
            Action("刷新工作区", () => { notice = null; _ = RenderAsync(force: true); }));
        var workspaces = Workspaces();
        foreach (var entry in Engines())
        {
            var group = new StackPanel { Margin = new(17, 0, 0, 0) };
            foreach (var workspace in workspaces.Where(row => row.Engine == entry))
            {
                var registration = managed.FirstOrDefault(agent => agent.Engine == entry && PathsEqual(agent.Project, workspace.Directory) && agent.Enabled);
                var store = registration?.BackendStoreId;
                if (store is null && registration?.ConnectionId is { } connectionId)
                    store = backends.FirstOrDefault(item => ToText(item["connectionId"]) == connectionId)?["backendStoreId"]?.GetValue<string>();
                var scopes = available.Concat(selected).Distinct()
                    .Where(item => item.BackendStoreId == store && item.EngineId == entry).Take(2).ToArray();
                var scope = scopes.Length == 1 ? scopes[0] : null;
                var waiting = registration is not null && pending.Contains(registration.Key);
                var canAttach = access is not null && entry is ("claude" or "codex") && Directory.Exists(workspace.Directory);
                var line = new DockPanel { Margin = new(0, 2, 0, 2) };
                var details = SessionLeaves(catalog.Current.Sessions.Where(row => row.WorkspaceKey == workspace.Key).ToArray());
                var toggle = new CheckBox
                {
                    Style = (Style)Resources["MobileSwitch"], VerticalAlignment = VerticalAlignment.Top,
                    Margin = new(9, 6, 0, 0), IsChecked = waiting || scope is not null && selected.Contains(scope),
                    IsEnabled = (waiting || (scope is null ? canAttach : selected.Contains(scope) || available.Contains(scope))) && !scopeBusy,
                    ToolTip = waiting ? "等待工作区 Worker 就绪，关闭可取消" :
                        scope is null && !canAttach ? "需要该工作区的 Worker 在线" : "手机控制",
                };
                AutomationProperties.SetName(toggle, NativeSessions.Name(entry) + " · " + workspace.Directory + " 手机控制");
                toggle.Click += async (_, _) =>
                {
                    var enabled = toggle.IsChecked == true;
                    var request = waiting && !enabled && registration is not null
                        ? new LinkRequest("cancelDiscoveredWorkspace", registration.Key)
                        : scope is not null
                            ? new("setWorkspaceAccess", Args: new JsonObject
                            {
                                ["scope"] = JsonSerializer.SerializeToNode(scope, LinkProtocol.Json), ["enabled"] = enabled,
                            })
                            : new("enableDiscoveredWorkspace", Args: new JsonObject
                            {
                                ["engine"] = entry, ["directory"] = workspace.Directory,
                            });
                    await SetScopeAsync(request);
                };
                DockPanel.SetDock(toggle, Dock.Right);
                line.Children.Add(toggle);
                line.Children.Add(Folder("access:" + workspace.Key, workspace.Name, workspace.Directory, details));
                group.Children.Add(line);
            }
            if (group.Children.Count != 0)
                body.Children.Add(Folder("access-engine:" + entry, NativeSessions.Name(entry), null, group,
                    Badge(entry), initiallyOpen: true));
        }
        if (workspaces.Length == 0) body.Children.Add(Text("尚未发现工作区", 13, "LinkSecondary"));
    }

    private StackPanel SessionLeaves(NativeSession[] sessions)
    {
        var leaf = new StackPanel { Margin = new(18, 0, 0, 4) };
        if (sessions.Length == 0)
        {
            leaf.Children.Add(Text("暂无会话", 12, "LinkSecondary"));
            return leaf;
        }
        var displayed = 0;
        var more = new Button { Content = "展开更多会话", HorizontalAlignment = HorizontalAlignment.Left, Padding = new(8, 2, 8, 2) };
        more.Click += (_, _) => Append(20);
        Append(5);
        return leaf;

        void Append(int count)
        {
            leaf.Children.Remove(more);
            foreach (var session in sessions.Skip(displayed).Take(count))
            {
                leaf.Children.Add(SessionRow(session));
                displayed++;
            }
            if (displayed < sessions.Length) leaf.Children.Add(more);
        }
    }

    private async Task SetScopeAsync(LinkRequest request)
    {
        if (scopeBusy) return;
        scopeBusy = true;
        try
        {
            var reply = await LinkProtocol.CallAsync(request);
            notice = !reply.Ok ? reply.Error ?? "无法保存手机工作区授权。" : request.Operation switch
            {
                "enableDiscoveredWorkspace" => "已开启，等待工作区 Worker 就绪。",
                "cancelDiscoveredWorkspace" => reply.Data?["synced"]?.GetValue<bool>() == true ? "已关闭手机控制。" : "已关闭，后台正在重试同步。",
                _ => reply.Data?["synced"]?.GetValue<bool>() == true ? "手机工作区授权已更新。" : "已保存，后台正在重试同步。",
            };
        }
        catch (Exception error) when (IsUnavailable(error)) { notice = "暂时无法确认授权状态，已重新读取。"; }
        finally { scopeBusy = false; }
        if (current == "工作区") await RenderAsync();
    }

    private async Task RenderDevicesAsync(int version)
    {
        var body = SetPage("设备列表", null, Action("刷新", () => _ = RenderAsync()));
        body.Children.Add(Labels(Environment.MachineName, "Windows · 本机"));
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            var reply = await LinkProtocol.CallFilesAsync(new("overview"), timeout.Token);
            if (version != pageVersion) return;
            if (!reply.Ok)
            {
                body.Children.Add(Text(reply.Error ?? "暂时无法读取会员设备。", 13, "LinkSecondary"));
                return;
            }
            var id = ToText(reply.Data?["deviceId"]);
            var devices = (reply.Data?["capabilities"]?["devices"] as JsonArray)?.OfType<JsonObject>() ?? [];
            foreach (var device in devices.Where(device => ToText(device["id"]) != id))
                body.Children.Add(Labels(ToText(device["name"]) ?? "会员设备", ToText(device["platform"])));
        }
        catch (Exception error) when (IsUnavailable(error))
        {
            if (version == pageVersion) body.Children.Add(Text("暂时无法读取会员设备。", 13, "LinkSecondary"));
        }
    }

    private async Task RenderUsageAsync(int version, string range)
    {
        var body = SetPage("用量", "本机 CC Switch 请求与 Token 用量",
            Action("24 小时", () => _ = RenderUsageAsync(++pageVersion, "1")),
            Action("7 天", () => _ = RenderUsageAsync(++pageVersion, "7")));
        var response = await LinkProtocol.CallAsync(new("localUsage", range));
        if (version != pageVersion) return;
        var usage = response.Ok ? response.Data?.Deserialize<UsageSnapshot>(LinkProtocol.Json) : null;
        foreach (var entry in TrayMenuModel.BuildUsage(usage)) body.Children.Add(Labels(entry.Text, entry.Detail));
    }

    internal static bool IsUnavailable(Exception error) =>
        error is IOException or TimeoutException or OperationCanceledException or JsonException;
    internal static string? ToText(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
    private FrameworkElement Badge(string engine) => EngineBadge.Tile(engine,
        (Brush)Resources[engine is "claude" ? "LinkWarn" : engine is "codex" ? "LinkReady" : "LinkAccent"], 23);
    internal static TextBlock Text(string content, double size = 14, string brush = "LinkText")
    {
        var text = new TextBlock { Text = content, FontSize = size, VerticalAlignment = VerticalAlignment.Center };
        text.SetResourceReference(TextBlock.ForegroundProperty, brush);
        return text;
    }
    internal static Button Action(string label, Action handler)
    {
        var button = new Button { Content = label, MinHeight = 29, Padding = new(10, 3, 10, 3) };
        button.Click += (_, _) => handler();
        return button;
    }
    private static StackPanel Labels(string heading, string? detail)
    {
        var panel = new StackPanel();
        var title = Text(heading);
        title.TextTrimming = TextTrimming.CharacterEllipsis;
        panel.Children.Add(title);
        if (detail is not null)
        {
            var subtitle = Text(detail, 12, "LinkSecondary");
            subtitle.TextTrimming = TextTrimming.CharacterEllipsis;
            panel.Children.Add(subtitle);
        }
        return panel;
    }
}
