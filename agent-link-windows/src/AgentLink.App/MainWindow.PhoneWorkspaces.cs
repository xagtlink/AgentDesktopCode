using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;

namespace AgentLink;

public partial class MainWindow
{
    private string? accessFilter;
    private string accessSearch = "";
    private sealed record PhoneWorkspace(string Name, string Directory, string Engine, string Source, LaunchScope? Scope,
        string? PendingKey, bool Granted, bool CanChange, string? Hint);

    private static string MobileEngine(string source) => source switch
    {
        "codex-desktop" => "codex", "claude-desktop" => "claude", _ => source,
    };

    private async Task RenderWorkspacesAsync(int version)
    {
        JsonNode? data = null;
        try
        {
            var reply = await LinkProtocol.CallAsync(new("workspaceAccess"));
            if (reply.Ok) data = reply.Data;
        }
        catch (Exception error) when (IsUnavailable(error)) { }
        if (version != pageVersion) return;
        var rows = PhoneWorkspaces(data);
        var add = OutlinedLibraryButton("添加工作区", LibraryGlyph("M2,8 H14 M8,2 V14", "LinkLibraryAccent"));
        add.IsEnabled = data is not null;
        add.Click += (_, _) =>
        {
            var menu = new ContextMenu { Style = (Style)Resources["SessionActionMenu"] };
            foreach (var source in EngineCatalog.PhoneEngines(managed))
            {
                var item = new MenuItem { Header = EngineCatalog.Name(source), Icon = Badge(source, 20) };
                item.Click += async (_, _) =>
                {
                    var picker = new Microsoft.Win32.OpenFolderDialog { Title = "添加 " + EngineCatalog.Name(source) + " 工作区" };
                    if (picker.ShowDialog(this) != true) return;
                    accessFilter = null;
                    accessSearch = Path.GetFileName(picker.FolderName);
                    await SetScopeAsync(new("addPhoneWorkspace", Args: new JsonObject
                        { ["engine"] = source, ["directory"] = picker.FolderName }));
                };
                menu.Items.Add(item);
            }
            ShowLibraryMenu(add, menu);
        };
        var refresh = LibraryButton("刷新", () => { notice = null; _ = RenderAsync(force: true); });
        var body = SetPage("手机工作区", "从本机 Agent 发现工作区，也可以添加文件夹。开启手机控制后，已配对的手机即可使用。", refresh, add);
        body.Children.Add(LibraryButton("查看手机目录和 Bot 工作区申请", () => _ = ShowWorkspaceRequestsAsync()));
        if (notice is not null || data is null || catalog.Current.Errors.Length > 0)
            body.Children.Add(Text(notice ?? (data is null ? "暂时无法读取手机授权，请刷新重试。" : "部分 Agent 的本地索引暂不可用。"), 13, "LinkSecondary"));
        var toolbar = new DockPanel { Margin = new(0, 10, 0, 8) };
        var list = new StackPanel();
        var filter = LibraryPicker("筛选工作区授权", [new(null, "全部工作区"), new("on", "已加入手机控制"), new("off", "未加入手机控制")],
            accessFilter, 166, FolderIcon(), (value, _) => { accessFilter = value; Draw(); });
        toolbar.Children.Add(filter);
        var searchFrame = new Border { Margin = new(8, 0, 0, 0), CornerRadius = new(7), BorderThickness = new(1),
            Width = 175, Padding = new(8, 3, 8, 3) };
        searchFrame.SetResourceReference(Border.BorderBrushProperty, "LinkLine");
        var searchBox = new Grid();
        var placeholder = Text("查找名称或路径", 12, "LinkSecondary");
        placeholder.IsHitTestVisible = false;
        var search = new TextBox { Background = System.Windows.Media.Brushes.Transparent, BorderThickness = new(0),
            Text = accessSearch, VerticalContentAlignment = VerticalAlignment.Center };
        search.SetResourceReference(ForegroundProperty, "LinkText");
        AutomationProperties.SetName(search, "查找工作区名称或路径");
        placeholder.Visibility = accessSearch.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        searchBox.Children.Add(placeholder);
        searchBox.Children.Add(search);
        searchFrame.Child = searchBox;
        toolbar.Children.Add(searchFrame);
        search.TextChanged += (_, _) =>
        {
            accessSearch = search.Text;
            placeholder.Visibility = accessSearch.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
            Draw();
        };
        var summary = Text($"共 {rows.Count} 个工作区  ·  已授权 {rows.Count(row => row.Granted)} 个", 12, "LinkSecondary");
        summary.HorizontalAlignment = HorizontalAlignment.Right;
        toolbar.Children.Add(summary);
        body.Children.Add(toolbar);
        body.Children.Add(list);
        Draw();

        void Draw()
        {
            list.Children.Clear();
            foreach (var group in rows.Where(row => accessFilter is null || (accessFilter == "on") == (row.Granted || row.PendingKey is not null))
                .Where(row => row.Name.Contains(accessSearch.Trim(), StringComparison.OrdinalIgnoreCase)
                    || row.Directory.Contains(accessSearch.Trim(), StringComparison.OrdinalIgnoreCase))
                .GroupBy(row => row.Granted || row.PendingKey is not null ? 0 : row.CanChange ? 1 : 2).OrderBy(group => group.Key))
            {
                list.Children.Add(SectionLabel(group.Key switch { 0 => "已加入手机控制", 1 => "可授权的工作区", _ => "暂不可用" }));
                foreach (var row in group.OrderBy(row => row.Name, StringComparer.CurrentCultureIgnoreCase).ThenBy(row => row.Engine))
                {
                    var toggle = new CheckBox
                    {
                        Style = (Style)Resources["MobileSwitch"], IsChecked = row.Granted || row.PendingKey is not null,
                        IsEnabled = data is not null && row.CanChange, ToolTip = row.Hint ?? "允许已配对的手机使用这个工作区",
                        VerticalAlignment = VerticalAlignment.Center,
                    };
                    AutomationProperties.SetName(toggle, $"{row.Source} · {row.Directory} 手机控制");
                    async void ChangePermission(object sender, RoutedEventArgs args)
                    {
                        if (scopeBusy) return;
                        body.IsEnabled = false;
                        var enable = toggle.IsChecked == true;
                        var request = !enable && row.PendingKey is not null ? new LinkRequest("cancelDiscoveredWorkspace", row.PendingKey)
                            : row.Scope is not null ? new("setWorkspaceAccess", Args: new JsonObject
                            { ["scope"] = JsonSerializer.SerializeToNode(row.Scope, LinkProtocol.Json), ["enabled"] = enable })
                            : new("enableDiscoveredWorkspace", Args: new JsonObject { ["engine"] = row.Engine, ["directory"] = row.Directory });
                        await SetScopeAsync(request);
                    }
                    toggle.Checked += ChangePermission;
                    toggle.Unchecked += ChangePermission;
                    var trailing = new StackPanel { Orientation = Orientation.Horizontal };
                    if (row.Hint is not null)
                    {
                        var hint = Text(row.Hint, 12, "LinkSecondary");
                        hint.Margin = new(0, 0, 8, 0);
                        trailing.Children.Add(hint);
                    }
                    trailing.Children.Add(toggle);
                    list.Children.Add(SettingsRow(row.Name, row.Source + "  ·  " + row.Directory, FolderIcon(), trailing));
                }
            }
            if (list.Children.Count == 0) list.Children.Add(SectionLabel(accessFilter == "on" ? "还没有授权给手机的工作区" : "此范围内暂无工作区"));
        }
        if (rows.Any(row => row.PendingKey is not null))
        {
            do { await Task.Delay(TimeSpan.FromSeconds(4)); }
            while (version == pageVersion && IsVisible && (search.IsKeyboardFocusWithin || filter.IsDropDownOpen || add.IsKeyboardFocusWithin));
            if (version == pageVersion && IsVisible && !scopeBusy) _ = RenderAsync();
        }
    }

    private List<PhoneWorkspace> PhoneWorkspaces(JsonNode? access)
    {
        var selected = access?["selected"]?.Deserialize<LaunchScope[]>(LinkProtocol.Json)?.ToHashSet() ?? [];
        var available = access?["available"]?.Deserialize<LaunchScope[]>(LinkProtocol.Json)?.ToHashSet() ?? [];
        var pending = access?["pending"]?.Deserialize<string[]>(LinkProtocol.Json)?.ToHashSet() ?? [];
        var scopes = (access?["workspaceScopes"] as JsonArray)?.OfType<JsonObject>().ToDictionary(
            row => ToText(row["key"])!, row => row["scope"]!.Deserialize<LaunchScope>(LinkProtocol.Json)!) ?? [];
        var found = Workspaces().ToList();
        foreach (var item in (access?["manual"] as JsonArray)?.OfType<JsonObject>() ?? [])
            if (ToText(item["engine"]) is { } source && ToText(item["directory"]) is { } path)
                found.Add(new("manual", source, path, Path.GetFileName(path) is { Length: > 0 } name ? name : path));
        var rows = new List<PhoneWorkspace>();
        foreach (var engineGroup in found.GroupBy(row => MobileEngine(row.Engine)))
        foreach (var group in engineGroup.GroupBy(row => Path.TrimEndingDirectorySeparator(row.Directory), StringComparer.OrdinalIgnoreCase))
        {
            var engine = engineGroup.Key;
            var registrations = managed.Where(agent => agent.Engine == engine && PathsEqual(agent.Project, group.Key)).ToArray();
            var scope = registrations.Select(agent => scopes.GetValueOrDefault(agent.Key)).OfType<LaunchScope>()
                .OrderByDescending(selected.Contains).ThenByDescending(available.Contains).FirstOrDefault();
            var waiting = registrations.FirstOrDefault(agent => pending.Contains(agent.Key))?.Key;
            var granted = scope is not null && selected.Contains(scope);
            var canStart = EngineCatalog.CanStartPhone(engine, managed) && Directory.Exists(group.Key);
            var canChange = granted || waiting is not null || (scope is not null ? available.Contains(scope) : canStart);
            var sources = string.Join("、", group.Select(row => EngineCatalog.Name(row.Engine)).Distinct());
            if (group.Any(row => row.Key == "manual")) sources = "手动添加 · " + sources;
            if (group.Any(row => row.Engine != engine)) sources += " · 手机使用 " + EngineCatalog.Name(engine);
            var hint = waiting is not null ? "正在准备" : !canChange ? (Directory.Exists(group.Key) ? "等待 Worker 接入" : "目录不可用") : null;
            rows.Add(new(group.First().Name, group.Key, engine, sources, scope, waiting, granted, canChange, hint));
        }
        // External workers can publish launch scopes without a local folder registration.
        foreach (var scope in selected.Concat(available).Distinct().Except(rows.Select(row => row.Scope).OfType<LaunchScope>()))
            rows.Add(new(scope.ProjectId, scope.BackendStoreId, scope.EngineId, EngineCatalog.Name(scope.EngineId),
                scope, null, selected.Contains(scope), true, "外部 Worker"));
        return rows;
    }

    private static TextBlock SectionLabel(string name)
    {
        var caption = Text(name, 13, "LinkSecondary");
        caption.FontWeight = FontWeights.SemiBold;
        caption.Margin = new(0, 15, 0, 5);
        return caption;
    }

    private static Border SettingsRow(string title, string? detail, FrameworkElement icon, FrameworkElement? trailing = null)
    {
        var row = new DockPanel { Margin = new(5, 9, 5, 9), MinHeight = 35 };
        if (trailing is not null) { DockPanel.SetDock(trailing, Dock.Right); row.Children.Add(trailing); }
        icon.Margin = new(0, 0, 12, 0);
        icon.VerticalAlignment = VerticalAlignment.Center;
        row.Children.Add(icon);
        var labels = Labels(title, detail);
        labels.VerticalAlignment = VerticalAlignment.Center;
        labels.Margin = new(0, 0, 8, 0);
        labels.ToolTip = detail;
        ((TextBlock)labels.Children[0]).FontWeight = FontWeights.SemiBold;
        row.Children.Add(labels);
        var line = new Border { Child = row, BorderThickness = new(0, 0, 0, 1) };
        line.SetResourceReference(Border.BorderBrushProperty, "LinkLine");
        return line;
    }
}

