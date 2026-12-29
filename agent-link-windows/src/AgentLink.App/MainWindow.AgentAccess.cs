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
    private sealed record PcWorkspace(string Engine, string Path, string Name);
    private sealed record AccessPhone(string DeviceGrantId, string? Label, string GrantRevision, EngineGrant[] Engines, bool UnclassifiedTasks, List<PcWorkspace>? PcWorkspaces = null, string? MemberPhoneKey = null);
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

    private string? accessPhoneId;
    private bool savingAgentControl;

    private ComboBox AccessPhonePicker(List<PhoneChoice> choices)
    {
        var picker = new ComboBox
        {
            Width = 310, Height = 34, MaxDropDownHeight = 500,
            Style = (Style)Resources["LibraryPicker"],
            Tag = LibraryGlyph("M4,1 H12 V15 H4 Z M7,12 H9", "LinkSecondary"),
            ItemContainerStyle = (Style)Resources["AccessPhoneRow"],
            ItemTemplate = (DataTemplate)Resources["AccessPhoneChoice"],
            ItemsSource = choices, SelectedValuePath = nameof(PhoneChoice.Key),
            SelectedIndex = Math.Max(0, choices.FindIndex(choice => choice.Key == accessPhoneId)),
        };
        AutomationProperties.SetName(picker, "当前手机");
        TextSearch.SetTextPath(picker, nameof(PhoneChoice.Title));
        picker.SetBinding(ToolTipProperty, new System.Windows.Data.Binding("SelectedItem.Hint") { Source = picker });
        return picker;
    }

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
        var directoryTask = MemberPhones.ReadAsync();
        var sources = InspectAccessAsync();
        var localCatalog = catalog.RefreshAsync(force: true);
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
        var directory = await directoryTask;
        var probe = await sources;
        var native = await localCatalog;
        var choicesForPhone = await Task.Run(() => native.Workspaces.Where(w =>
            w.PhoneCandidate && Path.IsPathFullyQualified(w.Directory) &&
            !w.Directory.StartsWith(@"\\", StringComparison.Ordinal) && Directory.Exists(w.Directory)).ToArray());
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
        var choices = new List<PhoneChoice>();
        var phoneNames = new Dictionary<string, string>();
        var suffixes = PhoneActivity.PairingSuffixes(paired.Select(d => (d.MemberPhoneKey, (string?)d.DeviceGrantId)));
        foreach (var phone in paired)
        {
            var record = directory.Items.FirstOrDefault(p => p.Key == phone.MemberPhoneKey);
            var choice = PhoneChoice.For(phone.DeviceGrantId, record, "已配对", phone.Label, phone.MemberPhoneKey);
            if (suffixes.TryGetValue(phone.DeviceGrantId, out var suffix))
                choice = choice with { ShortId = choice.ShortId + suffix };
            phoneNames.Add(phone.DeviceGrantId, choice.Name);
            choices.Add(choice);
        }
        if (accessPhoneId is { } prior && paired.FirstOrDefault(d => d.MemberPhoneKey != null &&
            "member:" + d.MemberPhoneKey == prior) is { } connected) accessPhoneId = connected.DeviceGrantId;
        if (paired.Length == 1 && accessPhoneId is null) accessPhoneId = paired[0].DeviceGrantId;
        var selected = paired.FirstOrDefault(d => d.DeviceGrantId == accessPhoneId);
        var remaining = directory.Items.Where(p => !paired.Any(d => d.MemberPhoneKey == p.Key))
            .ToDictionary(p => "member:" + p.Key);
        foreach (var (key, phone) in remaining)
            choices.Add(PhoneChoice.For(key, phone, devices is null ? "待确认" : "未配对"));
        if (selected is null && (accessPhoneId is null || !remaining.ContainsKey(accessPhoneId)))
            accessPhoneId = choices.Count > 0 && paired.Length == 0 ? choices[0].Key : null;
        if (accessPhoneId is null) choices.Insert(0, new(null, devices is null ? "授权暂不可读" : choices.Count == 0 ? "暂无手机" : "选择手机"));
        var header = (DockPanel)body.Children[0];
        var actions = (WrapPanel)header.Children[0];
        actions.Children.Add(Text("当前手机  ", 13, "LinkSecondary"));
        var grid = new StackPanel();
        var notice = Text("", 13, "LinkWarn");
        notice.Margin = new(0, 0, 0, 8);
        notice.Visibility = Visibility.Collapsed;
        if (devices is null || directory.Error != null)
        {
            notice.Text = directory.Error ?? "暂时无法读取手机授权，请点击刷新重试。";
            notice.Visibility = Visibility.Visible;
        }
        body.Children.Add(notice);
        var workspaceWrites = new SemaphoreSlim(1, 1);
        var pairing = Text("", 13, "LinkSecondary");
        var phonePicker = AccessPhonePicker(choices);
        phonePicker.SelectionChanged += (_, _) =>
        {
            if (phonePicker.SelectedItem is not PhoneChoice choice) return;
            accessPhoneId = choice.Key;
            selected = paired.FirstOrDefault(d => d.DeviceGrantId == choice.Key);
            Draw();
        };
        phonePicker.IsEnabled = paired.Length + remaining.Count > 0;
        actions.Children.Add(phonePicker);
        actions.Children.Add(LibraryButton("刷新", () => _ = RenderAsync()));
        pairing.TextWrapping = TextWrapping.Wrap;
        pairing.Margin = new Thickness(0, 0, 0, 12);
        body.Children.Add(pairing);
        body.Children.Add(grid);
        Draw();
        _ = WatchPhonesAsync();

        async Task WatchPhonesAsync()
        {
            // A paired phone may report its model later without changing its grant.
            var baseline = paired.Select(d => (d.DeviceGrantId, d.MemberPhoneKey, d.Label)).ToHashSet();
            var nextRead = DateTimeOffset.UtcNow.AddSeconds(30);
            while (version == pageVersion)
            {
                await Task.Delay(3000);
                if (version != pageVersion) return;
                if (!IsVisible) continue;
                if (phonePicker.IsDropDownOpen || savingAgentControl || workspaceWrites.CurrentCount == 0) continue;
                try
                {
                    using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(8));
                    var status = await MemberPhones.StatusAsync(limit.Token);
                    if (status is not { Ready: true }) continue;
                    var latest = await ReadAccessPhonesAsync(limit.Token);
                    var changed = latest != null && (devices == null ||
                        !baseline.SetEquals(latest.Select(d => (d.DeviceGrantId, d.MemberPhoneKey, d.Label))));
                    if (directory.Error == null && directory.Owner != (status.MemberSignedIn ? status.MemberId : null))
                        changed = true;
                    if (!changed && status.MemberSignedIn && DateTimeOffset.UtcNow >= nextRead)
                    {
                        nextRead = DateTimeOffset.UtcNow.AddSeconds(30);
                        var updated = await MemberPhones.ReadAsync(status);
                        changed = updated.Error == null && (directory.Error != null || !updated.Items.SequenceEqual(directory.Items));
                    }
                    if (!changed || version != pageVersion || phonePicker.IsDropDownOpen || savingAgentControl ||
                        workspaceWrites.CurrentCount == 0) continue;
                    await RenderAsync();
                    return;
                }
                catch (Exception e) when (IsUnavailable(e)) { }
            }
        }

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

        // Keep the submenu open while saving several independent choices in order.
        async Task<bool> ChangeWorkspaceAsync(AccessPhone owner, PcWorkspace workspace, bool visible)
        {
            if (version != pageVersion || owner != selected || owner.PcWorkspaces == null) return false;
            await workspaceWrites.WaitAsync();
            try
            {
                var reply = await LinkProtocol.CallAsync(new("setPcWorkspace", owner.DeviceGrantId, new JsonObject {
                    ["engine"] = workspace.Engine, ["path"] = workspace.Path,
                    ["name"] = workspace.Name, ["visible"] = visible }));
                if (!reply.Ok) throw new IOException("Workspace not confirmed");
                if (visible) owner.PcWorkspaces.Add(workspace);
                else owner.PcWorkspaces.Remove(workspace);
                return true;
            }
            catch (Exception error) when (IsUnavailable(error))
            {
                notice.Text = "未能确认工作区设置，请刷新后重试。";
                notice.Visibility = Visibility.Visible;
                return false;
            }
            finally { workspaceWrites.Release(); }
        }

        void Draw()
        {
            grid.Children.Clear();
            pairing.Visibility = Visibility.Collapsed;
            if (accessPhoneId != null && remaining.TryGetValue(accessPhoneId, out var target) && devices != null)
            {
                pairing.Visibility = Visibility.Visible;
                pairing.Text = $"{target.Platform} · {target.Presence}　同一会员的手机连接本机后会自动配对。";
            }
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
                        ToolTip = owner is null ? (remaining.ContainsKey(accessPhoneId ?? "") ? "手机连接本机后可用" : "请先选择手机")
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
                var menu = AccessMenu(client, app, file, owner, owner is null ? null : phoneNames[owner.DeviceGrantId],
                    choicesForPhone, ChangeWorkspaceAsync);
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
        AccessPhone? phone, string? phoneName, NativeWorkspace[] choicesForPhone,
        Func<AccessPhone, PcWorkspace, bool, Task<bool>> changeWorkspace)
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
            mcp.Click += (_, _) => Open("MCP 连接");
            settings.Items.Add(mcp);
        }
        if (settings.Items.Count > 0) settings.Items.Add(new Separator());
        settings.Items.Add(new MenuItem { Header = phoneName == null ? "请先选择手机" : "手机可选工作区 · " + phoneName,
            IsEnabled = false });
        var saved = (phone?.PcWorkspaces ?? []).Where(w => w.Engine == client.Id).ToArray();
        var choices = choicesForPhone.Where(w => w.Engine == client.Id)
            .Select(w => new PcWorkspace(client.Id, w.Directory, w.Name));
        if (!client.Native)
            choices = choices.Concat(managed.Where(a => a.Engine == client.Id)
                .Select(a => new PcWorkspace(client.Id, a.Project, TrayMenuModel.WorkspaceName(a))));
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var items = saved.Concat(choices)
            .Where(w => Path.IsPathFullyQualified(w.Path) && !w.Path.Equals(home, StringComparison.OrdinalIgnoreCase)
                && !System.Text.RegularExpressions.Regex.IsMatch(w.Path,
                    @"(?:^|[\\/])Sessions?(?:-[0-9a-f]+)?(?:[\\/]|$)",
                    System.Text.RegularExpressions.RegexOptions.IgnoreCase))
            .DistinctBy(w => w.Path, StringComparer.OrdinalIgnoreCase)
            .OrderBy(w => w.Name, StringComparer.CurrentCultureIgnoreCase).ToArray();
        var supported = EngineCatalog.IsDelegated(client.Id);
        var duplicates = items.GroupBy(w => w.Name, StringComparer.CurrentCultureIgnoreCase)
            .Where(g => g.Count() > 1).Select(g => g.Key).ToHashSet(StringComparer.CurrentCultureIgnoreCase);
        foreach (var workspace in items)
        {
            var active = saved.Contains(workspace);
            var item = new MenuItem { Header = duplicates.Contains(workspace.Name) ? workspace.Path : workspace.Name,
                ToolTip = workspace.Path, IsCheckable = true, IsChecked = active,
                StaysOpenOnClick = true, IsEnabled = supported && phone?.PcWorkspaces != null };
            item.Click += async (_, _) =>
            {
                item.IsEnabled = false;
                if (phone != null && await changeWorkspace(phone, workspace, !active)) active = !active;
                item.IsChecked = active;
                item.IsEnabled = true;
            };
            settings.Items.Add(item);
        }
        if (items.Length == 0 || !supported)
            settings.Items.Add(new MenuItem { Header = supported ? "暂无工作区" : "暂不支持手机新建会话", IsEnabled = false });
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
