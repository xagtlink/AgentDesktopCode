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

public partial class MainWindow
{
    private sealed record AccessClient(string Id, string Brand, string Client, bool Native = true);
    private sealed record AccessSource(string Path, string Kind);
    private sealed record SourceInspection(Dictionary<string, AccessSource> Sources, string[] Unreadable);
    private sealed record EngineGrant(string EngineId, bool CanControl, bool Enabled);
    private sealed record AccessPhone(string DeviceGrantId, string? Label, string GrantRevision, EngineGrant[] Engines, bool UnclassifiedTasks);
    private static AccessClient[] AccessClients(IReadOnlySet<string> engines)
    {
        // Keep an enrolled legacy CLI's real ID for phone controls. Two distinct
        // registrations can coexist and must never share a control switch.
        var legacy = engines.Contains("acp-cursor");
        var unified = engines.Contains("acp-grok-cli");
        return [
            new("claude-desktop", "Claude", "桌面版"), new("claude", "Claude", "CLI"),
            new("codex-desktop", "Codex", "桌面版"), new("codex", "Codex", "CLI"),
            new("grok", "Grok Build", "桌面版"),
            new(legacy && !unified ? "acp-cursor" : "acp-grok-cli", "Grok Build", "CLI", false),
            .. legacy && unified ? new[] { new AccessClient("acp-cursor", "Grok Build", "CLI（旧版）", false) } : [],
            new("gemini", "Gemini", "CLI", false), new("devin", "Devin", "桌面版"),
            new("devin-cloud", "Devin", "云端", false), new("opencode", "OpenCode", "CLI"),
        ];
    }

    private string? accessPhoneId, accessMcpEngine, accessMcpPath, accessWorkspaceKey;
    private bool savingAgentControl;

    private static async Task<SourceInspection?> InspectAccessAsync()
    {
        try
        {
            var json = await NativeSessions.ReadNodeAsync("NativeSessions.mjs", TimeSpan.FromSeconds(15), "--agent-access");
            return JsonSerializer.Deserialize<SourceInspection>(json, LinkProtocol.Json);
        }
        catch (Exception error) when (IsUnavailable(error) || error is Win32Exception) { return null; }
    }

    private static async Task<AccessPhone[]?> ReadAccessPhonesAsync(CancellationToken cancellation)
    {
        try
        {
            var reply = await LinkProtocol.CallAsync(new("agentAccess"), cancellation);
            return reply.Ok ? reply.Data?.Deserialize<AccessPhone[]>(LinkProtocol.Json) : null;
        }
        catch (Exception error) when (IsUnavailable(error)) { return null; }
    }

    private async Task RenderAgentAccessAsync(int version)
    {
        var body = SetPage("Agent 接入");
        var loading = Text("正在读取本机 Agent 和配对授权…", 13, "LinkSecondary");
        body.Children.Add(loading);
        var sources = InspectAccessAsync();
        // The host serves one pipe request at a time. Avoid competing with discovery
        // and retry only the read, never a control change.
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        var devices = await ReadAccessPhonesAsync(deadline.Token);
        if (version != pageVersion) return;
        await ReadManagedAsync();
        if (version != pageVersion) return;
        if (devices is null)
        {
            loading.Text = "正在重新读取手机授权…";
            foreach (var delay in new[] { 300, 800, 1600 })
            {
                if (deadline.IsCancellationRequested) break;
                await Task.Delay(delay);
                if (version != pageVersion) return;
                if (deadline.IsCancellationRequested) break;
                devices = await ReadAccessPhonesAsync(deadline.Token);
                if (version != pageVersion) return;
                if (devices is not null) break;
            }
        }
        var probe = await sources;
        if (version != pageVersion) return;
        var paired = devices ?? [];
        var registrations = managed;
        var workers = paired.SelectMany(p => p.Engines).Select(g => g.EngineId)
            .Concat(registrations.Select(a => a.Engine)).ToHashSet(StringComparer.Ordinal);
        var available = EngineCatalog.Candidates.Where(c => c.Available).ToArray();
        var standard = AccessClients(workers.Union(available.Select(c => c.Id)).ToHashSet(StringComparer.Ordinal));
        var clients = standard.Concat(workers.Except(standard.Select(c => c.Id)).Order()
            .Select(id => new AccessClient(id, EngineCatalog.Name(id), "Worker", false))).ToArray();
        var installs = await Task.Run(() => clients.ToDictionary(c => c.Id, c =>
        {
            // ACP registrations use our Node runtime. Show the provider command instead.
            var path = EngineCatalog.IsAcp(c.Id) ? available.FirstOrDefault(a => a.Id == c.Id)?.ProviderCommand
                : registrations.Where(a => a.Engine == c.Id && a.Executable is not null)
                    .OrderByDescending(a => a.Running).ThenByDescending(a => a.Enabled).FirstOrDefault()?.Executable;
            return AgentInstallation.Find(c.Id, path);
        }));
        if (version != pageVersion) return;
        body.Children.Remove(loading);
        var choices = new List<LibraryChoice>();
        var phoneNames = new Dictionary<string, string>();
        foreach (var phone in paired)
        {
            var name = phone.Label ?? "手机";
            if (paired.Count(d => d.Label == phone.Label) > 1)
                name += " · " + phone.DeviceGrantId[^Math.Min(8, phone.DeviceGrantId.Length)..];
            phoneNames.Add(phone.DeviceGrantId, name);
            choices.Add(new(phone.DeviceGrantId, name, phone.DeviceGrantId));
        }
        if (paired.Length == 1 && accessPhoneId is null) accessPhoneId = paired[0].DeviceGrantId;
        var selected = paired.FirstOrDefault(d => d.DeviceGrantId == accessPhoneId);
        if (selected is null) choices.Insert(0, new(null, devices is null ? "授权暂不可读" : paired.Length == 0 ? "尚未配对手机" : "选择手机"));
        var header = (DockPanel)body.Children[0];
        var actions = (WrapPanel)header.Children[0];
        actions.Children.Add(Text("当前手机  ", 13, "LinkSecondary"));
        var grid = new StackPanel();
        var notice = Text("", 13, "LinkWarn");
        notice.Margin = new(0, 0, 0, 8);
        notice.Visibility = Visibility.Collapsed;
        if (devices is null)
        {
            notice.Text = "暂时无法读取手机授权，请点击刷新重试。";
            notice.Visibility = Visibility.Visible;
        }
        body.Children.Add(notice);
        var phonePicker = LibraryPicker("当前手机", [.. choices], selected?.DeviceGrantId, 186,
            LibraryGlyph("M4,1 H12 V15 H4 Z M7,12 H9", "LinkSecondary"), (id, _) =>
            {
                accessPhoneId = id;
                selected = paired.FirstOrDefault(d => d.DeviceGrantId == id);
                Draw();
            });
        phonePicker.IsEnabled = paired.Length > 0;
        actions.Children.Add(phonePicker);
        actions.Children.Add(LibraryButton("刷新", () => _ = RenderAsync()));
        body.Children.Add(grid);
        Draw();

        async Task ChangeControlAsync(AccessPhone owner, EngineGrant grant)
        {
            if (!grant.CanControl || savingAgentControl || version != pageVersion || owner.DeviceGrantId != accessPhoneId) return;
            savingAgentControl = true;
            grid.IsEnabled = actions.IsEnabled = false;
            notice.Visibility = Visibility.Collapsed;
            try
            {
                var result = await LinkProtocol.CallAsync(new("setAgentControl", owner.DeviceGrantId, new JsonObject {
                    ["expectedGrantRevision"] = owner.GrantRevision, ["engineId"] = grant.EngineId, ["enabled"] = !grant.Enabled }));
                if (!result.Ok || result.Data is not JsonObject data ||
                    data["enabled"] is not JsonValue enabled || !enabled.TryGetValue<bool>(out var actual) || actual == grant.Enabled ||
                    data["grantRevision"] is not JsonValue revision || !revision.TryGetValue<string>(out var next))
                    throw new IOException("Unconfirmed control change");
                if (version != pageVersion) return;

                // Update just this phone's revision and switch without losing the scroll position.
                var updated = owner with { GrantRevision = next,
                    Engines = owner.Engines.Select(e => e == grant ? e with { Enabled = actual } : e).ToArray() };
                paired[Array.IndexOf(paired, owner)] = updated;
                selected = updated;
                Draw();
            }
            catch (Exception error) when (IsUnavailable(error))
            {
                notice.Text = "未能确认手机控制权限，点击刷新核对后再试。";
                notice.Visibility = Visibility.Visible;
            }
            finally
            {
                savingAgentControl = false;
                grid.IsEnabled = actions.IsEnabled = true;
            }
        }

        void Draw()
        {
            grid.Children.Clear();
            // Installation, local history and phone permissions are independent.
            var local = clients.Where(c => c.Id != "devin-cloud").ToArray();
            DrawGroup("已安装", local.Where(c => installs[c.Id] != null));
            DrawGroup("未安装", local.Where(c => installs[c.Id] == null && c.Client != "Worker"));
            DrawGroup("其他接入", clients.Where(c => c.Id == "devin-cloud" ||
                c.Client == "Worker" && installs[c.Id] == null));
        }

        void DrawGroup(string label, IEnumerable<AccessClient> entries)
        {
            var group = entries.ToArray();
            if (group.Length == 0) return;
            var rows = new StackPanel();
            var frame = new Border { Child = rows, CornerRadius = new(10), BorderThickness = new(1),
                Margin = new(0, 0, 0, 16) };
            frame.SetResourceReference(Border.BorderBrushProperty, "LinkLine");
            grid.Children.Add(frame);
            var titles = AccessGrid();
            var headerRow = new Border { Child = titles, CornerRadius = new(9, 9, 0, 0) };
            headerRow.SetResourceReference(Border.BackgroundProperty, "LinkSubtle");
            var heading = Text($"{label} · {group.Length}", 13);
            heading.FontWeight = FontWeights.SemiBold;
            Cell(titles, 0, heading);
            Cell(titles, 1, Text("版本", 13, "LinkSecondary"));
            Cell(titles, 2, Text(Ui.T("Link 接入状态", "Link status"), 13, "LinkSecondary"));
            Cell(titles, 3, Text("手机控制", 13, "LinkSecondary"));
            rows.Children.Add(headerRow);
            foreach (var entry in group)
            {
                var app = installs[entry.Id];
                var client = entry.Id == "opencode" && app?.Desktop == true ? entry with { Client = "桌面版" } : entry;
                var file = probe?.Sources.GetValueOrDefault(client.Id);
                var owner = selected;
                var grant = owner?.Engines.FirstOrDefault(e => e.EngineId == client.Id);
                var agents = registrations.Where(a => a.Engine == client.Id).ToArray();
                var status = client.Id switch
                {
                    _ when agents.Any(a => a.Running && a.Enabled && a.BackendStoreId != null) => "已接入",
                    _ when agents.Length > 0 => agents.Any(a => a.Enabled) ? "未运行" : "已停用",
                    _ when file is not null => "可读取",
                    _ when client.Native && (probe is null || probe.Unreadable.Contains(client.Id)) => "暂不可读",
                    _ when app is not null => "未接入",
                    "devin-cloud" or "gemini" => "计划接入",
                    _ => "未发现",
                };
                var row = AccessGrid();
                row.MinHeight = 61;
                Cell(row, 0, AccessIdentity(client, app));
                var number = Text(app?.Version ?? (label == "未安装" ? "未安装" : "—"), 13, app?.Version is null ? "LinkSecondary" : "LinkText");
                number.TextTrimming = TextTrimming.CharacterEllipsis;
                number.ToolTip = app?.Version;
                Cell(row, 1, number);
                var state = new StackPanel { Orientation = Orientation.Horizontal };
                var color = status switch { "已接入" => "LinkReady", "可读取" => "LinkLibraryAccent", _ => "LinkSecondary" };
                var dot = new System.Windows.Shapes.Ellipse { Width = 7, Height = 7, Margin = new(0, 0, 6, 0) };
                dot.SetResourceReference(System.Windows.Shapes.Shape.FillProperty, color);
                state.Children.Add(dot);
                state.Children.Add(Text(status, 13, color));
                state.ToolTip = file != null ? "Link 可读取本地" + file.Kind : "Link 接入状态 · " + status;
                Cell(row, 2, state);
                var uncertain = devices is null || owner?.UnclassifiedTasks == true && grant is null;
                if (uncertain)
                {
                    Cell(row, 3, Text("待确认", 13, "LinkSecondary"));
                }
                else
                {
                    var toggle = new CheckBox
                    {
                        Style = (Style)Resources["MobileSwitch"],
                        IsChecked = grant?.Enabled == true,
                        IsEnabled = grant?.CanControl == true,
                        ToolTip = owner is null ? "请先选择手机"
                            : grant is null ? "此手机未接入，请在更多菜单中设置手机接入"
                            : !grant.CanControl ? "此手机仅可查看" : "允许当前手机控制 " + client.Brand + " " + client.Client,
                    };
                    ToolTipService.SetShowOnDisabled(toggle, true);
                    AutomationProperties.SetName(toggle, client.Brand + " " + client.Client + " 手机控制");
                    toggle.Click += async (_, _) =>
                    {
                        toggle.IsChecked = grant?.Enabled == true;
                        if (owner is not null && grant is not null) await ChangeControlAsync(owner, grant);
                    };
                    Cell(row, 3, toggle);
                }
                var menu = AccessMenu(client, app, file, owner, owner is null ? null : phoneNames[owner.DeviceGrantId]);
                var more = LibraryButton("⋯", () => ShowLibraryMenu(row, menu), new Thickness(6, 2, 6, 2));
                more.FontSize = 18;
                AutomationProperties.SetName(more, client.Brand + " " + client.Client + " 设置");
                row.Background = Brushes.Transparent;
                row.ContextMenu = menu;
                void Highlight()
                {
                    var active = row.IsMouseOver || row.IsKeyboardFocusWithin || menu.IsOpen;
                    if (active) row.SetResourceReference(Panel.BackgroundProperty, "LinkHover");
                    else row.Background = Brushes.Transparent;
                }
                row.MouseEnter += (_, _) => Highlight();
                row.MouseLeave += (_, _) => Highlight();
                more.IsKeyboardFocusWithinChanged += (_, _) => Highlight();
                menu.Opened += (_, _) => Highlight();
                menu.Closed += (_, _) => Highlight();
                row.ContextMenuOpening += (_, _) => menu.ClearValue(ContextMenu.PlacementProperty);
                Cell(row, 4, more);
                var line = new Border { Child = row, BorderThickness = new(0, 1, 0, 0) };
                line.SetResourceReference(Border.BorderBrushProperty, "LinkLine");
                rows.Children.Add(line);
            }
        }
    }

    private FrameworkElement AccessIdentity(AccessClient client, AgentInstallation? app)
    {
        var identity = new DockPanel();
        var badge = Badge(client.Id, 25);
        badge.VerticalAlignment = VerticalAlignment.Center;
        badge.Margin = new(0, 0, 10, 0);
        identity.Children.Add(badge);
        var lines = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        var title = new DockPanel { HorizontalAlignment = HorizontalAlignment.Left };
        var tag = new Border { Child = Text(client.Client, 11, "LinkSecondary"), CornerRadius = new(5),
            Padding = new(6, 1, 6, 1), Margin = new(8, 0, 0, 0) };
        tag.SetResourceReference(Border.BackgroundProperty, "LinkSubtle");
        DockPanel.SetDock(tag, Dock.Right);
        title.Children.Add(tag);
        var name = Text(client.Brand);
        name.FontWeight = FontWeights.SemiBold;
        name.TextTrimming = TextTrimming.CharacterEllipsis;
        title.Children.Add(name);
        lines.Children.Add(title);
        if (app is not null)
        {
            // Keep the filename visible even for deeply nested WindowsApps packages.
            var path = new DockPanel { HorizontalAlignment = HorizontalAlignment.Left,
                ToolTip = app.Executable, Margin = new(0, 3, 0, 0) };
            AutomationProperties.SetName(path, app.Executable);
            var fileName = Path.GetFileName(app.Executable);
            var file = Text(Path.DirectorySeparatorChar + fileName, 12, "LinkSecondary");
            file.TextTrimming = TextTrimming.CharacterEllipsis;
            DockPanel.SetDock(file, Dock.Right);
            path.Children.Add(file);
            var folder = Text(app.Executable[..^(fileName.Length + 1)], 12, "LinkSecondary");
            folder.TextTrimming = TextTrimming.CharacterEllipsis;
            path.Children.Add(folder);
            lines.Children.Add(path);
        }
        identity.Children.Add(lines);
        return identity;
    }

    private static Grid AccessGrid()
    {
        var grid = new Grid { MinHeight = 36 };
        grid.ColumnDefinitions.Add(new() { Width = new GridLength(1, GridUnitType.Star) });
        foreach (var width in new[] { 112, 114, 90, 44 })
            grid.ColumnDefinitions.Add(new() { Width = new GridLength(width) });
        return grid;
    }

    private static void Cell(Grid row, int index, FrameworkElement element)
    {
        element.Margin = new(index == 0 ? 13 : 4, 3, 4, 3);
        element.VerticalAlignment = VerticalAlignment.Center;
        if (index != 0) element.HorizontalAlignment = HorizontalAlignment.Center;
        Grid.SetColumn(element, index);
        row.Children.Add(element);
    }

    private ContextMenu AccessMenu(AccessClient client, AgentInstallation? app, AccessSource? file,
        AccessPhone? phone, string? phoneName)
    {
        var menu = new ContextMenu();
        menu.Items.Add(new MenuItem { Header = client.Brand + " · " + client.Client, IsEnabled = false });
        if (app is not null)
        {
            AddMenuItem(menu, "复制安装路径", () => CopySessionText(app.Executable));
            AddMenuItem(menu, "打开安装位置", () => OpenAccessFile(app.Executable));
        }
        var open = new MenuItem { Header = "打开" + (file?.Kind ?? "配置文件") + "所在位置", IsEnabled = file is not null };
        if (file is not null)
        {
            open.Header = Labels("打开" + file.Kind + "所在位置", file.Path);
            open.ToolTip = file.Path;
            open.Click += (_, _) => OpenAccessFile(file.Path);
        }
        menu.Items.Add(open);
        var settings = new MenuItem { Header = "Agent 设置" };
        menu.Items.Add(settings);
        if (client.Id is "codex" or "codex-desktop" or "claude" or "claude-desktop")
        {
            var mcp = new MenuItem { Header = "MCP 连接" };
            mcp.Click += (_, _) =>
            {
                accessMcpEngine = client.Id;
                accessMcpPath = client.Id == "claude-desktop" && file?.Kind == "配置文件" ? file.Path : null;
                Open("MCP 连接");
            };
            settings.Items.Add(mcp);
        }
        foreach (var agent in managed.Where(a => a.Engine == client.Id))
        {
            var item = new MenuItem { Header = TrayMenuModel.WorkspaceName(agent), ToolTip = agent.Project };
            item.Click += (_, _) => { accessWorkspaceKey = agent.Key; Open("高级配置"); };
            settings.Items.Add(item);
        }
        settings.IsEnabled = settings.Items.Count > 0;
        menu.Items.Add(new Separator());
        menu.Items.Add(new MenuItem { Header = phoneName is null ? "未选择手机" : "当前手机 · " + phoneName, IsEnabled = false });
        var phoneSettings = new MenuItem { Header = "手机接入设置", IsEnabled = phone is not null };
        phoneSettings.Click += (_, _) => { if (phone is not null) { connection.FocusPhone(phone.DeviceGrantId, client.Id); Open("手机列表"); } };
        menu.Items.Add(phoneSettings);
        return menu;
    }

    private void OpenAccessFile(string path)
    {
        try
        {
            if (!Path.IsPathFullyQualified(path) || !File.Exists(path)) throw new IOException("文件位置已变化，请刷新。");
            using var process = Process.Start(new ProcessStartInfo("explorer.exe", "/select,\"" + path + "\"") { UseShellExecute = false });
        }
        catch (Exception error) when (error is IOException or Win32Exception) { ShowError(error.Message); }
    }
}
