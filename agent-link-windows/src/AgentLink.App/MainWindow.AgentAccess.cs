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

    private static async Task<AccessPhone[]?> ReadAccessPhonesAsync()
    {
        try
        {
            var reply = await LinkProtocol.CallAsync(new("agentAccess"));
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
        var phones = ReadAccessPhonesAsync();
        await Task.WhenAll(sources, phones, ReadManagedAsync());
        if (version != pageVersion) return;
        body.Children.Remove(loading);
        var probe = await sources;
        var devices = await phones;
        var choices = new List<LibraryChoice>();
        var paired = devices ?? [];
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

        void Draw()
        {
            grid.Children.Clear();
            var titles = AccessGrid();
            titles.SetResourceReference(Panel.BackgroundProperty, "LinkSubtle");
            var headings = new[] { "Agent", "客户端", Ui.T("xagt link 读取", "xagt link read"), "手机接入", "手机控制" };
            for (var i = 0; i < headings.Length; i++) Cell(titles, i, Text(headings[i], 13));
            grid.Children.Add(titles);
            var workers = paired.SelectMany(p => p.Engines).Select(g => g.EngineId)
                .Concat(managed.Select(a => a.Engine)).ToHashSet(StringComparer.Ordinal);
            var available = EngineCatalog.Candidates.Where(c => c.Available).Select(c => c.Id).ToHashSet(StringComparer.Ordinal);
            var standard = AccessClients(workers.Union(available).ToHashSet(StringComparer.Ordinal));
            var clients = standard.Concat(workers.Except(standard.Select(c => c.Id)).Order()
                .Select(id => new AccessClient(id, EngineCatalog.Name(id), "Worker", false)));
            string? previousBrand = null;
            foreach (var client in clients)
            {
                var file = probe?.Sources.GetValueOrDefault(client.Id);
                var grant = selected?.Engines.FirstOrDefault(e => e.EngineId == client.Id);
                var status = client.Id switch
                {
                    _ when file is not null => "可读取",
                    "acp-grok-cli" or "acp-cursor" => available.Contains(client.Id) ? "已检测到"
                        : workers.Contains(client.Id) ? "无本地索引" : "未发现",
                    _ when !client.Native => workers.Contains(client.Id) ? "无本地索引" : "计划接入",
                    _ when probe is null || probe.Unreadable.Contains(client.Id) => "暂不可读",
                    "grok" when NativeSessions.GrokInstalled => "已安装",
                    _ => "未发现",
                };
                var row = AccessGrid();
                var brand = new StackPanel { Orientation = Orientation.Horizontal };
                brand.Children.Add(Badge(client.Brand switch { "Codex" => "codex-desktop", "Claude" => "claude-desktop", _ => client.Id }, 21));
                var label = Text(client.Brand); label.Margin = new(8, 0, 0, 0); brand.Children.Add(label);
                if (previousBrand != client.Brand) Cell(row, 0, brand);
                previousBrand = client.Brand;
                Cell(row, 1, Text(client.Client));
                Cell(row, 2, Text(status, 13, file is not null ? "LinkReady" : "LinkSecondary"));
                var uncertain = devices is null || selected?.UnclassifiedTasks == true && grant is null;
                Cell(row, 3, Text(uncertain ? "待确认" : selected is null ? "—" : grant is null ? "未接入" : "已接入", 13));
                Cell(row, 4, Text(uncertain ? "待确认" : grant is null ? "—" : grant.Enabled ? "已开启" : "已关闭", 13));
                var owner = selected;
                var menu = AccessMenu(client, file, owner, grant, owner is null ? null : phoneNames[owner.DeviceGrantId], version);
                var more = Action("···", () => ShowLibraryMenu(row, menu));
                more.Opacity = 0;
                AutomationProperties.SetName(more, client.Brand + " " + client.Client + " 设置");
                row.Background = Brushes.Transparent;
                row.ContextMenu = menu;
                void Highlight()
                {
                    var active = row.IsMouseOver || row.IsKeyboardFocusWithin || menu.IsOpen;
                    more.Opacity = active ? 1 : 0;
                    if (active) row.SetResourceReference(Panel.BackgroundProperty, "LinkHover");
                    else row.Background = Brushes.Transparent;
                }
                row.MouseEnter += (_, _) => Highlight();
                row.MouseLeave += (_, _) => Highlight();
                more.IsKeyboardFocusWithinChanged += (_, _) => Highlight();
                menu.Opened += (_, _) => Highlight();
                menu.Closed += (_, _) => Highlight();
                row.ContextMenuOpening += (_, _) => menu.ClearValue(ContextMenu.PlacementProperty);
                Cell(row, 5, more);
                var line = new Border { Child = row, BorderThickness = new(0, 0, 0, 1) };
                line.SetResourceReference(Border.BorderBrushProperty, "LinkLine");
                grid.Children.Add(line);
            }
        }
    }

    private static Grid AccessGrid()
    {
        var grid = new Grid { MinHeight = 38 };
        foreach (var width in new[] { 1.35, .8, 1.15, .9, .9 })
            grid.ColumnDefinitions.Add(new() { Width = new GridLength(width, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new() { Width = new GridLength(44) });
        return grid;
    }

    private static void Cell(Grid row, int index, FrameworkElement element)
    {
        element.Margin = new(5, 3, 4, 3);
        element.VerticalAlignment = VerticalAlignment.Center;
        Grid.SetColumn(element, index);
        row.Children.Add(element);
    }

    private ContextMenu AccessMenu(AccessClient client, AccessSource? file, AccessPhone? phone, EngineGrant? grant,
        string? phoneName, int version)
    {
        var menu = new ContextMenu();
        menu.Items.Add(new MenuItem { Header = client.Brand + " · " + client.Client, IsEnabled = false });
        var open = new MenuItem { Header = "打开" + (file?.Kind ?? "配置文件") + "所在位置", IsEnabled = file is not null };
        if (file is not null)
        {
            open.Header = Labels("打开" + file.Kind + "所在位置", file.Path);
            open.ToolTip = file.Path;
            open.Click += (_, _) =>
            {
                try
                {
                    if (!Path.IsPathFullyQualified(file.Path) || !File.Exists(file.Path)) throw new IOException("文件位置已变化，请刷新。");
                    using var process = Process.Start(new ProcessStartInfo("explorer.exe", "/select,\"" + file.Path + "\"") { UseShellExecute = false });
                }
                catch (Exception error) when (error is IOException or Win32Exception) { ShowError(error.Message); }
            };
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
        var toggle = new MenuItem { Header = "允许此手机控制", IsCheckable = true, IsChecked = grant?.Enabled == true,
            IsEnabled = grant?.CanControl == true };
        toggle.Click += async (_, _) =>
        {
            if (phone is null || grant is null || savingAgentControl || version != pageVersion || phone.DeviceGrantId != accessPhoneId) return;
            savingAgentControl = true;
            try
            {
                var result = await LinkProtocol.CallAsync(new("setAgentControl", phone.DeviceGrantId, new JsonObject {
                    ["expectedGrantRevision"] = phone.GrantRevision, ["engineId"] = client.Id, ["enabled"] = !grant.Enabled }));
                if (!result.Ok) throw new IOException(result.Error);
            }
            catch (Exception error) when (IsUnavailable(error))
            { MessageBox.Show(this, "未能确认权限变更，请核对刷新后的状态。", Ui.Name); }
            finally { savingAgentControl = false; }
            if (current == "Agent 接入") await RenderAsync();
        };
        menu.Items.Add(toggle);
        return menu;
    }
}
