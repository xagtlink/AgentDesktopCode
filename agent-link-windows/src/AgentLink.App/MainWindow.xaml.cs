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
    private static readonly string[] SettingsPages = ["工作区", "手机列表", "Agent 接入", "设备列表", "会员信息", "用量", "MCP 连接", "启动与后台", "高级配置"];
    private readonly NativeSessions catalog;
    private readonly LinkWindow connection = new();
    private readonly PhoneConnectionPage phoneConnection;
    private readonly ConfigurationWindow advanced;
    private IReadOnlyList<ManagedAgent> managed = [];
    private string current = "";
    private string phoneSection = "pair";
    private string? engine;
    private int pendingPairings;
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
        EngineCatalog.RefreshFromDisk();
        advanced = new(request => LinkProtocol.CallAsync(request), () => Open("手机列表"));
        InitializeComponent();
        WireLibrarySearch();
        LoadLibraryPreferences();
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
        SearchPrompt.Text = Ui.SearchHint;
        AutomationProperties.SetName(SearchText, Ui.SearchHint);
        ClearSearch.ToolTip = Ui.ClearSearch;
        AutomationProperties.SetName(ClearSearch, Ui.ClearSearch);
        ConnectLabel.Text = Ui.ConnectPhone;
        AutomationProperties.SetName(ConnectPhone, Ui.ConnectPhone);
        ReturnToSessions.Content = Ui.BackToSessions;
        DirectoryAccessRequests.Changed += () =>
            Dispatcher.BeginInvoke(() => SetPendingPairings(pendingPairings));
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
            if (showRecent)
            {
                recent = true;
                engine = workspaceFilter = null;
                SearchText.Clear();
            }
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
        pendingPairings = count;
        var directories = DirectoryAccessRequests.Devices.Length;
        var total = count + directories;
        PendingBadge.Visibility = total > 0 ? Visibility.Visible : Visibility.Collapsed;
        PendingLabel.Text = total.ToString();
        PendingBadge.SetResourceReference(Border.BackgroundProperty, directories > 0 ? "LinkWarn" : "LinkSelection");
        PendingLabel.SetResourceReference(TextBlock.ForegroundProperty, directories > 0 ? "LinkOnAccent" : "LinkLibraryAccent");
        var summary = Ui.PendingSummary(count, directories);
        ConnectPhone.ToolTip = summary.Length > 0 ? summary : null;
        AutomationProperties.SetName(ConnectPhone, summary.Length > 0
            ? Ui.ConnectPhone + Ui.T("，", ", ") + summary
            : Ui.ConnectPhone);
    }

    internal void ShowError(string message)
    {
        Open();
        MessageBox.Show(this, message, Ui.Name, MessageBoxButton.OK, MessageBoxImage.Information);
    }

    internal void OpenSession(string engineId, NativeSession? session)
    {
        try
        {
            NativeSessions.Open(engineId, session, managed);
            if (session is not null) RememberOpened(session);
        }
        catch (Exception error) when (error is IOException or Win32Exception or InvalidOperationException or UnauthorizedAccessException)
        { ShowError(error.Message); }
    }

    private IEnumerable<string> Engines() =>
        EngineCatalog.VisibleEngines(catalog.Current.Sessions.Select(item => item.Engine), managed);

    private void Navigate()
    {
        Navigation.Children.Clear();
        ReturnToSessions.Visibility = current.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        SearchBar.Visibility = current.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        var settingsEntry = current.Length == 0 || current == "连接手机";
        SectionButton.Content = settingsEntry ? "⚙  " + Ui.SettingsConnections : Ui.BackToSessions;
        AutomationProperties.SetName(SectionButton, settingsEntry ? Ui.SettingsConnections : Ui.BackToSessions.TrimStart('‹', ' '));
        HeaderBrand.Visibility = settingsEntry ? Visibility.Collapsed : Visibility.Visible;
        ShellHeading.Text = Ui.SettingsConnections;
        if (current.Length != 0 && current != "连接手机")
        {
            AddNavLabel(Ui.SectionSettings);
            foreach (var page in SettingsPages) Navigation.Children.Add(NavButton(Ui.PageLabel(page), null, current == page, () => Open(page)));
            return;
        }
        if (current.Length == 0) RenderLibrarySidebar();
    }

    private Button NavButton(string label, string? entry, bool selected, Action click, bool? running = null)
    {
        var content = new DockPanel();
        FrameworkElement badge = entry is null
            ? current.Length == 0 ? LibraryGlyph("M2,7 A6,6 0 1 1 3,12 M2,2 V7 H7 M8,5 V9 L11,10", "LinkSecondary") : Text("›", 16)
            : Badge(entry, 25);
        badge.Margin = new(0, 0, 8, 0);
        content.Children.Add(badge);
        if (running is { } active)
        {
            var dot = new System.Windows.Shapes.Ellipse { Width = 6, Height = 6, Margin = new(7, 0, 0, 0),
                VerticalAlignment = VerticalAlignment.Center };
            dot.SetResourceReference(System.Windows.Shapes.Shape.FillProperty, active ? "LinkReady" : "LinkScrollThumb");
            DockPanel.SetDock(dot, Dock.Right);
            content.Children.Add(dot);
        }
        var title = Text(label, 13.5, selected ? "LinkLibraryAccent" : "LinkText");
        title.FontWeight = FontWeights.Medium;
        title.TextTrimming = TextTrimming.CharacterEllipsis;
        content.Children.Add(title);
        var button = Action(label, click);
        button.Style = (Style)Resources["PageButton"];
        if (current.Length == 0) button.Padding = new(9, 5, 9, 5);
        button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        button.Content = content;
        AutomationProperties.SetName(button, running is null ? label : label + (running.Value ? "，运行中" : "，未运行"));
        if (current.Length == 0) button.ToolTip = label;
        if (selected) button.SetResourceReference(BackgroundProperty, "LinkSelection");
        return button;
    }

    private void AddNavLabel(string title)
    {
        var row = Text(title, 12, "LinkSecondary");
        row.Margin = new(10, 15, 7, 6);
        Navigation.Children.Add(row);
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
                case "手机列表": case "会员信息": case "启动与后台":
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
                    var workspaceKey = accessWorkspaceKey;
                    accessWorkspaceKey = null;
                    await advanced.OpenAsync(workspaceKey);
                    return;
                case "Agent 接入": await RenderAgentAccessAsync(version); return;
                case "设备列表": await RenderDevicesAsync(version); return;
                case "用量": await RenderUsageAsync(version, force); return;
                case "MCP 连接":
                    Page.Content = new McpPage(managed, accessMcpEngine, accessMcpPath);
                    accessMcpEngine = accessMcpPath = null;
                    return;
            }
            if (Page.Content is not DockPanel || current != "")
                SetPage(current == "" ? Ui.RecentSessions : Ui.PageLabel(current), Ui.ReadingData);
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
            if (version == pageVersion) SetPage(current.Length > 0 ? Ui.PageLabel(current) : Ui.RecentSessions, Ui.ReadFailed);
        }
    }

    private async Task ReadManagedAsync()
    {
        var discovery = EngineCatalog.RefreshAsync();
        try
        {
            var reply = await LinkProtocol.CallAsync(new("managedAgents"));
            if (reply.Ok) managed = reply.Data?.Deserialize<List<ManagedAgent>>(LinkProtocol.Json) ?? [];
            EngineCatalog.ObserveManaged(managed);
        }
        catch (Exception error) when (IsUnavailable(error)) { }
        await discovery;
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

    internal string SessionSource(NativeSession session)
    {
        var title = catalog.Current.Workspaces.FirstOrDefault(row => row.Key == session.WorkspaceKey)?.Name;
        return NativeSessions.Name(session.Engine) + (title is null ? "" : " · " + title);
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
                "addPhoneWorkspace" => "工作区已添加。",
                "decidePhoneWorkspace" => "已处理申请，手机权限将在同步后更新。",
                "enableDiscoveredWorkspace" => "已加入手机控制，正在准备工作区。",
                "cancelDiscoveredWorkspace" => reply.Data?["synced"]?.GetValue<bool>() == true ? "已关闭手机控制。" : "已关闭，后台正在重试同步。",
                _ => reply.Data?["synced"]?.GetValue<bool>() == true ? "手机工作区授权已更新。" : "已保存，后台正在重试同步。",
            };
        }
        catch (Exception error) when (IsUnavailable(error)) { notice = "暂时无法确认授权状态，已重新读取。"; }
        finally { scopeBusy = false; }
        if (current == "工作区") await RenderAsync();
    }

    internal static bool IsUnavailable(Exception error) =>
        error is IOException or TimeoutException or OperationCanceledException or JsonException;
    internal static string? ToText(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
    private static readonly Dictionary<string, SolidColorBrush> BrandBrushes = new(StringComparer.Ordinal);

    internal static Brush EngineBrush(string engine, Brush fallback)
    {
        if (EngineCatalog.Tint(engine) is not { } tint) return fallback;
        if (BrandBrushes.TryGetValue(tint, out var cached)) return cached;
        var brush = new SolidColorBrush((Color)ColorConverter.ConvertFromString(tint));
        brush.Freeze();
        BrandBrushes[tint] = brush;
        return brush;
    }

    private FrameworkElement Badge(string engine, double size = 23) => EngineBadge.Tile(engine,
        engine is "claude" ? (Brush)Resources["LinkWarn"] : engine is "codex" ? (Brush)Resources["LinkReady"]
            : EngineBrush(engine, (Brush)Resources["LinkAccent"]), size);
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
