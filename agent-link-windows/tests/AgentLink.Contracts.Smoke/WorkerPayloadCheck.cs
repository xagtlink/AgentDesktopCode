using System.Diagnostics;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using AgentLink;

internal static class WorkerPayloadCheck
{
    private const string Engine = "claude-desktop";
    private const string Session = "cccccccc-0000-4000-8000-000000000003";

    internal static async Task RunAsync(string payload, int count)
    {
        if (count < 3 || !File.Exists(Path.Combine(payload, "components", "cli-bridge", "adapters", "pool-stdio.mjs")))
            throw new ArgumentException("Supply a pooled Windows payload and at least three workspaces.");
        // The installed host can maintain global approval hooks even with
        // a custom state directory. Do not run over a configured account.
        var hooks = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".agent-gateway");
        if (new[] { "agent-hooks.json", "agent-modes.json", "hooks/agent_pre_tool.mjs" }
            .Any(file => File.Exists(Path.Combine(hooks, file))) ||
            new[] { "codex", "claude", "gemini" }.Any(id => !File.Exists(Path.Combine(hooks, "cli-hook-skip-" + id))))
            throw new InvalidOperationException("Use a test account with Link initialized and CLI hooks unmanaged.");

        var root = Directory.CreateTempSubdirectory("link-worker-");
        try
        {
            var state = root.CreateSubdirectory("state").FullName;
            var home = root.CreateSubdirectory("home").FullName;
            Environment.SetEnvironmentVariable("AGENT_LINK_WINDOWS_STATE", state);
            Check(LinkProtocol.Root == state, "state isolation");
            File.WriteAllText(Path.Combine(state, "disabled"), "");
            var exe = Path.Combine(payload, "runtime", "gateway-node.exe");
            var entries = Enumerable.Range(0, count).Select(i => new ManagedAgents.Entry(
                $"qa-{i}", Engine, root.CreateSubdirectory($"project-{i}").FullName, exe,
                null, false, true, "official", true)).ToArray();
            File.WriteAllText(Path.Combine(state, "agents.json"), JsonSerializer.Serialize(
                new { agents = entries, disabledStores = new[] { "claude" } }, LinkProtocol.Json));
            new PhoneWorkspaceGroups(state).Save([], [PhoneWorkspaceGroups.WorkspaceId(Engine, entries[^1].Project)]);
            var files = Directory.CreateDirectory(Path.Combine(home, ".claude", "projects", "fixture"));
            var metadata = Directory.CreateDirectory(Path.Combine(home, "AppData", "Local", "Claude",
                "claude-code-sessions", "fixture", "project"));
            var cwd = entries[0].Project;
            File.WriteAllText(Path.Combine(metadata.FullName, "local_fixture.json"), JsonSerializer.Serialize(
                new { cliSessionId = Session, title = "Windows fixture", cwd, lastActivityAt = 1700000000000L }));
            var transcript = Path.Combine(files.FullName, Session + ".jsonl");
            void Append(string text) => File.AppendAllText(transcript, JsonSerializer.Serialize(new
            {
                type = "user", entrypoint = "claude-desktop", cwd, timestamp = DateTimeOffset.UtcNow,
                message = new { role = "user", content = new[] { new { type = "text", text } } }
            }) + "\n");
            Append("first");
            var first = await VerifyAsync(payload, state, home, count, "first");
            Append("after-restart");
            var second = await VerifyAsync(payload, state, home, count, "after-restart");
            Check(first.Count == second.Count && first.All(x => second.GetValueOrDefault(x.Key) == x.Value),
                "workspace store changed on restart");
            Console.WriteLine("PASS: grant filtering, sleeping catalog, update hold, history and restart.");
        }
        finally { root.Delete(true); }
    }

    private static async Task<Dictionary<string, string>> VerifyAsync(string payload, string state, string home,
        int count, string text)
    {
        var start = LinkHost.ProcessInfo(Path.Combine(payload, "AgentLink.Host.exe"), state);
        start.Environment["AGENT_LINK_WINDOWS_STATE"] = state;
        start.Environment["USERPROFILE"] = home;
        start.Environment["CC_SWITCH_DIR"] = home;
        start.Environment["APPDATA"] = Directory.CreateDirectory(Path.Combine(home, "AppData", "Roaming")).FullName;
        start.Environment["LOCALAPPDATA"] = Path.Combine(home, "AppData", "Local");
        start.Environment["PATH"] = Environment.SystemDirectory;
        start.Environment["ComSpec"] = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        var clock = Stopwatch.StartNew();
        using var host = new OwnedProcess(start, signalStart: false);
        _ = host.Process.StandardError.BaseStream.CopyToAsync(Stream.Null);
        _ = host.Process.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
        using var deadline = new CancellationTokenSource(TimeSpan.FromMinutes(10));
        var token = deadline.Token;
        async Task<JsonNode> Call(string op, string? id = null, JsonNode? args = null)
        {
            var reply = await LinkProtocol.CallAsync(new(op, id, args), token);
            if (!reply.Ok) throw new InvalidOperationException(op + " failed.");
            return reply.Data ?? new JsonObject();
        }
        // Count only this payload's Node processes. Windows can attach an
        // extra console host per process, even in a non-interactive job.
        int NodeCount()
        {
            var path = Path.Combine(payload, "runtime", "gateway-node.exe");
            var total = 0;
            foreach (var process in Process.GetProcessesByName("gateway-node"))
            {
                using (process)
                {
                    try
                    {
                        if (string.Equals(process.MainModule?.FileName, path, StringComparison.OrdinalIgnoreCase))
                            total++;
                    }
                    catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception) { }
                }
            }
            return total;
        }

        async Task Idle()
        {
            using var wait = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            while (NodeCount() != 2) await Task.Delay(250, wait.Token);
        }
        try
        {
            var checkedEarlyList = false;
            while (true)
            {
                Check(!host.Process.HasExited, "host exited");
                try { if ((bool?)(await Call("status"))["ready"] == true) break; }
                catch (TimeoutException) when (clock.Elapsed < TimeSpan.FromSeconds(10)) { }
                if (!checkedEarlyList && Directory.Exists(Path.Combine(state, "agents", "qa-0")))
                {
                    Check((await Call("managedAgents")).AsArray().Count == count, "incomplete starting list");
                    checkedEarlyList = true;
                }
                await Task.Delay(150, token);
            }
            Console.WriteLine($"Ready after {clock.Elapsed.TotalSeconds:F2}s.");
            var managed = (await Call("managedAgents")).Deserialize<ManagedAgent[]>(LinkProtocol.Json)!;
            Check(managed.Length == count && !managed.Single(a => a.Key == $"qa-{count-1}").Running,
                "retired workspace is active");
            var catalog = (await Call("agents"))["backends"]!.AsArray();
            var stores = catalog.ToDictionary(row => (string)row!["connectionId"]!, row => (string)row!["backendStoreId"]!);
            Check(stores.Count == count - 1 && stores.Values.Distinct().Count() == count - 1 &&
                managed.Where(a => a.Running).Count(a => a.BackendStoreId != null &&
                stores.GetValueOrDefault(a.ConnectionId!) == a.BackendStoreId) == count - 1, "catalog identity");
            Check((await Call("workspaceAccess"))["available"]!.AsArray().Count == count - 1, "available grants");
            await Idle();
            var ports = JsonSerializer.Deserialize<Ports>(File.ReadAllBytes(Path.Combine(state, "ports.json")), LinkProtocol.Json)!;
            var identity = LinkIdentity.Load(state, requireExisting: true);
            using var owner = new HttpClient(new SocketsHttpHandler { UseProxy = false, AllowAutoRedirect = false })
            {
                BaseAddress = new Uri($"http://127.0.0.1:{ports.Owner}/api/v2/personal-access/")
            };
            owner.DefaultRequestHeaders.Authorization = new("Bearer", identity.OwnerToken);
            owner.DefaultRequestHeaders.Add("X-Client-Session", identity.ClientToken);
            var operation = new { operationId = Guid.NewGuid().ToString("N") };
            using (var hold = await owner.PostAsJsonAsync("update-preparation", operation, token))
            {
                var result = await hold.Content.ReadFromJsonAsync<JsonNode>(token);
                Check((string?)result?["state"] == "held" && (int?)result["workerCount"] == count - 1, "update hold");
                using var release = await owner.PostAsJsonAsync("update-preparation/release", operation, token);
                release.EnsureSuccessStatusCode();
            }
            await Idle();
            Check((await Call("agentSessionList", "qa-0"))["items"]!.AsArray().Any(r => (string?)r?["id"] == Session),
                "missing history after wake");
            var body = await Call("agentSessionTranscript", "qa-0", new JsonObject { ["sessionId"] = Session });
            Check(body["items"]!.AsArray().Any(r => (string?)r?["text"] == text), "stale transcript");
            Check(NodeCount() >= 3, "reader did not wake");
            await Idle();
            Console.WriteLine($"{stores.Count} stores, reader exited, only gateway and supervisor remain.");
            if (text == "after-restart")
            {
                var id = Guid.NewGuid().ToString("N");
                using var transition = LinkUpdateTransition.Acquire(id);
                var ack = (await Call("prepare-update", id)).Deserialize<LinkUpdateHandoff>(LinkProtocol.Json);
                await host.Process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(20));
                var stopped = JsonSerializer.Deserialize<LinkUpdateHandoff>(
                    File.ReadAllBytes(LinkUpdateTransition.StoppedReceipt), LinkProtocol.Json);
                Check(ack?.OperationId == id && ack.HostPid == host.Process.Id && stopped == ack && NodeCount() == 0,
                    "update shutdown receipt");
            }
            return stores;
        }
        finally
        {
            if (!host.Process.HasExited)
            {
                await LinkProtocol.CallAsync(new("exit"));
                await host.Process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
            }
            Check(host.Process.ExitCode == 0, "unclean shutdown");
        }
    }

    private static void Check(bool condition, string reason)
    {
        if (!condition) throw new InvalidOperationException(reason);
    }
}
