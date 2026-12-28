using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentLink;

internal sealed record NativeWorkspace(string Key, string Engine, string Directory, string Name, bool PhoneCandidate = true);
internal sealed record NativeSession(string Engine, string Id, string? WorkspaceKey, string Title, long Updated, string? Directory);
internal sealed record NativeMessage(string Role, string Text);
internal sealed record NativeCatalog(NativeWorkspace[] Workspaces, NativeSession[] Sessions, string[] Errors)
{
    internal IEnumerable<NativeWorkspace> WorkspacesFor(string? engine) =>
        Workspaces.Where(space => engine == null || space.Engine == engine);

    internal static readonly NativeCatalog Empty = new([], [], []);
}

internal sealed class NativeSessions
{
    private static readonly Regex ClaudeDesktopId = new(@"^local_[A-Za-z0-9-]{1,128}$", RegexOptions.CultureInvariant);
    private Task<NativeCatalog>? loading;
    private DateTimeOffset refreshedAt;
    internal NativeCatalog Current { get; private set; } = NativeCatalog.Empty;

    internal Task<NativeCatalog> RefreshAsync(bool force = false)
    {
        if (loading is { IsCompleted: false }) return loading;
        if (!force && DateTimeOffset.UtcNow - refreshedAt < TimeSpan.FromSeconds(20)) return Task.FromResult(Current);
        return loading = LoadAsync();
    }

    private async Task<NativeCatalog> LoadAsync()
    {
        try
        {
            var output = await ReadVendorAsync(TimeSpan.FromSeconds(12));
            Current = JsonSerializer.Deserialize<NativeCatalog>(output, LinkProtocol.Json)
                ?? throw new IOException("本地会话索引为空。");
        }
        catch (Exception error) when (error is IOException or Win32Exception or JsonException or OperationCanceledException)
        {
            Current = Current with { Errors = ["暂时无法读取本地 Agent 的会话索引。"] };
        }
        refreshedAt = DateTimeOffset.UtcNow;
        return Current;
    }

    private static Task<string> ReadVendorAsync(TimeSpan limit, params string[] arguments) =>
        ReadNodeAsync("NativeSessions.mjs", limit, arguments);

    internal static async Task<string> ReadNodeAsync(string script, TimeSpan limit, params string[] arguments)
    {
        var node = Path.Combine(AppContext.BaseDirectory, "runtime", "gateway-node.exe");
        var info = new ProcessStartInfo(File.Exists(node) ? node : "node.exe")
        {
            CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true,
            RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8,
        };
        info.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, script));
        foreach (var argument in arguments) info.ArgumentList.Add(argument);
        using var process = WindowsSession.StartChild(info) ?? throw new IOException("找不到本地索引运行时。");
        using var timeout = new CancellationTokenSource(limit);
        try
        {
            var output = process.StandardOutput.ReadToEndAsync(timeout.Token);
            var errors = process.StandardError.ReadToEndAsync(timeout.Token);
            await process.WaitForExitAsync(timeout.Token);
            await errors;
            if (process.ExitCode != 0) throw new IOException("本机数据读取失败。");
            return await output;
        }
        catch (OperationCanceledException)
        {
            if (!process.HasExited) process.Kill();
            throw new IOException("读取超时，请重试。");
        }
    }

    internal static bool CanReadTranscript(NativeSession session) =>
        session.Engine is "codex-desktop" or "codex" or "claude-desktop" or "claude" or "opencode" or "devin";

    internal static async Task<NativeMessage[]> ReadTranscriptAsync(NativeSession session)
    {
        var result = JsonNode.Parse(await ReadVendorAsync(TimeSpan.FromSeconds(25), "--transcript", session.Engine, session.Id));
        if (result?["messages"]?.Deserialize<NativeMessage[]>(LinkProtocol.Json) is { Length: > 0 } messages)
            return messages;
        throw new IOException(result?["error"]?.GetValue<string>() == "TRANSCRIPT_TOO_LARGE"
            ? "会话超出本地导出的大小上限。" : "找不到可读取的本地会话正文。");
    }

    internal static string Name(string engine) => EngineCatalog.Name(engine);

    internal static bool GrokInstalled => File.Exists(Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Programs", "cursor", "resources", "app", "bin", "grok-build.cmd"));

    private static bool GrokRunning()
    {
        try
        {
            var serving = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                ".grok", "agent-host-daemon", "serving");
            if (!Directory.Exists(serving)) return false;
            foreach (var file in Directory.EnumerateFiles(serving, "*.json"))
            {
                if (!int.TryParse(Path.GetFileNameWithoutExtension(file), out var pid)) continue;
                try
                {
                    using var daemon = Process.GetProcessById(pid);
                    if (daemon.ProcessName == "node" && daemon.MainModule?.FileName is { } path &&
                        path.EndsWith(@"\resources\app\resources\helpers\node.exe", StringComparison.OrdinalIgnoreCase))
                        return true;
                }
                catch (Exception e) when (e is ArgumentException or InvalidOperationException or Win32Exception) { }
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        return false;
    }

    internal static bool IsRunning(string engine, IReadOnlyList<ManagedAgent> managed) => engine switch
    {
        "claude-desktop" => HasDesktopWindow("Claude"),
        "codex-desktop" => HasDesktopWindow("ChatGPT") || HasDesktopWindow("Codex"),
        "grok" => GrokRunning() || managed.Any(agent => agent.Running && agent.Engine == engine),
        "devin" => HasDesktopWindow("Devin") || managed.Any(agent => agent.Running && agent.Engine == engine),
        "opencode" => HasDesktopWindow("OpenCode") || managed.Any(agent => agent.Running && agent.Engine == engine),
        _ => managed.Any(agent => agent.Running && agent.Engine == engine),
    };

    private static bool HasDesktopWindow(string name)
    {
        var processes = Process.GetProcessesByName(name);
        try { return processes.Any(process => !process.HasExited && process.MainWindowHandle != IntPtr.Zero); }
        finally { foreach (var process in processes) process.Dispose(); }
    }

    internal static void Open(string engine, NativeSession? session, IReadOnlyList<ManagedAgent> managed)
    {
        var id = session?.Id;
        if (engine == "claude-desktop")
        {
            if (id is not null && !ClaudeDesktopId.IsMatch(id)) throw new IOException("Claude 桌面会话 ID 无效。");
            OpenUri(id is null ? "claude://code/new" : "claude://code/continue?session=" + Uri.EscapeDataString(id));
            return;
        }
        if (engine == "codex-desktop")
        {
            if (id is not null && !Guid.TryParseExact(id, "D", out _)) throw new IOException("Codex 桌面会话 ID 无效。");
            OpenUri("codex://threads/" + (id ?? "new"));
            return;
        }
        if (engine is not ("claude" or "codex" or "opencode")) throw new IOException("此来源暂无可用的原生打开方式。");
        if (id is not null && !(engine == "opencode" ? Regex.IsMatch(id, @"^ses_[A-Za-z0-9]{1,128}$") :
            Guid.TryParseExact(id, "D", out _))) throw new IOException("会话 ID 无效。");
        var folder = session?.Directory;
        if (session is not null && (!Path.IsPathFullyQualified(folder ?? "") || !Directory.Exists(folder)))
            throw new IOException("原会话的工作目录不可用。");
        var executable = FindCli(engine, folder, managed);
        if (executable is null) throw new IOException("未找到 " + Name(engine) + " 的可执行文件。");
        var start = new ProcessStartInfo(executable)
        {
            UseShellExecute = true, WorkingDirectory = folder ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        };
        if (id is not null)
        {
            start.ArgumentList.Add(engine switch { "codex" => "resume", "opencode" => "--session", _ => "--resume" });
            start.ArgumentList.Add(id);
        }
        using var process = Process.Start(start);
    }

    private static void OpenUri(string uri)
    {
        using var process = Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true });
    }

    internal static bool CanFork(NativeSession session) => session.Engine is "codex-desktop" or "codex" or "claude";

    internal static async Task<NativeSession?> ForkAsync(NativeSession session, IReadOnlyList<ManagedAgent> managed)
    {
        if (!CanFork(session) || !Guid.TryParseExact(session.Id, "D", out _))
            throw new IOException("这个来源暂无可用的原生分叉方式。");
        var folder = session.Directory;
        if (!Path.IsPathFullyQualified(folder ?? "") || !Directory.Exists(folder))
            throw new IOException("原会话的工作目录不可用。");
        var engine = session.Engine == "codex-desktop" ? "codex" : session.Engine;
        var executable = session.Engine == "codex-desktop"
            ? FindDesktopCodex() ?? FindCli(engine, folder, managed) : FindCli(engine, folder, managed);
        if (executable is null) throw new IOException("未找到 " + Name(engine) + " 的可执行文件。");
        if (session.Engine == "codex-desktop")
        {
            if (!executable.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                throw new IOException("未找到支持分叉的 Codex 可执行文件。");
            var forked = await ForkCodexDesktopAsync(executable, session.Id, folder!);
            Open("codex-desktop", session with { Id = forked }, managed);
            return session with { Id = forked };
        }
        var start = new ProcessStartInfo(executable) { WorkingDirectory = folder!, UseShellExecute = true };
        start.ArgumentList.Add(engine == "codex" ? "fork" : "--resume");
        start.ArgumentList.Add(session.Id);
        if (engine == "claude") start.ArgumentList.Add("--fork-session");
        using var process = Process.Start(start) ?? throw new IOException("无法启动原生分叉。");
        return null;
    }

    private static string? FindDesktopCodex()
    {
        var processes = Process.GetProcessesByName("Codex");
        try
        {
            foreach (var process in processes)
            {
                try
                {
                    if (Path.GetDirectoryName(process.MainModule?.FileName) is not { } folder) continue;
                    var file = Path.Combine(folder, "resources", "codex.exe");
                    if (File.Exists(file)) return file;
                }
                catch (Exception error) when (error is Win32Exception or InvalidOperationException) { }
            }
        }
        finally { foreach (var process in processes) process.Dispose(); }
        return null;
    }

    private static async Task<string> ForkCodexDesktopAsync(string executable, string id, string folder)
    {
        var start = new ProcessStartInfo(executable)
        {
            WorkingDirectory = folder, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8,
        };
        start.ArgumentList.Add("app-server");
        using var process = Process.Start(start) ?? throw new IOException("无法启动 Codex 的原生会话服务。");
        var diagnostics = process.StandardError.BaseStream.CopyToAsync(Stream.Null);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(18));
        try
        {
            await SendAsync(new { id = 1, method = "initialize", @params = new { clientInfo = new { name = "codex_desktop", title = "xagt link", version = "1.0" } } });
            await ReceiveAsync(1);
            await SendAsync(new { method = "initialized" });
            await SendAsync(new { id = 2, method = "thread/fork", @params = new { threadId = id, cwd = folder } });
            var result = await ReceiveAsync(2);
            if (result?["thread"]?["id"]?.GetValue<string>() is { } forked && Guid.TryParseExact(forked, "D", out _)
                && !string.Equals(forked, id, StringComparison.OrdinalIgnoreCase)) return forked;
            throw new IOException("Codex 未返回有效的分叉会话。");
        }
        catch (OperationCanceledException) { throw new IOException("等待 Codex 分叉超时。"); }
        finally
        {
            process.StandardInput.Close();
            using var exit = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            try { await process.WaitForExitAsync(exit.Token); }
            catch (OperationCanceledException) { if (!process.HasExited) process.Kill(); }
            await diagnostics;
        }

        async Task SendAsync<T>(T request)
        {
            await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(request, LinkProtocol.Json).AsMemory(), deadline.Token);
            await process.StandardInput.FlushAsync(deadline.Token);
        }

        async Task<JsonNode?> ReceiveAsync(int request)
        {
            while (await process.StandardOutput.ReadLineAsync(deadline.Token) is { } line)
            {
                var response = JsonNode.Parse(line);
                if (response?["id"] is not JsonValue value || !value.TryGetValue<int>(out var responseId) || responseId != request) continue;
                if (response?["error"] is not null)
                    throw new IOException("Codex 拒绝了原生分叉请求，请确认原会话仍可打开。");
                return response?["result"];
            }
            throw new IOException("Codex 会话服务已关闭。");
        }
    }

    internal static string? FindCli(string engine, string? folder, IReadOnlyList<ManagedAgent> managed)
    {
        var installed = managed.Where(a => a.Engine == engine && a.Executable is not null)
            .OrderByDescending(a => string.Equals(a.Project, folder, StringComparison.OrdinalIgnoreCase))
            .ThenByDescending(a => a.Enabled).Select(a => a.Executable).FirstOrDefault(path => File.Exists(path));
        if (installed is not null) return installed;
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var npm = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "npm");
        if (engine == "opencode")
        {
            var programs = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs");
            if (Directory.Exists(programs))
            {
                var cli = Directory.EnumerateDirectories(programs, "@opencode*").OrderDescending()
                    .Select(directory => Path.Combine(directory, "resources", "opencode-cli.exe")).FirstOrDefault(File.Exists);
                if (cli is not null) return cli;
            }
        }
        return (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
            .Concat([npm, Path.Combine(home, ".local", "bin")])
            .Select(directory => directory.Trim('"'))
            .Where(Path.IsPathFullyQualified)
            .SelectMany(directory => new[] { Path.Combine(directory, engine + ".exe"), Path.Combine(directory, engine + ".cmd") })
            .FirstOrDefault(File.Exists);
    }
}
