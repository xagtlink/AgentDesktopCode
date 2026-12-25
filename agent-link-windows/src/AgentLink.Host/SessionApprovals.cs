using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentLink;

/// <summary>
/// Per-engine session approval settings for standalone CLI sessions (parity
/// with the Mac Link approvals view): installs/removes the user-level hook
/// registrations through the bundled installer, persists the four session
/// modes plus the unmanaged skip marker, keeps the shared hooks pointer on the
/// live gateway port and probes Codex hook trust.
/// </summary>
internal sealed class SessionApprovals
{
    internal sealed record ModeOption(string Id, string Label, string Detail);
    internal static readonly ModeOption[] Modes =
    [
        new("unmanaged", "不接管", "CLI 会话当没装过 · 秒退零开销"),
        new("phone", "手机审批", "危险操作问手机 · 越界批准后放行"),
        new("workspace", "仅限工作区", "工作区内自动 · 越界直接拒绝"),
        new("open", "完全放行", "不问 · 全权限静默执行"),
    ];
    internal static readonly string[] Order = ["claude", "codex", "claude-desktop", "codex-desktop", "gemini"];
    private static readonly Dictionary<string, string> ConfigFiles = new(StringComparer.Ordinal)
    {
        ["claude"] = Path.Combine(".claude", "settings.json"),
        ["codex"] = Path.Combine(".codex", "hooks.json"),
        ["gemini"] = Path.Combine(".gemini", "settings.json"),
    };
    private static readonly Dictionary<string, string[]> Events = new(StringComparer.Ordinal)
    {
        ["claude"] = ["PreToolUse"],
        ["codex"] = ["PreToolUse", "PermissionRequest"],
        ["gemini"] = ["BeforeTool"],
    };
    private static readonly Regex LinkHook = new(
        @"(?:^|[\\/]+)(?:\.agent-gateway|device-gateway|Contents[\\/]+Resources|Steercrew[\\/]+Agent Link Beta)[\\/]+hooks[\\/]+agent_pre_tool\.(?:py|mjs)\b",
        RegexOptions.IgnoreCase);
    private static readonly Regex BetaHook = new(
        @"[\\/]+xagt link Beta\.app[\\/]+Contents[\\/]+Resources[\\/]+|[\\/]+Steercrew[\\/]+Agent Link Beta[\\/]+hooks[\\/]+",
        RegexOptions.IgnoreCase);

    internal static string Name(string engine) => engine switch
    {
        "claude" => "Claude Code CLI",
        "claude-desktop" => "Claude 桌面版",
        "codex" => "Codex CLI",
        "codex-desktop" => "Codex 桌面版",
        "gemini" => "Gemini CLI",
        _ => engine,
    };

    private readonly string home;
    private readonly string root;
    private readonly string gatewayData;
    private readonly string node;
    private readonly string hooksDir;
    private readonly Func<string, bool>? available;
    private readonly Func<string, string?> locate;
    private readonly SemaphoreSlim gate = new(1, 1);

    internal SessionApprovals(string? home = null, string? root = null, string? gatewayData = null,
        string? node = null, string? hooksDir = null, string? installRoot = null,
        Func<string, bool>? available = null, Func<string, string?>? locate = null)
    {
        this.home = Path.GetFullPath(home ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
        var install = Path.GetFullPath(installRoot ?? AppContext.BaseDirectory);
        this.root = Path.GetFullPath(root ?? Path.Combine(this.home, ".agent-gateway"));
        this.gatewayData = Path.GetFullPath(gatewayData ?? Path.Combine(LinkProtocol.Root, "gateway"));
        this.node = Path.GetFullPath(node ?? Path.Combine(install, "runtime", "gateway-node.exe"));
        this.hooksDir = Path.GetFullPath(hooksDir ?? Path.Combine(install, "components", "gateway", "hooks"));
        this.available = available;
        this.locate = locate ?? ManagedAgents.FindExecutable;
    }

    internal string TokenFile => Path.Combine(gatewayData, "hooks.token");
    internal string InstallScript => Path.Combine(hooksDir, "install.mjs");
    internal string CodexStatusScript => Path.Combine(hooksDir, "codex-status.mjs");
    private string ModesFile => Path.Combine(root, "agent-modes.json");
    private string IntentFile => Path.Combine(root, "agent-hooks.json");
    private string StateFile => Path.Combine(root, "link.state");
    private string PointerFile => Path.Combine(root, "hooks.json");
    private string SettingsPath(string agent) => Path.Combine(home, ConfigFiles[agent]);
    private string SkipFile(string agent) => Path.Combine(root, "cli-hook-skip-" + agent);
    private string StagedHook => Path.Combine(root, "hooks", "agent_pre_tool.mjs");

    internal bool Enabled => ReadObject(StateFile)?["enabled"] is JsonValue value &&
        value.TryGetValue<bool>(out var enabled) ? enabled : true;

    internal void SetEnabled(bool enabled)
    {
        gate.Wait();
        try { Save(StateFile, new JsonObject { ["enabled"] = enabled }); }
        finally { gate.Release(); }
    }

    internal string AgentMode(string agent)
    {
        var modes = ReadObject(ModesFile);
        var mode = modes?[agent] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
        return mode is not null && Modes.Any(m => m.Id == mode) ? mode : "unmanaged";
    }

    private void SaveMode(string agent, string mode)
    {
        var modes = ReadObject(ModesFile) ?? new JsonObject();
        modes[agent] = mode;
        Save(ModesFile, modes);
        var skip = SkipFile(agent);
        if (mode == "unmanaged")
        {
            Directory.CreateDirectory(root);
            LinkIdentity.SaveAtomic(skip, Encoding.UTF8.GetBytes("unmanaged"));
        }
        else if (File.Exists(skip)) File.Delete(skip);
    }

    internal string? HookChannel(string agent)
    {
        var record = ReadObject(IntentFile)?[agent] as JsonObject;
        if (record?["enabled"] is not JsonValue enabled || !enabled.TryGetValue<bool>(out var on) || !on) return null;
        var channel = record["channel"] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
        return channel is "protocol" or "off" ? channel : "hook";
    }

    internal string ManagedChannel(string agent) =>
        HookChannel(agent) ?? (agent == "claude" ? "protocol" : "none");

    private sealed record HookState(bool Configured, bool Stale, string? Owner);

    private HookState StateOf(string agent)
    {
        if (!ConfigFiles.ContainsKey(agent)) return new(false, false, null);
        var data = ReadObject(SettingsPath(agent));
        if (data?["hooks"] is not JsonObject hooks) return new(false, false, null);
        string? owner = null;
        var configured = false;
        var stale = false;
        var found = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (name, value) in hooks)
        {
            if (value is not JsonArray groups) continue;
            foreach (var group in groups.OfType<JsonObject>())
            {
                if (group["hooks"] is not JsonArray items) continue;
                foreach (var item in items.OfType<JsonObject>())
                {
                    var command = item["command"] is JsonValue commandValue &&
                        commandValue.TryGetValue<string>(out var text) ? text : null;
                    if (command is null || !LinkHook.IsMatch(command)) continue;
                    if (BetaHook.IsMatch(command)) { owner = "beta"; continue; }
                    configured = true;
                    found.Add(name);
                    if (HookCommandBroken(command, agent)) stale = true;
                }
            }
        }
        if (owner is not null) return new(false, false, owner);
        if (Events.TryGetValue(agent, out var expected) && expected.Length > 1 && configured &&
            !expected.All(found.Contains)) stale = true;
        return new(configured, stale, null);
    }

    private bool HookCommandBroken(string command, string agent)
    {
        var staged = StagedHook;
        if (!File.Exists(staged) || !File.Exists(node)) return true;
        var expected = Quote(node) + " " + Quote(staged) + " " + Quote(agent);
        return !string.Equals(command, expected, StringComparison.OrdinalIgnoreCase);
    }

    private static string Quote(string value) => "\"" + value.Replace("\"", "\"\"") + "\"";

    private sealed record PointerState(int Port, string? TokenFile);

    private PointerState? ReadPointer()
    {
        var data = ReadObject(PointerFile);
        if (data is null) return null;
        var port = data["port"] is JsonValue portValue && portValue.TryGetValue<int>(out var number) ? number : 0;
        var token = data["tokenFile"] is JsonValue tokenValue && tokenValue.TryGetValue<string>(out var text) ? text : null;
        return new(port, token);
    }

    private bool PointerOk(int hooksPort)
    {
        var pointer = ReadPointer();
        return hooksPort is >= 1 and <= 65535 && pointer is not null && pointer.Port == hooksPort &&
            pointer.TokenFile is { Length: > 0 } file && File.Exists(file) &&
            string.Equals(Path.GetFullPath(file), Path.GetFullPath(TokenFile), StringComparison.OrdinalIgnoreCase);
    }

    private void RepairPointer(int hooksPort)
    {
        if (hooksPort is < 1 or > 65535) return;
        Save(PointerFile, new JsonObject { ["port"] = hooksPort, ["tokenFile"] = TokenFile });
    }

    private void SyncStaged()
    {
        var source = Path.Combine(hooksDir, "agent_pre_tool.mjs");
        if (!File.Exists(source)) return;
        var target = StagedHook;
        try
        {
            var bytes = File.ReadAllBytes(source);
            if (File.Exists(target) && File.ReadAllBytes(target).AsSpan().SequenceEqual(bytes)) return;
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            LinkIdentity.SaveAtomic(target, bytes);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    private void ReconcileSkipMarkers()
    {
        foreach (var agent in ConfigFiles.Keys)
        {
            try
            {
                var skip = SkipFile(agent);
                if (AgentMode(agent) == "unmanaged")
                {
                    if (File.Exists(skip)) continue;
                    Directory.CreateDirectory(root);
                    LinkIdentity.SaveAtomic(skip, Encoding.UTF8.GetBytes("unmanaged"));
                }
                else if (File.Exists(skip)) File.Delete(skip);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        }
    }

    internal void Maintain(int hooksPort)
    {
        gate.Wait();
        try { MaintainCore(hooksPort); }
        finally { gate.Release(); }
    }

    private void MaintainCore(int hooksPort)
    {
        ReconcileSkipMarkers();
        var hooked = ConfigFiles.Keys.Any(agent => StateOf(agent) is { Configured: true, Stale: false });
        if (!hooked) return;
        SyncStaged();
        if (hooksPort is >= 1 and <= 65535 && !PointerOk(hooksPort)) RepairPointer(hooksPort);
    }

    internal async Task SetModeAsync(string agent, string mode, int hooksPort, CancellationToken cancellation)
    {
        await gate.WaitAsync(cancellation);
        try
        {
            if (Modes.All(m => m.Id != mode)) throw new IOException("未知的会话权限");
            if (!ConfigFiles.ContainsKey(agent)) throw new IOException("该 Agent 的接管方言还没接入");
            if (StateOf(agent).Owner is not null) throw new IOException("全局审批钩子由另一版本管理。");
            var previous = AgentMode(agent);
            if (previous == mode && (mode == "unmanaged" || HookChannel(agent) == "hook")) return;
            SaveMode(agent, mode);
            try
            {
                await SetHookCoreAsync(agent, on: mode != "unmanaged", channel: "hook", hooksPort, cancellation);
            }
            catch (IOException)
            {
                try { SaveMode(agent, previous); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
                throw;
            }
        }
        finally { gate.Release(); }
    }

    internal async Task SetChannelAsync(string agent, string channel, int hooksPort, CancellationToken cancellation)
    {
        await gate.WaitAsync(cancellation);
        try
        {
            if (agent != "claude" || HookChannel(agent) == "hook" || channel is not ("protocol" or "off"))
                throw new IOException("该操作不适用于此 Agent。");
            await SetHookCoreAsync(agent, on: true, channel, hooksPort, cancellation);
        }
        finally { gate.Release(); }
    }

    private async Task SetHookCoreAsync(string agent, bool on, string channel, int hooksPort, CancellationToken cancellation)
    {
        if (!ConfigFiles.ContainsKey(agent)) throw new IOException("该 Agent 的接管方言还没接入");
        if (StateOf(agent).Owner is not null) throw new IOException("全局审批钩子由另一版本管理。");
        if (!File.Exists(node) || !File.Exists(InstallScript)) throw new IOException("未找到 Node 审批安装器");
        if (on && channel == "hook" && (hooksPort is < 1 or > 65535 || !File.Exists(TokenFile)))
            throw new IOException("未找到 hook 安装器或 hooks 令牌");
        var launch = ChildInfo();
        launch.ArgumentList.Add(InstallScript);
        launch.ArgumentList.Add("--port");
        launch.ArgumentList.Add((hooksPort is >= 1 and <= 65535 ? hooksPort : 0).ToString());
        launch.ArgumentList.Add("--token-file");
        launch.ArgumentList.Add(TokenFile);
        launch.ArgumentList.Add("--agents");
        launch.ArgumentList.Add(agent);
        if (!on) launch.ArgumentList.Add("--uninstall");
        else if (channel is "protocol" or "off")
        {
            launch.ArgumentList.Add("--channel");
            launch.ArgumentList.Add(channel);
        }
        int code;
        string error;
        try { (code, _, error) = await RunAsync(launch, TimeSpan.FromSeconds(20), cancellation); }
        catch (TimeoutException) { throw new IOException(on ? "接管失败" : "解除失败"); }
        if (code != 0) throw new IOException(on ? "接管失败" : "解除失败");
    }

    /// <summary>
    /// Reinstalls an enabled hook intent that an agent update wiped from the
    /// user's config. Runs from the gateway refresh loop; heals only explicit
    /// hook intent (never adopts a merely-installed CLI).
    /// </summary>
    internal async Task HealAsync(int hooksPort, CancellationToken cancellation)
    {
        if (hooksPort is < 1 or > 65535 || !File.Exists(TokenFile)) return;
        List<string> repairs = [];
        await gate.WaitAsync(cancellation);
        try
        {
            MaintainCore(hooksPort);
            var intents = ReadObject(IntentFile);
            foreach (var agent in ConfigFiles.Keys)
            {
                var record = intents?[agent] as JsonObject;
                if (record?["enabled"] is not JsonValue enabled || !enabled.TryGetValue<bool>(out var on) || !on) continue;
                var channel = record["channel"] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
                if (channel is "protocol" or "off") continue;
                var state = StateOf(agent);
                if (state.Owner is not null) continue;
                if (!state.Configured || state.Stale) repairs.Add(agent);
            }
        }
        finally { gate.Release(); }
        foreach (var agent in repairs)
        {
            await gate.WaitAsync(cancellation);
            try { await SetHookCoreAsync(agent, on: true, channel: "hook", hooksPort, cancellation); }
            catch (Exception error) when (error is IOException or TimeoutException or UnauthorizedAccessException) { }
            finally { gate.Release(); }
        }
    }

    internal async Task<string> CodexHookStatusAsync(string engine, CancellationToken cancellation)
    {
        if (engine is not ("codex" or "codex-desktop")) return "unknown";
        var binary = locate("codex");
        if (binary is null || !Path.IsPathFullyQualified(binary) || !File.Exists(binary)) return "unknown";
        if (!File.Exists(node) || !File.Exists(CodexStatusScript)) return "unknown";
        var launch = ChildInfo();
        launch.ArgumentList.Add(CodexStatusScript);
        launch.ArgumentList.Add(binary);
        try
        {
            var (code, output, _) = await RunAsync(launch, TimeSpan.FromSeconds(9), cancellation);
            return code == 0 && output is "trusted" or "review" or "disabled" or "unknown" ? output : "unknown";
        }
        catch (Exception error) when (error is IOException or TimeoutException) { return "unknown"; }
    }

    internal JsonObject View(int hooksPort)
    {
        gate.Wait();
        try
        {
            MaintainCore(hooksPort);
            var agents = new JsonArray();
            foreach (var id in Order)
            {
                var hookable = ConfigFiles.ContainsKey(id);
                var source = id switch { "claude-desktop" => "claude", "codex-desktop" => "codex", _ => id };
                var state = StateOf(source);
                var binary = BinaryFor(id);
                var owner = state.Owner;
                agents.Add(new JsonObject
                {
                    ["id"] = id,
                    ["name"] = Name(id),
                    ["installed"] = binary is not null || state.Configured || owner is not null ||
                        (hookable ? ConfigDirectoryExists(id) : available?.Invoke(id) == true),
                    ["hookable"] = hookable,
                    ["hooked"] = state.Configured && !state.Stale,
                    ["hookStale"] = state.Stale,
                    ["hookOwner"] = owner,
                    ["hookOwnerLabel"] = owner is null ? null : "Beta 管理",
                    ["canManageHooks"] = hookable && owner is null,
                    ["mode"] = AgentMode(id),
                    ["hookChannel"] = HookChannel(id),
                    ["managedChannel"] = ManagedChannel(id),
                    ["protocolCapable"] = id == "claude",
                    ["binaryPath"] = binary,
                    ["configPath"] = hookable ? "~/" + ConfigFiles[id].Replace('\\', '/') : null,
                    ["events"] = hookable ? EventRows(id) : new JsonArray(),
                });
            }
            return new JsonObject
            {
                ["enabled"] = Enabled,
                ["hooksPort"] = hooksPort is >= 1 and <= 65535 ? hooksPort : null,
                ["hooksAvailable"] = hooksPort is >= 1 and <= 65535 && File.Exists(TokenFile),
                ["tokenName"] = Path.GetFileName(TokenFile),
                ["pointer"] = PointerView(hooksPort),
                ["modes"] = new JsonArray(Modes.Select(m => (JsonNode)new JsonObject
                {
                    ["id"] = m.Id, ["label"] = m.Label, ["detail"] = m.Detail,
                }).ToArray()),
                ["agents"] = agents,
            };
        }
        finally { gate.Release(); }
    }

    private JsonArray EventRows(string agent)
    {
        var rows = new JsonArray();
        var data = ReadObject(SettingsPath(agent));
        foreach (var eventName in Events[agent])
        {
            var present = false;
            var stale = false;
            var detail = "matcher * · 超时 360s";
            if (data?["hooks"]?[eventName] is JsonArray groups)
                foreach (var group in groups.OfType<JsonObject>())
                {
                    if (group["hooks"] is not JsonArray items) continue;
                    foreach (var item in items.OfType<JsonObject>())
                    {
                        var command = item["command"] is JsonValue commandValue &&
                            commandValue.TryGetValue<string>(out var text) ? text : null;
                        if (command is null || !LinkHook.IsMatch(command)) continue;
                        present = true;
                        if (HookCommandBroken(command, agent)) stale = true;
                        var matcher = group["matcher"] is JsonValue matcherValue &&
                            matcherValue.TryGetValue<string>(out var name) ? name : "*";
                        var timeout = item["timeout"] is JsonValue timeoutValue &&
                            timeoutValue.TryGetValue<int>(out var seconds) ? seconds : 360;
                        detail = $"matcher \"{matcher}\" · 超时 {(agent == "gemini" ? timeout / 1000 : timeout)}s";
                    }
                }
            rows.Add(new JsonObject
            {
                ["event"] = eventName,
                ["detail"] = detail,
                ["state"] = present ? (stale ? "stale" : "active") : "missing",
            });
        }
        return rows;
    }

    private JsonObject PointerView(int hooksPort)
    {
        var pointer = ReadPointer();
        return new JsonObject
        {
            ["port"] = pointer?.Port ?? 0,
            ["tokenName"] = pointer?.TokenFile is { Length: > 0 } token ? Path.GetFileName(token) : null,
            ["state"] = pointer is null ? "missing" : PointerOk(hooksPort) ? "active" : "stale",
        };
    }

    private bool ConfigDirectoryExists(string agent) => agent switch
    {
        "claude" => Directory.Exists(Path.Combine(home, ".claude")) || File.Exists(Path.Combine(home, ".claude.json")),
        "codex" => Directory.Exists(Path.Combine(home, ".codex")),
        "gemini" => Directory.Exists(Path.Combine(home, ".gemini")),
        _ => false,
    };

    private string? BinaryFor(string agent) => agent switch
    {
        "claude" => locate("claude"),
        "codex" => locate("codex"),
        "gemini" => locate("gemini"),
        _ => null,
    };

    private ProcessStartInfo ChildInfo()
    {
        var launch = LinkHost.ProcessInfo(node, root);
        launch.Environment["USERPROFILE"] = home;
        launch.Environment["PATH"] = Environment.GetEnvironmentVariable("PATH") ?? "";
        launch.Environment["PATHEXT"] = Environment.GetEnvironmentVariable("PATHEXT") ?? "";
        launch.Environment["ComSpec"] = Environment.GetEnvironmentVariable("ComSpec") ?? "";
        return launch;
    }

    private static async Task<(int Code, string Output, string Error)> RunAsync(ProcessStartInfo launch, TimeSpan timeout,
        CancellationToken cancellation)
    {
        using var child = new Process { StartInfo = launch };
        try { if (!child.Start()) throw new IOException("无法启动审批程序"); }
        catch (Win32Exception startError) { throw new IOException("无法启动审批程序：" + startError.Message); }
        try { child.StandardInput.Close(); } catch (IOException) { }
        var output = child.StandardOutput.ReadToEndAsync(cancellation);
        var error = child.StandardError.ReadToEndAsync(cancellation);
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        limit.CancelAfter(timeout);
        try
        {
            await child.WaitForExitAsync(limit.Token);
        }
        catch (OperationCanceledException)
        {
            try { if (!child.HasExited) child.Kill(entireProcessTree: true); } catch (Exception killError)
                when (killError is InvalidOperationException or Win32Exception or NotSupportedException) { }
            try { await Task.WhenAll(output, error).WaitAsync(TimeSpan.FromSeconds(1)); }
            catch (Exception waitError) when (waitError is TimeoutException or IOException or OperationCanceledException or AggregateException) { }
            if (cancellation.IsCancellationRequested) throw;
            throw new TimeoutException("审批程序超时");
        }
        string outText, errText;
        try { outText = await output; errText = await error; }
        catch (Exception streamError) when (streamError is IOException or OperationCanceledException) { outText = ""; errText = ""; }
        return (child.ExitCode, outText.Trim(), errText.Trim());
    }

    private static JsonObject? ReadObject(string path)
    {
        try
        {
            if (!File.Exists(path)) return null;
            return JsonNode.Parse(File.ReadAllText(path)) as JsonObject;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { return null; }
    }

    private static void Save(string path, JsonObject data)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var bytes = Encoding.UTF8.GetBytes(data.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + "\n");
        LinkIdentity.SaveAtomic(path, bytes);
    }
}
