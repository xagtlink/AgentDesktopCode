using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AgentLink;

internal sealed record NativeWorkspace(string Key, string Engine, string Directory, string Name);
internal sealed record NativeSession(string Engine, string Id, string? WorkspaceKey, string Title, long Updated, string? Directory);
internal sealed record NativeCatalog(NativeWorkspace[] Workspaces, NativeSession[] Sessions, string[] Errors)
{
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
            var node = Path.Combine(AppContext.BaseDirectory, "runtime", "gateway-node.exe");
            var info = new ProcessStartInfo(File.Exists(node) ? node : "node.exe")
            {
                CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true,
                RedirectStandardError = true, StandardOutputEncoding = System.Text.Encoding.UTF8,
            };
            info.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "NativeSessions.mjs"));
            using var process = Process.Start(info) ?? throw new IOException("找不到本地索引运行时。");
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12));
            try
            {
                var output = process.StandardOutput.ReadToEndAsync(timeout.Token);
                var errors = process.StandardError.ReadToEndAsync(timeout.Token);
                await process.WaitForExitAsync(timeout.Token);
                await errors;
                if (process.ExitCode != 0) throw new IOException("本地索引读取失败。");
                Current = JsonSerializer.Deserialize<NativeCatalog>(await output, LinkProtocol.Json)
                    ?? throw new IOException("本地会话索引为空。");
            }
            catch (OperationCanceledException)
            {
                if (!process.HasExited) process.Kill();
                throw;
            }
        }
        catch (Exception error) when (error is IOException or Win32Exception or JsonException or OperationCanceledException)
        {
            Current = Current with { Errors = ["暂时无法读取本地 Agent 的会话索引。"] };
        }
        refreshedAt = DateTimeOffset.UtcNow;
        return Current;
    }

    internal static string Name(string engine) => engine switch
    {
        "claude-desktop" => "Claude 桌面版", "claude" => "Claude Code CLI",
        "codex-desktop" => "Codex 桌面版", "codex" => "Codex CLI",
        _ => TrayMenuModel.ManagedEngineName(engine),
    };

    internal static bool IsRunning(string engine, IReadOnlyList<ManagedAgent> managed) => engine switch
    {
        "claude-desktop" => HasDesktopWindow("Claude"),
        "codex-desktop" => HasDesktopWindow("ChatGPT") || HasDesktopWindow("Codex"),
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
