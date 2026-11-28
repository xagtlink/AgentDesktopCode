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
        var sessions = catalog.Current.Sessions.Where(row => engine is null || row.Engine == engine).ToArray();
        var workspaces = catalog.Current.Workspaces.ToDictionary(workspace => workspace.Key, StringComparer.Ordinal);
        var terms = SearchText.Text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var searching = terms.Length > 0;
        if (searching)
            sessions = sessions.Where(session => Matches(session, workspaces.GetValueOrDefault(session.WorkspaceKey ?? ""), terms)).ToArray();
        firstSearchResult = searching ? sessions.FirstOrDefault(CanOpen) : null;

        var surface = new DockPanel { Margin = new(23, 19, 23, 10), MaxWidth = 1040 };
        var heading = new DockPanel { Margin = new(0, 0, 0, 17) };
        var create = LibraryButton("＋ 新建会话", padding: new(12, 7, 12, 7));
        var createFrame = new Border { CornerRadius = new(7), BorderThickness = new(1), Child = create };
        createFrame.SetResourceReference(Border.BorderBrushProperty, "LinkLine");
        AutomationProperties.SetName(create, "新建会话");
        create.Click += (_, _) => NewLibrarySession(create);
        DockPanel.SetDock(createFrame, Dock.Right);
        heading.Children.Add(createFrame);
        if (engine is not null && !searching)
        {
            var badge = Badge(engine, 28);
            badge.Margin = new(0, 0, 10, 0);
            heading.Children.Add(badge);
        }
        var caption = Text(searching ? "搜索结果" : engine is not null ? NativeSessions.Name(engine) : "最近会话", 25);
        caption.FontWeight = FontWeights.SemiBold;
        caption.TextTrimming = TextTrimming.CharacterEllipsis;
        heading.Children.Add(caption);
        DockPanel.SetDock(heading, Dock.Top);
        surface.Children.Add(heading);

        var toolbar = new DockPanel();
        var refresh = LibraryButton("刷新", () => _ = RenderAsync(force: true));
        var refreshLabel = Text("↻  刷新", 13, "LinkSecondary");
        refresh.Content = refreshLabel;
        AutomationProperties.SetName(refresh, "刷新");
        DockPanel.SetDock(refresh, Dock.Right);
        toolbar.Children.Add(refresh);
        var modes = new StackPanel { Orientation = Orientation.Horizontal };
        Button? nextFocus = null;
        foreach (var (label, useRecent) in new[] { ("时间顺序", true), ("工作区", false) })
        {
            var tab = new Button
            {
                Content = label, Style = (Style)Resources["LibraryTab"],
                Tag = recent == useRecent ? "selected" : "",
                Margin = new(0, 0, 22, 0),
            };
            tab.Click += (_, _) =>
            {
                recent = useRecent;
                RenderSessions(tab.IsKeyboardFocused ? label : null);
            };
            if (label == focusTab) nextFocus = tab;
            AutomationProperties.SetItemStatus(tab, recent == useRecent ? "已选中" : "");
            modes.Children.Add(tab);
        }
        toolbar.Children.Add(modes);
        var separator = new Border { BorderThickness = new(0, 0, 0, 1), Child = toolbar, Margin = new(0, 0, 0, 5) };
        separator.SetResourceReference(Border.BorderBrushProperty, "LinkLine");
        DockPanel.SetDock(separator, Dock.Top);
        surface.Children.Add(separator);

        var errors = catalog.Current.Errors;
        if (errors.Length > 0)
        {
            var summary = Text(string.Join(" · ", errors), 12, "LinkSecondary");
            summary.TextWrapping = TextWrapping.Wrap;
            summary.Margin = new(2, 0, 0, 12);
            DockPanel.SetDock(summary, Dock.Top);
            surface.Children.Add(summary);
        }
        if (!recent && sessions.Length > 0) surface.Children.Add(WorkspaceList(sessions, workspaces));
        else surface.Children.Add(SessionList(sessions, workspaces, searching));
        Page.Content = surface;
        nextFocus?.Focus();
    }

    private void NewLibrarySession(Button anchor)
    {
        if (engine is { } currentEngine && CanOpenFrom(currentEngine))
        {
            OpenSession(currentEngine, null);
            return;
        }
        var menu = new ContextMenu();
        foreach (var source in Engines().Where(CanOpenFrom))
            AddMenuItem(menu, NativeSessions.Name(source), () => OpenSession(source, null));
        ShowLibraryMenu(anchor, menu);
    }

    private static bool Matches(NativeSession session, NativeWorkspace? workspace, string[] terms)
    {
        string text = string.Join(' ', session.Title, NativeSessions.Name(session.Engine), workspace?.Name,
            workspace?.Directory, session.Directory);
        return terms.All(term => text.Contains(term, StringComparison.OrdinalIgnoreCase));
    }

    private FrameworkElement WorkspaceList(NativeSession[] sessions, Dictionary<string, NativeWorkspace> workspaces)
    {
        var groups = sessions.GroupBy(session => workspaces.GetValueOrDefault(session.WorkspaceKey ?? "")?.Directory ?? "",
            StringComparer.OrdinalIgnoreCase).ToArray();
        var list = new StackPanel { Margin = new(0, 6, 9, 10) };
        var shown = 0;
        var more = LibraryButton("显示更多工作区");
        more.HorizontalAlignment = HorizontalAlignment.Left;
        more.Click += (_, _) => Append(20);
        Append(20);
        return Scrollable(list);

        void Append(int count)
        {
            list.Children.Remove(more);
            foreach (var group in groups.Skip(shown).Take(count))
            {
                var project = workspaces.GetValueOrDefault(group.First().WorkspaceKey ?? "");
                var label = project?.Name ?? "独立会话";
                var detail = project?.Directory;
                var items = new StackPanel { Margin = new(22, 0, 0, 5) };
                var heading = new DockPanel();
                var countLabel = Text(group.Count().ToString(), 12, "LinkSecondary");
                DockPanel.SetDock(countLabel, Dock.Right);
                heading.Children.Add(countLabel);
                var chevron = Text("›", 16, "LinkSecondary");
                chevron.Margin = new(0, 0, 7, 0);
                heading.Children.Add(chevron);
                var folder = FolderIcon();
                folder.Margin = new(0, 0, 7, 0);
                heading.Children.Add(folder);
                heading.Children.Add(Labels(label, detail));
                var button = LibraryButton(label, padding: new(4, 7, 4, 7));
                button.Content = heading;
                button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                button.ToolTip = detail;
                AutomationProperties.SetName(button, label + (detail is null ? "" : " · " + detail));
                var key = "library:" + (engine ?? "all") + ":" + group.Key;
                var panel = new StackPanel();
                panel.Children.Add(button);
                panel.Children.Add(items);
                var materialized = false;
                void SetExpanded(bool open)
                {
                    chevron.Text = open ? "⌄" : "›";
                    AutomationProperties.SetItemStatus(button, open ? "已展开" : "已折叠");
                    items.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
                    if (!open || materialized) return;
                    materialized = true;
                    var entries = group.ToArray();
                    var visible = 0;
                    var showMore = LibraryButton("展开更多会话");
                    showMore.HorizontalAlignment = HorizontalAlignment.Left;
                    showMore.Click += (_, _) => AppendSessions();
                    AppendSessions();

                    void AppendSessions()
                    {
                        items.Children.Remove(showMore);
                        foreach (var session in entries.Skip(visible).Take(30))
                        {
                            items.Children.Add(SessionRow(session, project, SessionTime(session), insideProject: true));
                            visible++;
                        }
                        if (visible < entries.Length) items.Children.Add(showMore);
                    }
                }
                button.Click += (_, _) =>
                {
                    var open = items.Visibility != Visibility.Visible;
                    if (open) expanded.Add(key);
                    else expanded.Remove(key);
                    SetExpanded(open);
                };
                SetExpanded(expanded.Contains(key));
                list.Children.Add(panel);
                shown++;
            }
            if (shown < groups.Length) list.Children.Add(more);
        }
    }

    private FrameworkElement SessionList(NativeSession[] sessions, Dictionary<string, NativeWorkspace> workspaces,
        bool searching = false)
    {
        var list = new StackPanel { Margin = new(0, 0, 7, 10) };
        if (sessions.Length == 0)
        {
            var empty = Text(searching ? "没有找到匹配的会话" : "暂无可浏览的本机会话", 14, "LinkSecondary");
            empty.Margin = new(12, 16, 12, 16);
            list.Children.Add(empty);
        }
        var offset = 0;
        var lastDay = "";
        var more = LibraryButton("显示更早的会话");
        more.Click += (_, _) => Append(40);
        more.HorizontalAlignment = HorizontalAlignment.Left;
        more.Margin = new(4, 8, 0, 0);
        Append(32);
        return Scrollable(list);

        void Append(int count)
        {
            list.Children.Remove(more);
            foreach (var session in sessions.Skip(offset).Take(count))
            {
                var date = SessionTime(session);
                var day = DayLabel(date);
                if (!string.Equals(lastDay, day, StringComparison.Ordinal))
                {
                    var header = Text(day, 12, "LinkSecondary");
                    header.FontWeight = FontWeights.SemiBold;
                    header.Margin = new(0, 15, 0, 3);
                    list.Children.Add(header);
                    lastDay = day;
                }
                var workspace = workspaces.GetValueOrDefault(session.WorkspaceKey ?? "");
                list.Children.Add(SessionRow(session, workspace, date, insideProject: false));
                offset++;
            }
            if (offset < sessions.Length) list.Children.Add(more);
        }
    }

    private FrameworkElement SessionRow(NativeSession session, NativeWorkspace? workspace, DateTimeOffset? date, bool insideProject)
    {
        var row = new DockPanel();
        if (engine is null && !insideProject)
        {
            var badge = Badge(session.Engine);
            badge.Margin = new(0, 0, 10, 0);
            row.Children.Add(badge);
        }
        var currentSource = NativeSessions.Name(session.Engine);
        var canOpen = CanOpen(session);
        var ending = Text(date?.ToString("HH:mm") ?? "", 11.5, "LinkSecondary");
        ending.Margin = new(10, 0, 0, 0);
        DockPanel.SetDock(ending, Dock.Right);
        row.Children.Add(ending);
        var subtitle = engine is null ? currentSource : "";
        if (!insideProject)
        {
            if (subtitle.Length > 0) subtitle += "  ·  ";
            subtitle += workspace?.Name ?? "独立会话";
        }
        var labels = Labels(session.Title, null);
        var title = (TextBlock)labels.Children[0];
        title.FontSize = 15;
        if (subtitle.Length > 0)
        {
            var source = new DockPanel { Margin = new(0, 2, 0, 0) };
            var glyph = FolderIcon();
            glyph.Margin = new(0, 0, 4, 0);
            source.Children.Add(glyph);
            var description = Text(subtitle, 12, "LinkSecondary");
            description.TextTrimming = TextTrimming.CharacterEllipsis;
            source.Children.Add(description);
            labels.Children.Add(source);
        }
        row.Children.Add(labels);
        var button = LibraryButton(session.Title, () => OpenSession(session.Engine, session),
            padding: new(7, 6, 7, 6));
        button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        button.Content = row;
        button.IsEnabled = canOpen;
        ToolTipService.SetShowOnDisabled(button, true);
        button.ToolTip = canOpen ? "在 " + currentSource + " 中打开\n" + session.Title : currentSource + " 暂不支持定位原会话";
        AutomationProperties.SetName(button, session.Title + (subtitle.Length == 0 ? "" : " · " + subtitle));
        var entry = new DockPanel();
        var more = LibraryButton("+", padding: new(0));
        more.Width = 31;
        more.Focusable = true;
        more.FontSize = 18;
        more.HorizontalContentAlignment = HorizontalAlignment.Center;
        more.ToolTip = "会话操作";
        more.Opacity = 0;
        more.SetResourceReference(ForegroundProperty, "LinkLibraryAccent");
        AutomationProperties.SetName(more, session.Title + "的会话操作");
        DockPanel.SetDock(more, Dock.Right);
        entry.Children.Add(more);
        entry.Children.Add(button);
        entry.MouseEnter += (_, _) => more.Opacity = 1;
        entry.MouseLeave += (_, _) => more.Opacity = entry.IsKeyboardFocusWithin ? 1 : 0;
        entry.IsKeyboardFocusWithinChanged += (_, _) => more.Opacity = entry.IsKeyboardFocusWithin || entry.IsMouseOver ? 1 : 0;
        var menu = new ContextMenu();
        if (canOpen) AddMenuItem(menu, "打开原会话", () => OpenSession(session.Engine, session));
        AddMenuItem(menu, "复制会话标题", () => CopySessionText(session.Title));
        AddMenuItem(menu, "复制会话 ID", () => CopySessionText(session.Id));
        if (session.Directory is { } directory && Path.IsPathFullyQualified(directory))
        {
            AddMenuItem(menu, "打开工作目录", () => OpenWorkDirectory(directory));
            AddMenuItem(menu, "复制工作目录", () => CopySessionText(directory));
        }
        entry.ContextMenu = menu;
        entry.ContextMenuOpening += (_, _) =>
        {
            menu.PlacementTarget = entry;
            menu.ClearValue(ContextMenu.PlacementProperty);
        };
        entry.PreviewKeyDown += (_, args) =>
        {
            if (args.Key != Key.Apps && !(args.Key == Key.F10 && Keyboard.Modifiers == ModifierKeys.Shift)) return;
            args.Handled = true;
            ShowLibraryMenu(more, menu);
        };
        more.Click += (_, _) => ShowLibraryMenu(more, menu);
        return entry;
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

    private static void AddMenuItem(ContextMenu menu, string label, Action click)
    {
        var item = new MenuItem { Header = label };
        item.Click += (_, _) => click();
        menu.Items.Add(item);
    }

    private static void ShowLibraryMenu(FrameworkElement anchor, ContextMenu menu)
    {
        menu.PlacementTarget = anchor;
        menu.Placement = PlacementMode.Bottom;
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
                list.Children.Add(SessionRow(session, null, SessionTime(session), insideProject: true));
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
