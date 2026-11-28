using System.IO;
using System.Diagnostics;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using ShapePath = System.Windows.Shapes.Path;

namespace AgentLink;

public partial class MainWindow
{
    private NativeSession? firstSearchResult;

    private void WireLibrarySearch()
    {
        SearchText.TextChanged += (_, _) =>
        {
            var empty = SearchText.Text.Length == 0;
            SearchPrompt.Visibility = SearchShortcut.Visibility = empty ? Visibility.Visible : Visibility.Collapsed;
            ClearSearch.Visibility = empty ? Visibility.Collapsed : Visibility.Visible;
            if (!initializing && current.Length == 0) RenderSessions();
        };
        ClearSearch.Click += (_, _) => { SearchText.Clear(); SearchText.Focus(); };
        PreviewKeyDown += (_, e) =>
        {
            if (e.Key == Key.K && Keyboard.Modifiers == ModifierKeys.Control)
            {
                if (current.Length > 0) Open("");
                SearchText.Focus();
                SearchText.SelectAll();
                e.Handled = true;
            }
            else if (SearchText.IsKeyboardFocused && e.Key == Key.Escape && SearchText.Text.Length > 0)
            {
                SearchText.Clear();
                e.Handled = true;
            }
            else if (SearchText.IsKeyboardFocused && e.Key == Key.Enter && firstSearchResult is { } session)
            {
                OpenSession(session.Engine, session);
                e.Handled = true;
            }
        };
    }

    private void RenderSessions(string? focusTab = null)
    {
        var workspaces = catalog.Current.Workspaces.ToDictionary(workspace => workspace.Key, StringComparer.Ordinal);
        var terms = SearchText.Text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var searching = terms.Length > 0;
        var source = searching ? null : engine;
        var selectedWorkspace = workspaceFilter is null || searching ? null
            : workspaces.Values.FirstOrDefault(space => SameWorkspace(space.Directory, workspaceFilter));
        NativeWorkspace? Workspace(NativeSession session) => workspaces.GetValueOrDefault(session.WorkspaceKey ?? "");
        var sessions = catalog.Current.Sessions.Where(row => searching ? Matches(row, Workspace(row), terms) :
            (source is null || row.Engine == source) &&
            (workspaceFilter is null || SameWorkspace(workspaceFilter, Workspace(row)?.Directory))).ToArray();
        firstSearchResult = searching ? sessions.FirstOrDefault(CanOpen) : null;
        var showHome = !searching && source is null && workspaceFilter is null;
        var chronological = recent || searching || selectedWorkspace is not null;

        var surface = new DockPanel { Margin = new(22, 17, 21, 10), MaxWidth = 1040 };
        var heading = new DockPanel { Margin = new(0, 0, 0, 15) };
        var create = OutlinedLibraryButton("新建会话", LibraryGlyph("M2,8 H14 M8,2 V14", "LinkSecondary"));
        create.Click += (_, _) => NewLibrarySession(create);
        DockPanel.SetDock(create, Dock.Right);
        heading.Children.Add(create);
        if (source is not null && selectedWorkspace is null)
        {
            var badge = Badge(source, 28);
            badge.Margin = new(0, 0, 9, 0);
            heading.Children.Add(badge);
        }
        var caption = Text(searching ? "搜索结果" :
            selectedWorkspace?.Name ?? (source is null ? "最近会话" : NativeSessions.Name(source)), 27);
        caption.FontWeight = FontWeights.SemiBold;
        caption.TextTrimming = TextTrimming.CharacterEllipsis;
        caption.ToolTip = selectedWorkspace?.Directory;
        heading.Children.Add(caption);
        DockPanel.SetDock(heading, Dock.Top);
        surface.Children.Add(heading);

        if (showHome && recent)
        {
            var openable = sessions.Where(CanOpen).ToDictionary(Identity, StringComparer.Ordinal);
            var lastOpened = library.Opened.Select(id => openable.GetValueOrDefault(id)).FirstOrDefault(row => row is not null);
            var featured = lastOpened ?? sessions.FirstOrDefault(CanOpen);
            if (featured is not null)
            {
                var card = ResumeCard(featured, Workspace(featured), lastOpened is not null);
                DockPanel.SetDock(card, Dock.Top);
                surface.Children.Add(card);
                sessions = sessions.Where(row => Identity(row) != Identity(featured)).ToArray();
            }
        }

        var toolbar = new DockPanel();
        var refresh = LibraryButton("刷新", () => _ = RenderAsync(force: true));
        refresh.Content = IconLabel("刷新", LibraryGlyph("M14,7 A6,6 0 1 0 14,11 M14,3 V7 H10", "LinkSecondary"), "LinkSecondary");
        AutomationProperties.SetName(refresh, "刷新");
        DockPanel.SetDock(refresh, Dock.Right);
        toolbar.Children.Add(refresh);
        var tabs = new StackPanel { Orientation = Orientation.Horizontal };
        Button? nextFocus = null;
        if (searching || selectedWorkspace is not null)
        {
            var summary = Text((searching ? "匹配的会话" : "会话") + $" · {sessions.Length}", 13, "LinkSecondary");
            tabs.Children.Add(summary);
        }
        else
        {
            foreach (var (label, useRecent) in new[] { ("时间顺序", true), ("工作区", false) })
            {
                var tab = new Button
                {
                    Content = label, Style = (Style)Resources["LibraryTab"], Tag = recent == useRecent ? "selected" : "",
                    Margin = new(0, 0, 24, 0),
                };
                AutomationProperties.SetItemStatus(tab, recent == useRecent ? "已选中" : "");
                tab.Click += (_, _) => { recent = useRecent; RenderSessions(tab.IsKeyboardFocused ? label : null); };
                if (label == focusTab) nextFocus = tab;
                tabs.Children.Add(tab);
            }
        }
        toolbar.Children.Add(tabs);
        var line = new Border { BorderThickness = new(0, 0, 0, 1), Child = toolbar, Margin = new(0, 0, 0, 4) };
        line.SetResourceReference(Border.BorderBrushProperty, "LinkLine");
        DockPanel.SetDock(line, Dock.Top);
        surface.Children.Add(line);

        if (catalog.Current.Errors is { Length: > 0 } errors)
        {
            var summary = Text(string.Join(" · ", errors), 12, "LinkSecondary");
            summary.TextWrapping = TextWrapping.Wrap;
            summary.Margin = new(2, 0, 0, 12);
            DockPanel.SetDock(summary, Dock.Top);
            surface.Children.Add(summary);
        }
        surface.Children.Add(SessionList(sessions, workspaces, searching, chronological, source is null,
            searching || !showHome || !chronological ? 24 : 5));
        Page.Content = surface;
        nextFocus?.Focus();
    }

    private FrameworkElement ResumeCard(NativeSession session, NativeWorkspace? workspace, bool opened)
    {
        var row = new DockPanel();
        var marker = new Border
        {
            CornerRadius = new(10), BorderThickness = new(1), Width = 48, Height = 48,
            Child = Badge(session.Engine, 31), Margin = new(0, 0, 15, 0), VerticalAlignment = VerticalAlignment.Center,
        };
        marker.SetResourceReference(Border.BackgroundProperty, "LinkCard");
        marker.SetResourceReference(Border.BorderBrushProperty, "LinkLine");
        row.Children.Add(marker);
        var resume = IconLabel("继续会话", LibraryGlyph("M4,13 L13,4 M6,4 H13 V11", "LinkLibraryAccent", 13),
            "LinkLibraryAccent", trailing: true);
        resume.Margin = new(12, 0, 0, 0);
        DockPanel.SetDock(resume, Dock.Right);
        row.Children.Add(resume);

        var labels = Labels(session.Title, NativeSessions.Name(session.Engine) + " · " + (workspace?.Name ?? "独立会话"));
        var title = (TextBlock)labels.Children[0];
        title.FontWeight = FontWeights.SemiBold;
        title.FontSize = 18;
        title.Margin = new(0, 2, 0, 2);
        var eyebrow = Text(opened ? "上次打开" : "最近活动", 12.5, "LinkLibraryAccent");
        eyebrow.FontWeight = FontWeights.SemiBold;
        labels.Children.Insert(0, eyebrow);
        row.Children.Add(labels);

        var card = LibraryButton("继续会话", () => OpenSession(session.Engine, session), padding: new(17, 13, 17, 13));
        card.Style = (Style)Resources["ResumeCard"];
        card.Content = row;
        card.ToolTip = session.Title;
        AutomationProperties.SetName(card, "继续会话 · " + session.Title);
        AutomationProperties.SetHelpText(card, opened ? "上次打开" : "最近活动");
        return card;
    }

    private void NewLibrarySession(Button anchor)
    {
        var menu = new ContextMenu { Style = (Style)Resources["SessionActionMenu"] };
        foreach (var source in Engines().Where(CanOpenFrom))
            AddMenuItem(menu, NativeSessions.Name(source), () => OpenSession(source, null), icon: Badge(source, 19));
        ShowLibraryMenu(anchor, menu);
    }

    private static bool Matches(NativeSession session, NativeWorkspace? workspace, string[] terms)
    {
        string text = string.Join(' ', session.Title, NativeSessions.Name(session.Engine), workspace?.Name,
            workspace?.Directory, session.Directory);
        return terms.All(term => text.Contains(term, StringComparison.OrdinalIgnoreCase));
    }

    private FrameworkElement SessionList(NativeSession[] sessions, Dictionary<string, NativeWorkspace> workspaces,
        bool searching, bool chronological, bool showSource, int pageSize)
    {
        var list = new StackPanel { Margin = new(0, 0, 7, 10) };
        if (sessions.Length == 0)
        {
            var empty = Text(searching ? "没有找到匹配的会话" : "暂无可浏览的本机会话", 14, "LinkSecondary");
            empty.Margin = new(12, 16, 12, 16);
            list.Children.Add(empty);
        }
        var entries = (chronological ? sessions.GroupBy(session => DayLabel(SessionTime(session)), StringComparer.Ordinal)
            : sessions.GroupBy(session => workspaces.GetValueOrDefault(session.WorkspaceKey ?? "")?.Directory ?? "",
                StringComparer.OrdinalIgnoreCase)).SelectMany(group => group.Select((session, index) =>
                (Session: session, Heading: index == 0 ? group.Key : null))).ToArray();

        var offset = 0;
        var label = chronological ? "显示更早的会话" : "显示更多会话";
        var more = LibraryButton(label, padding: new(8, 6, 8, 6));
        more.Content = IconLabel(label, LibraryGlyph("M4,4 L8,8 L12,4 M4,8 L8,12 L12,8", "LinkSecondary"), "LinkSecondary");
        AutomationProperties.SetName(more, label);
        more.Click += (_, _) => Append(24);
        more.HorizontalAlignment = HorizontalAlignment.Left;
        more.Margin = new(4, 8, 0, 0);
        Append(pageSize);
        return Scrollable(list);

        void Append(int count)
        {
            list.Children.Remove(more);
            foreach (var (session, heading) in entries.Skip(offset).Take(count))
            {
                var workspace = workspaces.GetValueOrDefault(session.WorkspaceKey ?? "");
                if (heading is not null)
                {
                    FrameworkElement group = chronological ? Text(heading, 12.5, "LinkSecondary") :
                        Labels(workspace?.Name ?? "独立会话", workspace?.Directory);
                    group.Margin = new(3, 15, 0, 4);
                    list.Children.Add(group);
                }
                list.Children.Add(SessionRow(session, workspace, insideProject: !chronological, showSource: showSource,
                    revealActions: offset == 0));
                offset++;
            }
            if (offset < entries.Length) list.Children.Add(more);
        }
    }

    private FrameworkElement SessionRow(NativeSession session, NativeWorkspace? workspace, bool insideProject,
        bool showSource, bool revealActions = false)
    {
        var row = new DockPanel();
        var currentSource = NativeSessions.Name(session.Engine);
        var canOpen = CanOpen(session);
        var arrow = canOpen ? LibraryGlyph("M4,13 L13,4 M6,4 H13 V11", "LinkLibraryAccent", 14) :
            LibraryGlyph("M14,8 A6,6 0 1 1 2,8 A6,6 0 1 1 14,8 M8,7 V11 M8,5 H8.1", "LinkSecondary", 14);
        arrow.Margin = new(10, 0, 6, 0);
        DockPanel.SetDock(arrow, Dock.Right);
        row.Children.Add(arrow);
        if (showSource)
        {
            var source = IconLabel(currentSource, Badge(session.Engine, 21), "LinkSecondary");
            source.Width = 145;
            source.Margin = new(8, 0, 10, 0);
            DockPanel.SetDock(source, Dock.Right);
            row.Children.Add(source);
        }
        var workspaceName = workspace?.Name ?? "独立会话";
        var labels = Labels(session.Title, null);
        ((TextBlock)labels.Children[0]).FontSize = 16;
        if (!insideProject || workspace is null)
        {
            var folder = IconLabel(workspaceName, FolderIcon(), "LinkSecondary", 12);
            folder.Margin = new(0, 2, 0, 0);
            labels.Children.Add(folder);
        }
        labels.VerticalAlignment = VerticalAlignment.Center;
        row.Children.Add(labels);
        var button = LibraryButton(session.Title, () =>
        {
            if (canOpen) OpenSession(session.Engine, session);
            else ShowError(currentSource + " 暂不支持定位原会话。");
        }, padding: new(8, 6, 4, 6));
        button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        button.Content = row;
        button.ToolTip = canOpen ? session.Title + "\n" + (workspace?.Directory ?? workspaceName) +
            (SessionTime(session) is { } time ? "\n" + time.ToString("g") : "") : currentSource + " 暂不支持定位原会话";
        AutomationProperties.SetName(button, session.Title + " · " + currentSource + " · " + workspaceName);
        return SessionActionsRow(button, session, workspace, revealActions);
    }

    private FrameworkElement SessionActionsRow(Button button, NativeSession session, NativeWorkspace? workspace, bool revealActions)
    {
        var entry = new DockPanel();
        var frame = new Border { CornerRadius = new(7), Child = entry, Background = Brushes.Transparent };
        var more = LibraryButton("+", padding: new(0));
        more.Content = LibraryGlyph("M2,8 H14 M8,2 V14", "LinkLibraryAccent");
        more.Width = 34;
        more.Height = 35;
        more.VerticalAlignment = VerticalAlignment.Center;
        more.HorizontalContentAlignment = HorizontalAlignment.Center;
        more.ToolTip = "会话操作";
        AutomationProperties.SetName(more, session.Title + "的会话操作");
        DockPanel.SetDock(more, Dock.Right);
        entry.Children.Add(more);
        entry.Children.Add(button);
        var menu = new ContextMenu { Style = (Style)Resources["SessionActionMenu"] };
        frame.ContextMenu = menu;
        void UpdateAppearance()
        {
            var active = frame.IsMouseOver || frame.IsKeyboardFocusWithin || menu.IsOpen;
            more.Opacity = active || revealActions ? 1 : 0;
            if (active) frame.SetResourceReference(Border.BackgroundProperty, "LinkHover");
            else frame.Background = Brushes.Transparent;
        }
        frame.MouseEnter += (_, _) => UpdateAppearance();
        frame.MouseLeave += (_, _) => UpdateAppearance();
        frame.IsKeyboardFocusWithinChanged += (_, _) => UpdateAppearance();
        menu.Opened += (_, _) => UpdateAppearance();
        menu.Closed += (_, _) => UpdateAppearance();
        UpdateAppearance();
        frame.ContextMenuOpening += (_, _) =>
        {
            PopulateSessionMenu(menu, session, workspace);
            menu.PlacementTarget = frame;
            menu.ClearValue(ContextMenu.PlacementProperty);
        };
        more.Click += (_, _) => { PopulateSessionMenu(menu, session, workspace); ShowLibraryMenu(frame, menu); };
        return frame;
    }

    private void PopulateSessionMenu(ContextMenu menu, NativeSession session, NativeWorkspace? workspace)
    {
        menu.Items.Clear();
        var title = IconLabel(session.Title, Badge(session.Engine, 20), "LinkSecondary", 12);
        title.Margin = new(8, 4, 8, 5);
        menu.Items.Add(new MenuItem
        {
            Header = title, IsEnabled = false, Focusable = false, Template = (ControlTemplate)Resources["SessionMenuHeading"],
        });
        AddMenuItem(menu, "在" + NativeSessions.Name(session.Engine) + "打开", () => OpenSession(session.Engine, session),
            CanOpen(session) ? null : "此 Agent 暂不支持定位原会话",
            LibraryGlyph("M4,13 L13,4 M6,4 H13 V11", "LinkSecondary"));
        menu.Items.Add(new Separator());
        AddSessionOperations(menu, session);
        var more = new MenuItem { Header = "更多操作…", Icon = LibraryGlyph("M3,8 H4 M7.5,8 H8.5 M12,8 H13", "LinkSecondary") };
        menu.Items.Add(more);
        var id = Identity(session);
        var pinned = library.Pins.Contains(id, StringComparer.Ordinal);
        AddMenuItem(more, pinned ? "取消置顶" : "置顶会话", () =>
            SaveLibraryPreferences(library with { Pins = pinned ? library.Pins.Where(other => other != id).ToArray() : [.. library.Pins, id] }));
        if (workspace is not null)
        {
            var favorite = library.Favorites.Contains(workspace.Directory, StringComparer.OrdinalIgnoreCase);
            AddMenuItem(more, favorite ? "从常用工作区移除" : "添加到常用工作区", () => SetFavorite(workspace.Directory, !favorite));
        }
        more.Items.Add(new Separator());
        AddMenuItem(more, "复制会话标题", () => CopySessionText(session.Title));
        AddMenuItem(more, "复制会话 ID", () => CopySessionText(session.Id));
        if (session.Directory is { } directory && Path.IsPathFullyQualified(directory))
        {
            AddMenuItem(more, "打开工作目录", () => OpenWorkDirectory(directory));
            AddMenuItem(more, "复制工作目录", () => CopySessionText(directory));
        }
        AddSavedSessions(more);
    }

    private void AddSavedSessions(MenuItem menu)
    {
        var pins = library.Pins.ToHashSet(StringComparer.Ordinal);
        var pinned = catalog.Current.Sessions.Where(session => pins.Contains(Identity(session))).ToArray();
        var favorites = library.Favorites.ToHashSet(StringComparer.OrdinalIgnoreCase);
        var favorite = catalog.Current.Workspaces.Where(space => favorites.Contains(space.Directory))
            .DistinctBy(space => space.Directory, StringComparer.OrdinalIgnoreCase).ToArray();
        if (pinned.Length == 0 && favorite.Length == 0) return;
        menu.Items.Add(new Separator());
        if (pinned.Length > 0)
        {
            var entries = new MenuItem { Header = "置顶会话" };
            foreach (var session in pinned)
                AddMenuItem(entries, session.Title, () => OpenSession(session.Engine, session),
                    CanOpen(session) ? null : "此 Agent 暂不支持定位原会话", Badge(session.Engine, 18));
            menu.Items.Add(entries);
        }
        if (favorite.Length > 0)
        {
            var entries = new MenuItem { Header = "常用工作区" };
            foreach (var workspace in favorite)
            {
                var item = AddMenuItem(entries, workspace.Name, () =>
                {
                    SearchText.Clear();
                    ApplyLibraryFilter(null, workspace.Directory);
                }, icon: FolderIcon());
                item.ToolTip = workspace.Directory;
            }
            menu.Items.Add(entries);
        }
    }

    private void OpenWorkDirectory(string directory)
    {
        try
        {
            if (!Directory.Exists(directory)) throw new IOException("原会话的工作目录不可用。");
            using var process = Process.Start(new ProcessStartInfo(directory) { UseShellExecute = true });
        }
        catch (Exception error) when (error is IOException or Win32Exception or UnauthorizedAccessException)
        {
            ShowError(error.Message);
        }
    }

    private void CopySessionText(string value)
    {
        try { Clipboard.SetText(value); }
        catch (ExternalException) { ShowError("暂时无法访问剪贴板，请重试。"); }
    }

    private MenuItem AddMenuItem(ItemsControl menu, string label, Action click, string? unavailable = null,
        FrameworkElement? icon = null)
    {
        var item = new MenuItem { Header = label, IsEnabled = unavailable is null, ToolTip = unavailable, Icon = icon };
        if (menu is ContextMenu)
            item.Style = (Style)Resources["SessionMenuCommand"];
        ToolTipService.SetShowOnDisabled(item, true);
        item.Click += (_, _) => click();
        menu.Items.Add(item);
        return item;
    }

    private static void ShowLibraryMenu(FrameworkElement anchor, ContextMenu menu)
    {
        menu.PlacementTarget = anchor;
        menu.Placement = PlacementMode.Custom;
        menu.CustomPopupPlacementCallback = (popup, target, offset) =>
        [
            new CustomPopupPlacement(new Point(target.Width - popup.Width, target.Height + 3), PopupPrimaryAxis.Horizontal),
            new CustomPopupPlacement(new Point(target.Width - popup.Width, -popup.Height - 3), PopupPrimaryAxis.Horizontal),
        ];
        menu.IsOpen = true;
    }

    private StackPanel SessionLeaves(NativeSession[] sessions)
    {
        var list = new StackPanel { Margin = new(18, 0, 0, 4) };
        if (sessions.Length == 0)
        {
            list.Children.Add(Text("暂无会话", 12, "LinkSecondary"));
            return list;
        }
        var offset = 0;
        var more = LibraryButton("展开更多会话");
        more.HorizontalAlignment = HorizontalAlignment.Left;
        more.Click += (_, _) => Append(20);
        Append(5);
        return list;

        void Append(int count)
        {
            list.Children.Remove(more);
            foreach (var session in sessions.Skip(offset).Take(count))
            {
                list.Children.Add(SessionRow(session, WorkspaceOf(session), insideProject: true, showSource: false));
                offset++;
            }
            if (offset < sessions.Length) list.Children.Add(more);
        }
    }

    private static bool CanOpen(NativeSession session) => CanOpenFrom(session.Engine);
    private static bool CanOpenFrom(string source) => source is "codex-desktop" or "codex" or "claude-desktop" or "claude" or "opencode";

    private static DateTimeOffset? SessionTime(NativeSession session) => session.Updated is > 0 and < 253402300800000L
        ? DateTimeOffset.FromUnixTimeMilliseconds(session.Updated).ToLocalTime() : null;

    private static string DayLabel(DateTimeOffset? time)
    {
        if (time is null) return "时间未知";
        var day = time.Value.Date;
        return day == DateTime.Today ? "今天" : day == DateTime.Today.AddDays(-1) ? "昨天" :
            day.ToString(day.Year == DateTime.Today.Year ? "M 月 d 日" : "yyyy 年 M 月 d 日");
    }

    private Button LibraryButton(string label, Action? click = null, Thickness? padding = null)
    {
        var button = new Button
        {
            Content = label, Style = (Style)Resources["PageButton"], Padding = padding ?? new(11, 6, 11, 6),
        };
        if (click is not null) button.Click += (_, _) => click();
        return button;
    }

    private Button OutlinedLibraryButton(string label, FrameworkElement icon)
    {
        var button = LibraryButton(label, padding: new(11, 6, 11, 6));
        button.Content = IconLabel(label, icon, "LinkText");
        button.Style = (Style)Resources["OutlinedLibraryButton"];
        AutomationProperties.SetName(button, label);
        return button;
    }

    private static DockPanel IconLabel(string label, FrameworkElement icon, string brush, double size = 13, bool trailing = false)
    {
        var panel = new DockPanel { VerticalAlignment = VerticalAlignment.Center };
        icon.Margin = trailing ? new(7, 0, 0, 0) : new(0, 0, 7, 0);
        if (trailing) DockPanel.SetDock(icon, Dock.Right);
        panel.Children.Add(icon);
        var text = Text(label, size, brush);
        text.TextTrimming = TextTrimming.CharacterEllipsis;
        panel.Children.Add(text);
        return panel;
    }

    private static ShapePath LibraryGlyph(string data, string brush, double size = 16)
    {
        var shape = new ShapePath
        {
            Data = Geometry.Parse(data), Width = size, Height = size, Stretch = Stretch.Uniform,
            VerticalAlignment = VerticalAlignment.Center, StrokeThickness = 1.35,
            StrokeStartLineCap = PenLineCap.Round, StrokeEndLineCap = PenLineCap.Round,
            StrokeLineJoin = PenLineJoin.Round, IsHitTestVisible = false,
        };
        shape.SetResourceReference(ShapePath.StrokeProperty, brush);
        return shape;
    }

    private ScrollViewer Scrollable(UIElement child)
    {
        var scroll = new ScrollViewer
        {
            Content = child, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, PanningMode = PanningMode.VerticalOnly,
        };
        scroll.Resources[typeof(ScrollBar)] = Resources["LibraryScrollBar"];
        return scroll;
    }

    private static ShapePath FolderIcon()
    {
        var shape = new ShapePath
        {
            Data = Geometry.Parse("M1,4 H6 L8,6 H15 V14 H1 Z"),
            Width = 13, Height = 13, Stretch = Stretch.Uniform, VerticalAlignment = VerticalAlignment.Center,
            StrokeThickness = 1.15, StrokeLineJoin = PenLineJoin.Round, IsHitTestVisible = false,
        };
        shape.SetResourceReference(ShapePath.StrokeProperty, "LinkSecondary");
        return shape;
    }
}
