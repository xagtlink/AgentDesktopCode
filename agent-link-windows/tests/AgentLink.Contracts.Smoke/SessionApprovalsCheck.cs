using System.Text.Json.Nodes;
using AgentLink;

internal static class SessionApprovalsCheck
{
    internal static void Run()
    {
        var hooks = FindHooks();
        var node = FindNode();
        var dir = Path.Combine(Path.GetTempPath(), "AgentLinkApprovalsSmoke-" + Guid.NewGuid().ToString("N"));
        var home = Path.Combine(dir, "home");
        var root = Path.Combine(home, ".agent-gateway");
        var gatewayData = Path.Combine(dir, "gateway");
        const int port = 43567;
        try
        {
            Directory.CreateDirectory(Path.Combine(home, ".claude"));
            Directory.CreateDirectory(Path.Combine(home, ".codex"));
            Directory.CreateDirectory(Path.Combine(home, ".gemini"));
            Directory.CreateDirectory(gatewayData);
            File.WriteAllText(Path.Combine(gatewayData, "hooks.token"), "smoke-token\n");

            var ClaudeSettings = Path.Combine(home, ".claude", "settings.json");
            var CodexSettings = Path.Combine(home, ".codex", "hooks.json");
            var StagedHook = Path.Combine(root, "hooks", "agent_pre_tool.mjs");
            var PointerFile = Path.Combine(root, "hooks.json");
            var IntentFile = Path.Combine(root, "agent-hooks.json");
            var TokenFile = Path.Combine(gatewayData, "hooks.token");
            string ExpectedCommand(string agent) => Quote(node) + " " + Quote(StagedHook) + " " + Quote(agent);
            string SkipFile(string agent) => Path.Combine(root, "cli-hook-skip-" + agent);
            JsonObject View(SessionApprovals approvals) => approvals.View(port);
            JsonObject Row(JsonObject view, string id) =>
                view["agents"]!.AsArray().OfType<JsonObject>().Single(a => Str(a, "id") == id);

            var approvals = new SessionApprovals(home, root, gatewayData, node, hooks,
                available: _ => false, locate: _ => null);

            // Master switch, default modes and channel projection.
            if (!approvals.Enabled) throw new InvalidOperationException("Phone approvals default off.");
            approvals.SetEnabled(false);
            if (approvals.Enabled || Bool(ReadJson(Path.Combine(root, "link.state")), "enabled") != false)
                throw new InvalidOperationException("Master switch was not persisted.");
            approvals.SetEnabled(true);
            if (!approvals.Enabled) throw new InvalidOperationException("Master switch did not restore.");
            if (approvals.AgentMode("claude") != "unmanaged" || approvals.AgentMode("codex") != "unmanaged" ||
                approvals.HookChannel("claude") is not null || approvals.ManagedChannel("claude") != "protocol" ||
                approvals.ManagedChannel("codex") != "none")
                throw new InvalidOperationException("Default approval mode or channel is wrong.");

            var view = View(approvals);
            if (Bool(view, "enabled") != true || Int(view, "hooksPort") != port || Bool(view, "hooksAvailable") != true ||
                Str(view, "tokenName") != "hooks.token")
                throw new InvalidOperationException("Initial approval view metadata is wrong.");
            var pointer = view["pointer"]!.AsObject();
            if (Str(pointer, "state") != "missing" || Int(pointer, "port") != 0)
                throw new InvalidOperationException("Initial pointer state is wrong.");
            var modes = view["modes"]!.AsArray().OfType<JsonObject>().ToArray();
            if (modes.Length != 4 || modes.Select(m => Str(m, "id")).SequenceEqual(["unmanaged", "phone", "workspace", "open"]) is false ||
                Str(modes[0], "label") != "不接管" || Str(modes[1], "label") != "手机审批")
                throw new InvalidOperationException("Approval mode catalog is wrong.");
            var agents = view["agents"]!.AsArray().OfType<JsonObject>().ToArray();
            if (!agents.Select(a => Str(a, "id")).SequenceEqual(["claude", "codex", "claude-desktop", "codex-desktop", "gemini"]))
                throw new InvalidOperationException("Approval agent order is wrong.");
            var claude = Row(view, "claude");
            if (Bool(claude, "installed") != true || Bool(claude, "hookable") != true || Bool(claude, "hooked") != false ||
                Bool(claude, "canManageHooks") != true || Str(claude, "mode") != "unmanaged" ||
                Str(claude, "hookChannel") is not null || Str(claude, "managedChannel") != "protocol" ||
                Bool(claude, "protocolCapable") != true || Str(claude, "configPath") != "~/.claude/settings.json")
                throw new InvalidOperationException("Unmanaged Claude row is wrong.");
            var claudeEvent = claude["events"]!.AsArray().Single()!.AsObject();
            if (Str(claudeEvent, "event") != "PreToolUse" || Str(claudeEvent, "state") != "missing" ||
                !Str(claudeEvent, "detail")!.Contains("matcher"))
                throw new InvalidOperationException("Claude event row is wrong.");
            var desktopCodex = Row(view, "codex-desktop");
            if (Bool(desktopCodex, "hookable") != false || Bool(desktopCodex, "protocolCapable") != false ||
                Bool(desktopCodex, "installed") != false || Str(desktopCodex, "managedChannel") != "none" ||
                Str(desktopCodex, "configPath") is not null || desktopCodex["events"]!.AsArray().Count != 0)
                throw new InvalidOperationException("Codex desktop row is wrong.");
            foreach (var agent in new[] { "claude", "codex", "gemini" })
                if (ReadText(SkipFile(agent)) != "unmanaged")
                    throw new InvalidOperationException("Unmanaged skip marker missing for " + agent);
            if (File.Exists(SkipFile("claude-desktop")) || File.Exists(SkipFile("codex-desktop")))
                throw new InvalidOperationException("Desktop agent received a CLI skip marker.");

            // Claude phone mode installs the user-level hook through the real installer.
            approvals.SetModeAsync("claude", "phone", port, CancellationToken.None).GetAwaiter().GetResult();
            if (approvals.AgentMode("claude") != "phone" || File.Exists(SkipFile("claude")))
                throw new InvalidOperationException("Claude phone mode did not clear the skip marker.");
            var claudeHook = ReadJson(ClaudeSettings)?["hooks"]?["PreToolUse"]!.AsArray().Single()!.AsObject();
            var claudeEntry = claudeHook?["hooks"]!.AsArray().Single()!.AsObject();
            if (claudeHook?["matcher"]?.GetValue<string>() != "*" || claudeEntry?["type"]?.GetValue<string>() != "command" ||
                Int(claudeEntry, "timeout") != 360 || Str(claudeEntry, "command") != ExpectedCommand("claude"))
                throw new InvalidOperationException("Claude hook registration is wrong.");
            if (File.ReadAllText(StagedHook) != File.ReadAllText(Path.Combine(hooks, "agent_pre_tool.mjs")) ||
                !File.Exists(Path.Combine(root, "hooks", "install.mjs")))
                throw new InvalidOperationException("Staged hook scripts were not copied.");
            var installedPointer = ReadJson(PointerFile);
            if (Int(installedPointer, "port") != port ||
                !string.Equals(Str(installedPointer, "tokenFile"), Path.GetFullPath(TokenFile), StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Shared hooks pointer is wrong.");
            var intent = ReadJson(IntentFile)?["claude"] as JsonObject;
            if (Bool(intent, "enabled") != true || Str(intent, "channel") != "hook" ||
                Str(intent, "command") != ExpectedCommand("claude") ||
                !intent?["events"]!.AsArray().Select(e => e!.GetValue<string>()).SequenceEqual(["PreToolUse"]) == true)
                throw new InvalidOperationException("Claude hook intent is wrong.");
            view = View(approvals);
            claude = Row(view, "claude");
            pointer = view["pointer"]!.AsObject();
            if (Bool(claude, "hooked") != true || Bool(claude, "hookStale") != false || Str(claude, "mode") != "phone" ||
                Str(claude, "hookChannel") != "hook" || Str(claude, "managedChannel") != "hook" ||
                Str(claude["events"]![0]!, "state") != "active" ||
                !Str(claude["events"]![0]!, "detail")!.Contains("matcher \"*\" · 超时 360s") ||
                Str(pointer, "state") != "active" || Int(pointer, "port") != port || Str(pointer, "tokenName") != "hooks.token")
                throw new InvalidOperationException("Hooked Claude view is wrong.");

            // Input guards.
            ExpectInvalid(() => approvals.SetModeAsync("claude", "bogus", port, CancellationToken.None).GetAwaiter().GetResult(), "未知的会话权限");
            ExpectInvalid(() => approvals.SetModeAsync("unknown", "phone", port, CancellationToken.None).GetAwaiter().GetResult(), "接管方言");
            ExpectInvalid(() => approvals.SetChannelAsync("claude", "protocol", port, CancellationToken.None).GetAwaiter().GetResult(), "不适用");
            ExpectInvalid(() => approvals.SetChannelAsync("codex", "protocol", port, CancellationToken.None).GetAwaiter().GetResult(), "不适用");
            if (approvals.CodexHookStatusAsync("claude", CancellationToken.None).GetAwaiter().GetResult() != "unknown")
                throw new InvalidOperationException("Unsupported hook status engine did not return unknown.");

            // Unmanaged removes the hook registration while the pointer stays valid.
            approvals.SetModeAsync("claude", "unmanaged", port, CancellationToken.None).GetAwaiter().GetResult();
            if (approvals.AgentMode("claude") != "unmanaged" || ReadText(SkipFile("claude")) != "unmanaged" ||
                approvals.HookChannel("claude") is not null || approvals.ManagedChannel("claude") != "protocol")
                throw new InvalidOperationException("Claude unmanaged mode did not restore defaults.");
            if (ReadJson(ClaudeSettings)?["hooks"]?["PreToolUse"] is not null ||
                (ReadJson(IntentFile) as JsonObject)?.ContainsKey("claude") == true)
                throw new InvalidOperationException("Claude uninstall left hook registration or intent behind.");
            view = View(approvals);
            claude = Row(view, "claude");
            if (Bool(claude, "hooked") != false || Str(claude, "hookChannel") is not null ||
                Str(claude, "managedChannel") != "protocol" || Str(claude["events"]![0]!, "state") != "missing" ||
                Str(view["pointer"]!, "state") != "active")
                throw new InvalidOperationException("Uninstalled Claude view is wrong.");

            // Codex workspace mode registers both hook events.
            approvals.SetModeAsync("codex", "workspace", port, CancellationToken.None).GetAwaiter().GetResult();
            var codexHooks = ReadJson(CodexSettings)?["hooks"]!.AsObject();
            foreach (var name in new[] { "PreToolUse", "PermissionRequest" })
            {
                var entry = codexHooks?[name]?[0]?["hooks"]?[0] as JsonObject;
                if (Str(entry, "command") != ExpectedCommand("codex") || Int(entry, "timeout") != 360)
                    throw new InvalidOperationException("Codex hook event " + name + " is wrong.");
            }
            view = View(approvals);
            var codex = Row(view, "codex");
            var codexEvents = codex["events"]!.AsArray().OfType<JsonObject>().ToArray();
            if (Bool(codex, "hooked") != true || Str(codex, "mode") != "workspace" ||
                Str(codex, "hookChannel") != "hook" || codexEvents.Length != 2 ||
                codexEvents.Any(e => Str(e, "state") != "active"))
                throw new InvalidOperationException("Hooked Codex workspace view is wrong.");
            if (File.Exists(SkipFile("codex")))
                throw new InvalidOperationException("Codex skip marker survived phone/workspace mode.");

            // Claude protocol/off channels apply while no CLI hook is installed.
            approvals.SetChannelAsync("claude", "off", port, CancellationToken.None).GetAwaiter().GetResult();
            if (approvals.HookChannel("claude") != "off" || approvals.ManagedChannel("claude") != "off" ||
                approvals.AgentMode("claude") != "unmanaged" || Str(ReadJson(IntentFile)?["claude"], "channel") != "off")
                throw new InvalidOperationException("Claude off channel is wrong.");
            approvals.SetChannelAsync("claude", "protocol", port, CancellationToken.None).GetAwaiter().GetResult();
            if (approvals.HookChannel("claude") != "protocol" || approvals.ManagedChannel("claude") != "protocol" ||
                Str(ReadJson(IntentFile)?["claude"], "channel") != "protocol" ||
                ReadJson(ClaudeSettings)?["hooks"]?["PreToolUse"] is not null)
                throw new InvalidOperationException("Claude protocol channel is wrong.");
            view = View(approvals);
            claude = Row(view, "claude");
            if (Str(claude, "hookChannel") != "protocol" || Str(claude, "managedChannel") != "protocol" ||
                Bool(claude, "hooked") != false)
                throw new InvalidOperationException("Claude protocol channel view is wrong.");
            approvals.SetModeAsync("claude", "phone", port, CancellationToken.None).GetAwaiter().GetResult();
            if (approvals.HookChannel("claude") != "hook" ||
                Str(ReadJson(ClaudeSettings)?["hooks"]?["PreToolUse"]?[0]?["hooks"]?[0], "command") != ExpectedCommand("claude"))
                throw new InvalidOperationException("Phone mode did not replace the protocol intent with the CLI hook.");
            // A mode already recorded as phone while another writer left a protocol intent must still reinstall the hook.
            approvals.SetModeAsync("claude", "unmanaged", port, CancellationToken.None).GetAwaiter().GetResult();
            approvals.SetChannelAsync("claude", "protocol", port, CancellationToken.None).GetAwaiter().GetResult();
            var modesFile = ReadJson(Path.Combine(root, "agent-modes.json"))!;
            modesFile["claude"] = "phone";
            WriteJson(Path.Combine(root, "agent-modes.json"), modesFile);
            approvals.SetModeAsync("claude", "phone", port, CancellationToken.None).GetAwaiter().GetResult();
            if (approvals.HookChannel("claude") != "hook" ||
                Str(ReadJson(ClaudeSettings)?["hooks"]?["PreToolUse"]?[0]?["hooks"]?[0], "command") != ExpectedCommand("claude"))
                throw new InvalidOperationException("Re-selecting the same mode did not restore the hook channel.");
            approvals.SetModeAsync("claude", "workspace", port, CancellationToken.None).GetAwaiter().GetResult();
            if (approvals.AgentMode("claude") != "workspace" ||
                ReadJson(ClaudeSettings)?["hooks"]?["PreToolUse"]!.AsArray().Count != 1)
                throw new InvalidOperationException("Claude mode switch duplicated or lost its hook.");

            // Failed installs roll the mode back and restore the skip marker.
            var broken = new SessionApprovals(home, root, gatewayData, node, Path.Combine(dir, "missing-hooks"),
                available: _ => false, locate: _ => null);
            ExpectInvalid(() => broken.SetModeAsync("gemini", "phone", port, CancellationToken.None).GetAwaiter().GetResult(), "未找到 Node 审批安装器");
            if (broken.AgentMode("gemini") != "unmanaged" || ReadText(SkipFile("gemini")) != "unmanaged")
                throw new InvalidOperationException("Failed installer did not roll back Gemini mode.");
            var tokenless = new SessionApprovals(home, root, Path.Combine(dir, "empty-gateway"), node, hooks,
                available: _ => false, locate: _ => null);
            ExpectInvalid(() => tokenless.SetModeAsync("gemini", "open", port, CancellationToken.None).GetAwaiter().GetResult(), "hooks 令牌");
            if (tokenless.AgentMode("gemini") != "unmanaged" || ReadText(SkipFile("gemini")) != "unmanaged")
                throw new InvalidOperationException("Missing token did not roll back Gemini mode.");

            // Stale pointer with an active hook is repaired for the live port.
            WriteJson(PointerFile, new JsonObject { ["port"] = 1111, ["tokenFile"] = @"C:\missing\hooks.token" });
            approvals.Maintain(port);
            var repaired = ReadJson(PointerFile);
            if (Int(repaired, "port") != port ||
                !string.Equals(Str(repaired, "tokenFile"), Path.GetFullPath(TokenFile), StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Maintain did not repair the hooks pointer.");

            // A stale hook command is reported and healed from the recorded intent.
            var brokenHook = "\"C:\\gone\\node.exe\" \"C:\\gone\\.agent-gateway\\hooks\\agent_pre_tool.mjs\" \"codex\"";
            var brokenSettings = new JsonObject
            {
                ["hooks"] = new JsonObject
                {
                    ["PreToolUse"] = Groups(brokenHook),
                    ["PermissionRequest"] = Groups(brokenHook),
                },
            };
            WriteJson(CodexSettings, brokenSettings);
            view = View(approvals);
            codex = Row(view, "codex");
            if (Bool(codex, "hooked") != false || Bool(codex, "hookStale") != true ||
                codex["events"]!.AsArray().Any(e => Str(e!.AsObject(), "state") != "stale"))
                throw new InvalidOperationException("Stale Codex hook was not reported.");
            approvals.HealAsync(port, CancellationToken.None).GetAwaiter().GetResult();
            view = View(approvals);
            codex = Row(view, "codex");
            if (Bool(codex, "hooked") != true || Bool(codex, "hookStale") != false ||
                Str(ReadJson(CodexSettings)?["hooks"]?["PreToolUse"]?[0]?["hooks"]?[0], "command") != ExpectedCommand("codex"))
                throw new InvalidOperationException("Heal did not restore the stale Codex hook.");
            WriteJson(ClaudeSettings, new JsonObject());
            if (Bool(Row(View(approvals), "claude"), "hooked") != false)
                throw new InvalidOperationException("Wiped Claude registration still reported hooked.");
            approvals.HealAsync(port, CancellationToken.None).GetAwaiter().GetResult();
            if (Str(ReadJson(ClaudeSettings)?["hooks"]?["PreToolUse"]?[0]?["hooks"]?[0], "command") != ExpectedCommand("claude"))
                throw new InvalidOperationException("Heal did not restore the wiped Claude hook.");

            // A Beta-owned registration blocks management and is not adopted by heal.
            var betaCommand = "\"C:\\Program Files\\Steercrew\\Agent Link Beta\\hooks\\agent_pre_tool.mjs\" \"claude\"";
            var betaSettings = new JsonObject { ["hooks"] = new JsonObject { ["PreToolUse"] = Groups(betaCommand) } };
            WriteJson(ClaudeSettings, betaSettings);
            view = View(approvals);
            claude = Row(view, "claude");
            if (Str(claude, "hookOwner") != "beta" || Str(claude, "hookOwnerLabel") != "Beta 管理" ||
                Bool(claude, "canManageHooks") != false || Bool(claude, "hooked") != false || Bool(claude, "installed") != true)
                throw new InvalidOperationException("Beta-owned hook was not detected.");
            ExpectInvalid(() => approvals.SetModeAsync("claude", "phone", port, CancellationToken.None).GetAwaiter().GetResult(), "另一版本");
            approvals.HealAsync(port, CancellationToken.None).GetAwaiter().GetResult();
            if (ReadJson(ClaudeSettings)?.ToJsonString() != betaSettings.ToJsonString())
                throw new InvalidOperationException("Heal modified a Beta-owned registration.");

            // Codex trust probe drives a .cmd shim and normalizes Windows paths.
            var fake = Path.Combine(dir, "fake-codex.cjs");
            var shim = Path.Combine(dir, "codex.cmd");
            File.WriteAllText(fake, """
                const { readFileSync } = require('node:fs');
                const { join } = require('node:path');
                const home = process.env.USERPROFILE;
                const source = join(home, '.codex', 'hooks.json');
                const mode = readFileSync(join(home, '.codex', 'status-mode'), 'utf8').trim();
                const enabled = mode !== 'disabled';
                const trust = mode === 'trusted' ? 'trusted' : 'untrusted';
                const send = data => console.log(JSON.stringify(data));
                require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
                  const { id, method } = JSON.parse(line);
                  if (method === 'initialize') send({ id, result: { codexHome: join(home, '.codex').toUpperCase() } });
                  else if (method === 'hooks/list') send({ id, result: { data: [{ cwd: home.toUpperCase(), hooks: [
                    { source: 'user', sourcePath: source.replaceAll('\\', '/').toUpperCase(), eventName: 'permissionRequest',
                      enabled, trustStatus: trust, key: source.replaceAll('\\', '/').toUpperCase() + ':PERMISSION_REQUEST:0:0' },
                    { source: 'user', sourcePath: source, eventName: 'preToolUse',
                      enabled, trustStatus: trust, key: source.replaceAll('\\', '/').toUpperCase() + ':PRE_TOOL_USE:0:0' },
                  ] }] } });
                });
                """);
            // cmd.exe reads batch literals in the console code page. Resolve
            // the temporary home at runtime, including non-ASCII user names.
            File.WriteAllText(shim, "@echo off\r\n\"" + node + "\" \"%~dp0fake-codex.cjs\" %*\r\n");
            string? Locate(string name) => name == "codex" ? shim : null;
            var probe = new SessionApprovals(home, root, gatewayData, node, hooks,
                available: _ => false, locate: Locate);
            string Trust(string mode)
            {
                File.WriteAllText(Path.Combine(home, ".codex", "status-mode"), mode);
                return probe.CodexHookStatusAsync("codex", CancellationToken.None).GetAwaiter().GetResult();
            }
            if (Trust("trusted") != "trusted" || Trust("review") != "review" || Trust("disabled") != "disabled")
                throw new InvalidOperationException("Codex hook trust probe results are wrong.");
            File.WriteAllText(Path.Combine(home, ".codex", "status-mode"), "trusted");
            if (probe.CodexHookStatusAsync("codex-desktop", CancellationToken.None).GetAwaiter().GetResult() != "trusted")
                throw new InvalidOperationException("Codex desktop trust probe did not reuse the Codex CLI probe.");
        }
        finally { Directory.Delete(dir, recursive: true); }
    }

    private static JsonArray Groups(string command) =>
        [new JsonObject { ["matcher"] = "*", ["hooks"] = new JsonArray { new JsonObject { ["type"] = "command", ["command"] = command, ["timeout"] = 360 } } }];

    private static void ExpectInvalid(Action action, string contains)
    {
        try { action(); throw new InvalidOperationException("Expected IOException containing " + contains + "."); }
        catch (IOException error)
        {
            if (!error.Message.Contains(contains, StringComparison.Ordinal))
                throw new InvalidOperationException($"Unexpected error '{error.Message}' instead of '{contains}'.");
        }
    }

    private static string Quote(string value) => "\"" + value.Replace("\"", "\"\"") + "\"";

    private static string FindHooks()
    {
        var env = Environment.GetEnvironmentVariable("AGENT_LINK_GATEWAY_HOOKS");
        if (!string.IsNullOrEmpty(env) && File.Exists(Path.Combine(env, "install.mjs"))) return Path.GetFullPath(env);
        for (var current = new DirectoryInfo(AppContext.BaseDirectory); current is not null; current = current.Parent)
        {
            foreach (var relative in new[] { Path.Combine("device-gateway", "hooks"), "hooks" })
            {
                var candidate = Path.Combine(current.FullName, relative);
                if (File.Exists(Path.Combine(candidate, "install.mjs")) &&
                    File.Exists(Path.Combine(candidate, "agent_pre_tool.mjs")) &&
                    File.Exists(Path.Combine(candidate, "codex-status.mjs"))) return candidate;
            }
        }
        throw new InvalidOperationException("device-gateway hooks not found from the smoke output directory.");
    }

    private static string FindNode()
    {
        var env = Environment.GetEnvironmentVariable("AGENT_LINK_NODE");
        if (!string.IsNullOrEmpty(env) && File.Exists(env)) return Path.GetFullPath(env);
        foreach (var entry in (Environment.GetEnvironmentVariable("PATH") ?? "")
            .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            var candidate = Path.Combine(entry.Trim('"'), "node.exe");
            if (File.Exists(candidate)) return Path.GetFullPath(candidate);
        }
        throw new InvalidOperationException("node.exe not found on PATH for the approvals smoke check.");
    }

    private static JsonObject? ReadJson(string path)
    {
        if (!File.Exists(path)) return null;
        return JsonNode.Parse(File.ReadAllText(path)) as JsonObject;
    }

    private static void WriteJson(string path, JsonObject data)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, data.ToJsonString());
    }

    private static string? ReadText(string path) => File.Exists(path) ? File.ReadAllText(path) : null;

    private static string? Str(JsonNode? data, string key) =>
        data?[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    private static bool? Bool(JsonNode? data, string key) =>
        data?[key] is JsonValue value && value.TryGetValue<bool>(out var flag) ? flag : null;

    private static int? Int(JsonNode? data, string key) =>
        data?[key] is JsonValue value && value.TryGetValue<int>(out var number) ? number : null;
}
