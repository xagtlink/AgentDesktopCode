using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;

namespace AgentLink;

internal sealed class McpPage : ScrollViewer
{
    private readonly IReadOnlyList<ManagedAgent> managed;
    private readonly ComboBox target = new() { ItemsSource = new[] { "Codex（桌面版与 CLI）", "Claude Code CLI", "Claude 桌面版" }, SelectedIndex = 0 };
    private readonly ComboBox transport = new() { ItemsSource = new[] { "Streamable HTTP", "stdio" }, SelectedIndex = 0 };
    private readonly TextBox name = new() { MaxLength = 80 };
    private readonly TextBox endpoint = new() { MaxLength = 2048 };
    private readonly TextBox arguments = new() { MaxLength = 4096, AcceptsReturn = true };
    private readonly ListBox servers = new() { MaxHeight = 180 };
    private readonly TextBlock notice = MainWindow.Text("", 13, "LinkSecondary");
    private readonly StackPanel page = new() { Margin = new Thickness(24, 18, 24, 18) };
    private static readonly Regex ServerName = new(@"^[A-Za-z0-9_][A-Za-z0-9_-]{0,79}$", RegexOptions.CultureInvariant);

    internal McpPage(IReadOnlyList<ManagedAgent> managed, string? engine = null, string? desktopConfig = null)
    {
        this.managed = managed;
        DesktopConfig = desktopConfig ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "Claude", "claude_desktop_config.json");
        target.SelectedIndex = engine switch { "claude" => 1, "claude-desktop" => 2, _ => 0 };
        if (target.SelectedIndex == 2) { transport.SelectedIndex = 1; transport.IsEnabled = false; }
        VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
        Content = page;
        page.Children.Add(MainWindow.Text("MCP 连接", 24));
        Field("Agent 配置", target);
        page.Children.Add(servers);
        servers.SelectionChanged += (_, _) =>
        {
            if (servers.SelectedItem is string value) name.Text = value;
        };
        Field("服务名称", name);
        Field("传输方式", transport);
        var endpointLabel = Field("服务地址", endpoint);
        var argumentsLabel = Field("参数（每行一个）", arguments);
        transport.SelectionChanged += (_, _) =>
        {
            endpointLabel.Text = transport.SelectedIndex == 0 ? "服务地址" : "可执行文件或命令";
            argumentsLabel.Visibility = arguments.Visibility = transport.SelectedIndex == 0 ? Visibility.Collapsed : Visibility.Visible;
        };
        argumentsLabel.Visibility = arguments.Visibility = transport.SelectedIndex == 0 ? Visibility.Collapsed : Visibility.Visible;
        endpointLabel.Text = transport.SelectedIndex == 0 ? "服务地址" : "可执行文件或命令";
        var buttons = new WrapPanel { Margin = new(0, 12, 0, 0) };
        AddButton(buttons, "刷新服务", ListAsync);
        AddButton(buttons, "保存到 Agent", AddAsync);
        AddButton(buttons, "测试连接与工具", ProbeAsync);
        AddButton(buttons, "移除选中服务", RemoveAsync);
        page.Children.Add(buttons);
        notice.TextWrapping = TextWrapping.Wrap;
        notice.Margin = new(0, 10, 0, 0);
        page.Children.Add(notice);
        page.Children.Add(new ChatGptPanel());
        target.SelectionChanged += async (_, _) =>
        {
            transport.SelectedIndex = target.SelectedIndex == 2 ? 1 : 0;
            transport.IsEnabled = target.SelectedIndex != 2;
            await RunAsync(ListAsync);
        };
        Loaded += async (_, _) => await RunAsync(ListAsync);
    }

    private TextBlock Field(string label, Control control)
    {
        var title = MainWindow.Text(label, 13);
        title.Margin = new Thickness(0, 11, 0, 4);
        page.Children.Add(title);
        control.MinHeight = 30;
        System.Windows.Automation.AutomationProperties.SetLabeledBy(control, title);
        page.Children.Add(control);
        return title;
    }

    private void AddButton(Panel buttons, string label, Func<Task> action)
    {
        var button = MainWindow.Action(label, async () => await RunAsync(action));
        button.Margin = new(0, 0, 6, 4);
        buttons.Children.Add(button);
    }

    private async Task RunAsync(Func<Task> action)
    {
        IsEnabled = false;
        notice.Text = "正在处理…";
        try { await action(); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or Win32Exception or OperationCanceledException)
        {
            notice.Text = error is IOException ? error.Message : "MCP 操作暂未完成，请检查 Agent 或服务配置。";
        }
        finally { IsEnabled = true; }
    }

    private async Task ListAsync()
    {
        IEnumerable<string> names;
        if (target.SelectedIndex == 2)
        {
            var desktop = ReadDesktop();
            names = Object(desktop["mcpServers"]).Select(pair => pair.Key);
        }
        else if (target.SelectedIndex == 0)
        {
            var json = JsonNode.Parse(await CliAsync(["list", "--json"]));
            names = (json as JsonArray)?.OfType<JsonObject>().Select(item => MainWindow.ToText(item["name"]) ?? "") ?? [];
        }
        else
        {
            // Claude's CLI owns native scope merging and reachability checks.
            var rows = (await CliAsync(["list"])).Split('\n');
            names = rows.Where(line => line.Contains(':')).Select(line => line.Split(':', 2)[0].Trim());
        }
        servers.ItemsSource = names.Where(value => ServerName.IsMatch(value)).Distinct().Order(StringComparer.OrdinalIgnoreCase).ToArray();
        notice.Text = servers.Items.Count == 0 ? "当前配置没有 MCP 服务。" : $"已读取 {servers.Items.Count} 个服务。";
    }

    private (string Type, string Endpoint, string[] Args) Form()
    {
        var value = endpoint.Text.Trim();
        if (transport.SelectedIndex == 0)
        {
            if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) || uri.Scheme is not ("https" or "http") ||
                !string.IsNullOrEmpty(uri.UserInfo))
                throw new IOException("请输入 HTTP 或 HTTPS MCP 服务地址。");
            return ("http", value, []);
        }
        if (string.IsNullOrWhiteSpace(value) || value.StartsWith('-') || value.Any(char.IsControl))
            throw new IOException("请填写 stdio 服务的可执行文件或命令。");
        return ("stdio", value, arguments.Text.Replace("\r", "").Split('\n', StringSplitOptions.RemoveEmptyEntries));
    }

    private async Task AddAsync()
    {
        var id = name.Text.Trim();
        if (!ServerName.IsMatch(id)) throw new IOException("服务名称只能包含字母、数字、下划线和连字符。");
        var (type, value, args) = Form();
        if (target.SelectedIndex == 2)
        {
            WriteDesktop(id, new JsonObject { ["command"] = value, ["args"] = JsonSerializer.SerializeToNode(args) });
        }
        else
        {
            string[] command = target.SelectedIndex == 0
                ? type == "http" ? ["add", id, "--url", value] : ["add", id, "--", value, .. args]
                : type == "http" ? ["add", "--scope", "user", "--transport", "http", id, value]
                    : ["add", "--scope", "user", "--transport", "stdio", id, "--", value, .. args];
            await CliAsync(command);
        }
        await ListAsync();
        notice.Text = "已写入 Agent 的 MCP 配置，重新打开 Agent 后载入。";
    }

    private async Task RemoveAsync()
    {
        if (servers.SelectedItem is not string id) throw new IOException("请选择要移除的 MCP 服务。");
        if (MessageBox.Show(Window.GetWindow(this), $"移除 MCP 服务 {id}？", "MCP 连接",
            MessageBoxButton.OKCancel, MessageBoxImage.Question) != MessageBoxResult.OK) { notice.Text = ""; return; }
        if (target.SelectedIndex == 2) WriteDesktop(id, null);
        else await CliAsync(target.SelectedIndex == 0 ? ["remove", id] : ["remove", "--scope", "user", id]);
        await ListAsync();
        notice.Text = "已移除服务。";
    }

    private async Task ProbeAsync()
    {
        var (type, value, args) = Form();
        var script = Path.Combine(AppContext.BaseDirectory, "components", "gateway", "mcp-probe.mjs");
        if (!File.Exists(script)) throw new IOException("安装包缺少 MCP 测试组件。");
        var output = await CaptureAsync(Node(), [script, type, value, .. args], "MCP 握手或工具列表读取失败。");
        var tools = JsonSerializer.Deserialize<string[]>(output) ?? [];
        notice.Text = tools.Length == 0 ? "连接成功，服务未公开工具。" : "连接成功 · " + string.Join("、", tools);
    }

    private string DesktopConfig { get; }
    private static JsonObject Object(JsonNode? value) => value as JsonObject ?? new JsonObject();
    private JsonObject ReadDesktop()
    {
        return File.Exists(DesktopConfig)
            ? JsonNode.Parse(File.ReadAllText(DesktopConfig)) as JsonObject ?? throw new IOException("Claude 桌面版配置格式无效。")
            : new JsonObject();
    }

    private void WriteDesktop(string id, JsonObject? server)
    {
        var config = ReadDesktop();
        if (config["mcpServers"] is not JsonObject map)
        {
            if (config.ContainsKey("mcpServers")) throw new IOException("Claude 桌面版 MCP 配置格式无效。");
            config["mcpServers"] = map = new JsonObject();
        }
        if (server is null) map.Remove(id);
        else
        {
            if (map.ContainsKey(id)) throw new IOException("已存在同名服务。请先移除原服务。");
            map[id] = server;
        }
        var folder = Path.GetDirectoryName(DesktopConfig)!;
        Directory.CreateDirectory(folder);
        var temporary = Path.Combine(folder, "agent-link-" + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            File.WriteAllText(temporary, config.ToJsonString(new() { WriteIndented = true }));
            File.Move(temporary, DesktopConfig, overwrite: true);
        }
        finally { if (File.Exists(temporary)) File.Delete(temporary); }
    }

    private Task<string> CliAsync(string[] command)
    {
        var engine = target.SelectedIndex == 0 ? "codex" : "claude";
        var executable = NativeSessions.FindCli(engine, null, managed) ?? throw new IOException("未找到 " + NativeSessions.Name(engine));
        if (Path.GetExtension(executable).Equals(".cmd", StringComparison.OrdinalIgnoreCase))
        {
            var shim = Regex.Match(File.ReadAllText(executable), "\"%~?dp0%?\\\\([^\"\\r\\n]+?\\.js)\"", RegexOptions.IgnoreCase);
            if (!shim.Success) throw new IOException("此 CLI 启动器无法用于自动配置。");
            var script = Path.Combine(Path.GetDirectoryName(executable)!, shim.Groups[1].Value);
            return CaptureAsync(Node(), [script, "mcp", .. command], "Agent 未完成 MCP 操作，请检查服务名称和配置作用域。");
        }
        return CaptureAsync(executable, ["mcp", .. command], "Agent 未完成 MCP 操作，请检查服务名称和配置作用域。");
    }

    private static string Node()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "runtime", "gateway-node.exe");
        return File.Exists(path) ? path : "node.exe";
    }

    private static async Task<string> CaptureAsync(string executable, string[] args, string failure)
    {
        var start = new ProcessStartInfo(executable)
        {
            WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = System.Text.Encoding.UTF8,
        };
        foreach (var argument in args) start.ArgumentList.Add(argument);
        using var process = WindowsSession.StartChild(start) ?? throw new IOException(failure);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(18));
        try
        {
            var reading = process.StandardOutput.ReadToEndAsync(timeout.Token);
            var errors = process.StandardError.ReadToEndAsync(timeout.Token);
            await process.WaitForExitAsync(timeout.Token);
            await errors;
            if (process.ExitCode != 0) throw new IOException(failure);
            return await reading;
        }
        catch (OperationCanceledException)
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            throw new IOException("操作超时，请检查 MCP 服务。");
        }
    }
}
