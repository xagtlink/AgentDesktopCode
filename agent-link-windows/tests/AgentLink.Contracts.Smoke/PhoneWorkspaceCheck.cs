using System.Text.Json;
using System.Text.Json.Nodes;
using AgentLink;

internal static class PhoneWorkspaceCheck
{
    internal static void Run()
    {
        PortCache();
        ResetIsolation();
        ScopeIsolation();
        RestrictedScopeFiltering();
        DirectoryRules();
        SearchRootsAndPhoneDefaults();
        PreparedGroupIdentity();
        HistoryRestoration();
    }

    private static void PortCache()
    {
        var root = Directory.CreateTempSubdirectory("link-ports-");
        try
        {
            var path = Path.Combine(root.FullName, "ports.json");
            File.WriteAllText(path, "{");
            var (ports, persist) = LinkHost.ResolvePorts(path);
            if (!persist) throw new InvalidOperationException("Invalid port cache was retained.");
            File.WriteAllText(path, JsonSerializer.Serialize(ports, LinkProtocol.Json));
            if (LinkHost.ResolvePorts(path) != (ports, false)) throw new InvalidOperationException("Stable ports changed.");
            File.WriteAllText(path, JsonSerializer.Serialize(ports with { Relay = ports.Owner, Hooks = 0 }, LinkProtocol.Json));
            var (repaired, save) = LinkHost.ResolvePorts(path);
            if (!save || repaired.Phone != ports.Phone || repaired.Owner != ports.Owner ||
                new[] { repaired.Phone, repaired.Owner, repaired.Relay, repaired.Hooks }.Distinct().Count() != 4)
                throw new InvalidOperationException("Legacy ports were not repaired.");
            using var busy = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, ports.Phone);
            busy.Start();
            if (LinkHost.ResolvePorts(path).Ports.Phone == ports.Phone)
                throw new InvalidOperationException("Occupied phone port reused.");
        }
        finally { root.Delete(true); }
    }

    private static void ResetIsolation()
    {
        var root = Directory.CreateTempSubdirectory("link-reset-");
        try
        {
            var db = Path.Combine(root.CreateSubdirectory("gateway").FullName, "device-gateway.db");
            var identity = Path.Combine(root.FullName, "identity.dpapi");
            var project = Path.Combine(root.CreateSubdirectory("files").FullName, "identity.dpapi");
            var grants = root.CreateSubdirectory("task-files");
            var capability = Path.Combine(grants.FullName, new string('a', 64) + ".dpapi");
            var result = Path.Combine(grants.FullName, "result-copy.dpapi");
            var cards = Path.Combine(root.FullName, "worker-cards.json");
            var scopes = root.CreateSubdirectory("gateway/link-files/scopes");
            var scope = Path.Combine(scopes.FullName, "source-" + new string('b', 64) + ".json");
            foreach (var file in new[] { db, identity, project, capability, result, cards, scope })
                File.WriteAllText(file, "fixture");
            using (File.OpenRead(identity))
            {
                try { LocalDataReset.Clear(root.FullName); throw new InvalidOperationException("locked identity"); }
                catch (IOException) { }
                if (!File.Exists(db)) throw new InvalidOperationException("rollback");
            }
            if (!LocalDataReset.Clear(root.FullName) || File.Exists(db) || File.Exists(identity) ||
                File.Exists(capability) || File.Exists(scope) || File.Exists(cards) ||
                File.ReadAllText(result) != "fixture" || File.ReadAllText(project) != "fixture")
                throw new InvalidOperationException("reset isolation");
            Directory.CreateDirectory(identity);
            File.WriteAllText(db, "keep");
            try { LocalDataReset.Clear(root.FullName); throw new InvalidOperationException("unexpected directory"); }
            catch (IOException) { }
            if (!File.Exists(db)) throw new InvalidOperationException("invalid state changed before validation");
        }
        finally { root.Delete(true); }
    }

    private static void ScopeIsolation()
    {
        var devices = JsonNode.Parse("""
            [
              {"deviceGrantId":"a","state":"ACTIVE","grantRevision":"1","actions":["OBSERVE"],"resources":[]},
              {"deviceGrantId":"b","state":"ACTIVE","grantRevision":"2","actions":["OBSERVE"],"resources":[]}
            ]
            """)!.AsArray();
        var scope = new LaunchScope("store", "project-ia", "codex");
        var available = new HashSet<LaunchScope> { scope };
        var shared = new HashSet<LaunchScope>();
        var update = DeviceScopeSync.Changes(shared, available, devices,
            id => id == "a" ? [scope] : []).Single();
        var body = JsonSerializer.SerializeToNode(update.Body, LinkProtocol.Json)!;
        if (update.DeviceId != "a" || body["launchScopes"]![0]!.Deserialize<LaunchScope>(LinkProtocol.Json) != scope)
            throw new InvalidOperationException("Expected an isolated phone grant.");
        devices[0]!["actions"] = body["actions"]!.DeepClone();
        devices[0]!["launchScopes"] = body["launchScopes"]!.DeepClone();
        devices[0]!["botWorkspaceSelection"] = true;
        devices[1]!["grantActive"] = false;
        if (DeviceScopeSync.Changes(shared, available, devices, _ => []).Any() ||
            DeviceScopeSync.Changes(available, available, devices).Any() ||
            devices.OfType<JsonObject>().Any(DeviceScopeSync.IsPhone))
            throw new InvalidOperationException("Phone sync rewrote Bot or expired device permissions.");
        devices[0]!["botWorkspaceSelection"] = false;
        var revoke = DeviceScopeSync.Changes(shared, available, devices).Single();
        if (revoke.DeviceId != "a" || JsonSerializer.SerializeToNode(revoke.Body, LinkProtocol.Json)!["launchScopes"]!.AsArray().Count != 0)
            throw new InvalidOperationException("Private workspace survived revocation.");
    }

    private static void RestrictedScopeFiltering()
    {
        var shared = new List<LaunchScope>
        {
            new("store", "public", "codex"),
            new("store", "private", "codex"),
        }.ToHashSet();
        var available = new HashSet<LaunchScope>(shared);
        var restricted = new HashSet<string>(StringComparer.Ordinal) { "private" };
        var devices = JsonNode.Parse("""
            [
              {"deviceGrantId":"c","state":"ACTIVE","grantRevision":"1","actions":["OBSERVE"],"resources":[]}
            ]
            """)!.AsArray();
        var update = DeviceScopeSync.Changes(shared, available, devices, restricted: restricted).Single();
        var body = JsonSerializer.SerializeToNode(update.Body, LinkProtocol.Json)!;
        var scopes = body["launchScopes"]!.Deserialize<LaunchScope[]>(LinkProtocol.Json)!;
        if (scopes.Length != 1 || scopes[0].ProjectId != "public" ||
            !body["actions"]!.AsArray().Select(item => item!.GetValue<string>()).Contains("LAUNCH"))
            throw new InvalidOperationException("Restricted workspace leaked into device launch scopes.");

        var existing = JsonNode.Parse("""
            [
              {"deviceGrantId":"d","state":"ACTIVE","grantRevision":"1","actions":["OBSERVE","LAUNCH"],
               "resources":[],"launchScopes":[{"backendStoreId":"store","projectId":"private","engineId":"codex"}]}
            ]
            """)!.AsArray();
        var onlyPrivate = new HashSet<LaunchScope>
        {
            new("store", "private", "codex"),
        };
        var removal = DeviceScopeSync.Changes(onlyPrivate, onlyPrivate, existing, restricted: restricted).Single();
        var removed = JsonSerializer.SerializeToNode(removal.Body, LinkProtocol.Json)!;
        if (removed["launchScopes"]!.AsArray().Count != 0 ||
            removed["actions"]!.AsArray().Select(item => item!.GetValue<string>()).Contains("LAUNCH"))
            throw new InvalidOperationException("Restricted workspace survived scope filtering.");

        var dynamicScope = new LaunchScope("store", "workspace-private", "codex");
        var dynamicDevices = JsonNode.Parse("""
            [
              {"deviceGrantId":"e","state":"ACTIVE","grantRevision":"1","actions":["OBSERVE"],"resources":[]}
            ]
            """)!.AsArray();
        var privateRestricted = new HashSet<string>(StringComparer.Ordinal) { "workspace-private" };
        var grant = DeviceScopeSync.Changes(new HashSet<LaunchScope>(),
            new HashSet<LaunchScope> { dynamicScope }, dynamicDevices,
            _ => [dynamicScope], privateRestricted).Single();
        var granted = JsonSerializer.SerializeToNode(grant.Body, LinkProtocol.Json)!["launchScopes"]!
            .Deserialize<LaunchScope[]>(LinkProtocol.Json)!;
        if (granted.Length != 1 || granted[0] != dynamicScope)
            throw new InvalidOperationException("Prepared private route scope was not granted.");
        dynamicDevices[0]!["actions"] = JsonSerializer.SerializeToNode(grant.Body, LinkProtocol.Json)!["actions"]!.DeepClone();
        dynamicDevices[0]!["launchScopes"] = JsonSerializer.SerializeToNode(grant.Body, LinkProtocol.Json)!["launchScopes"]!.DeepClone();
        var revoke = DeviceScopeSync.Changes(new HashSet<LaunchScope>(),
            new HashSet<LaunchScope> { dynamicScope }, dynamicDevices, _ => [], privateRestricted).Single();
        if (JsonSerializer.SerializeToNode(revoke.Body, LinkProtocol.Json)!["launchScopes"]!.AsArray().Count != 0)
            throw new InvalidOperationException("Prepared private route scope survived revocation.");
    }

    private static void DirectoryRules()
    {
        var dir = Path.Combine(Path.GetTempPath(), "Agent Link workspace smoke", Guid.NewGuid().ToString("N"));
        var nested = Path.Combine(dir, "secret");
        var safe = Path.Combine(AppContext.BaseDirectory, ".workspace-smoke-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(nested);
        Directory.CreateDirectory(safe);
        try
        {
            var queryOnly = new PhoneWorkspaceGroups.Root(dir, ["codex"], false, false, [],
                QueryOnly: true);
            if (PhoneWorkspaceGroups.Permits([queryOnly], nested, ["codex"]) ||
                PhoneWorkspaceGroups.Permits([queryOnly], nested, ["claude"]))
                throw new InvalidOperationException("A query-only root granted a legacy engine.");
            var legacy = queryOnly with { QueryOnly = false };
            if (!PhoneWorkspaceGroups.Permits([legacy], nested, ["codex"]) ||
                PhoneWorkspaceGroups.Permits([legacy], nested, ["claude"]))
                throw new InvalidOperationException("Legacy engine restrictions changed.");
            var browseOnly = legacy with { BrowseOnly = true };
            if (PhoneWorkspaceGroups.Permits([browseOnly], nested, ["codex"]))
                throw new InvalidOperationException("Browse-only directory was permitted for workspace use.");
            var excluded = legacy with { Exclude = ["secret"] };
            if (PhoneWorkspaceGroups.Permits([excluded], nested, ["codex"]))
                throw new InvalidOperationException("Excluded directory segment was permitted.");
            if (!PhoneWorkspaceGroups.ValidLocation(Path.GetFullPath(safe)) ||
                PhoneWorkspaceGroups.ValidLocation(@"relative\path") ||
                PhoneWorkspaceGroups.ValidLocation(@"\\server\share\dir") ||
                PhoneWorkspaceGroups.ValidLocation(@"C:\work\..\escape"))
                throw new InvalidOperationException("Workspace path validation is invalid.");
            if (!PhoneWorkspaceGroups.TrySafeProject(Path.TrimEndingDirectorySeparator(Path.GetFullPath(safe)), out _))
                throw new InvalidOperationException("Safe project directory was rejected.");
            if (PhoneWorkspaceGroups.TrySafeProject(Path.TrimEndingDirectorySeparator(Path.GetTempPath()), out _))
                throw new InvalidOperationException("Temporary root was accepted as a safe project.");
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
            Directory.Delete(safe, recursive: true);
        }
    }

    private static void SearchRootsAndPhoneDefaults()
    {
        var root = Path.Combine(AppContext.BaseDirectory, ".phone-roots-" + Guid.NewGuid().ToString("N"));
        var folder = Path.Combine(root, "Projects");
        var work = Path.Combine(folder, "Demo");
        Directory.CreateDirectory(work);
        try
        {
            var query = PhoneWorkspaceGroups.NewQueryRoot(folder, "Work", "archive, archive，demo/hidden", []);
            if (query.Engines.Length != 0 || query.System || query.Create || query.BrowseOnly || !query.QueryOnly ||
                !query.Exclude.SequenceEqual(["archive", "demo/hidden"]) ||
                !PhoneWorkspaceGroups.Listed([query], folder) || !PhoneWorkspaceGroups.Listed([query], work) ||
                PhoneWorkspaceGroups.Permits([query], work, ["codex"]) ||
                PhoneWorkspaceGroups.Listed([query with { System = true }], work) ||
                PhoneWorkspaceGroups.Listed([query with { BrowseOnly = true }], work) ||
                PhoneWorkspaceGroups.Listed([], work))
                throw new InvalidOperationException("Search roots must list directories without granting execution.");
            foreach (var name in new[] { "archive", @"Demo\Hidden", @"Demo\.git", @"Demo\build", "node_modules" })
            {
                var child = Directory.CreateDirectory(Path.Combine(folder, name)).FullName;
                if (PhoneWorkspaceGroups.Listed([query], child))
                    throw new InvalidOperationException("An excluded or hidden folder was listed.");
            }
            foreach (var conflict in new[] { root, folder, work })
            {
                try { PhoneWorkspaceGroups.NewQueryRoot(conflict, null, null, [query]); }
                catch (IOException) { continue; }
                throw new InvalidOperationException("An overlapping root was allowed.");
            }

            var a = PhoneWorkspaceGroups.DefaultName("a");
            var b = PhoneWorkspaceGroups.DefaultName("b");
            if (a != "Sessions-CA978112CA1BBDCAFAC2" || a == b)
                throw new InvalidOperationException("The existing per-phone directory identity changed.");
            var phone = JsonNode.Parse("""
                {"deviceGrantId":"a","state":"ACTIVE","grantActive":true,"actions":["LAUNCH"],
                 "launchScopes":[{"projectId":"public","engineId":"claude"}]}
                """)!.AsObject();
            var restricted = new HashSet<string> { a, b };
            phone["launchScopes"]!.AsArray().Add(new JsonObject { ["engineId"] = "codex", ["projectId"] = a });
            phone["launchScopes"]!.AsArray().Add(new JsonObject { ["engineId"] = "grok", ["projectId"] = b });
            if (!PhoneWorkspaceGroups.RemoteEngines(phone, restricted, true, a).SetEquals(["codex", "claude"]) ||
                PhoneWorkspaceGroups.RemoteEngines(phone, restricted).Count > 0)
                throw new InvalidOperationException("Launch-only phone did not respect its listed path and own default.");
            phone["actions"] = new JsonArray("OBSERVE", "CONTROL", "INTERACT");
            if (PhoneWorkspaceGroups.RemoteEngines(phone, restricted, true, a).Count > 0)
                throw new InvalidOperationException("A listed directory must not grant LAUNCH.");
            if (!PhoneWorkspaceGroups.DefaultEngines(phone, work, [], true, e => e == "codex", _ => true)
                    .SequenceEqual(["codex"]) ||
                PhoneWorkspaceGroups.DefaultEngines(phone, work, [], false, _ => true, _ => true).Length > 0)
                throw new InvalidOperationException("Fresh private CLI setup ignored the Link setting.");
            phone["actions"] = new JsonArray("LAUNCH", "CONTROL", "INTERACT");
            if (!PhoneWorkspaceGroups.RemoteEngines(phone, restricted).SetEquals(["claude"]))
                throw new InvalidOperationException("Manually entered paths inherited a private registration.");

            var controlled = phone.DeepClone().AsObject();
            controlled["controlDisabledEngines"] = new JsonArray("codex", "claude");
            controlled["launchScopes"]![1]!["backendStoreId"] = "store-a";
            var ownRoot = Path.Combine(root, "XAGT", a);
            var worker = new ManagedAgent("one", "codex", ownRoot, null, null, false, true, true, null,
                null, null, null, null, BackendStoreId: "store-a");
            var devin = worker with { Engine = "devin" };
            if (!PhoneWorkspaceGroups.DefaultEngines(phone, ownRoot, [devin], true, _ => false, _ => true).SequenceEqual(["devin"]) ||
                PhoneWorkspaceGroups.DefaultEngines(phone, ownRoot, [devin], true, _ => false, _ => false).Length != 0 ||
                PhoneWorkspaceGroups.DefaultEngines(phone, ownRoot, [devin with { Enabled = false }], true, _ => false, _ => true).Length != 0)
                throw new InvalidOperationException("Only an enabled, available Devin desktop should join phone defaults.");
            string[] WithControlOff(ManagedAgent agent) =>
                PhoneWorkspaceGroups.DefaultEngines(controlled, ownRoot, [agent], true, _ => true, _ => true);
            if (!WithControlOff(worker).SequenceEqual(["codex"]) ||
                WithControlOff(worker with { BackendStoreId = "other" }).Length != 0 ||
                WithControlOff(worker with { Project = Path.Combine(root, "XAGT", b) }).Length != 0 ||
                WithControlOff(worker with { Enabled = false }).Length != 0 ||
                PhoneWorkspaceGroups.RemoteEngines(controlled, restricted, true, a).Count != 0)
                throw new InvalidOperationException("Control off must preserve only the existing default binding.");

            if (!PhoneWorkspaceGroups.DefaultEngines(controlled, ownRoot, [worker], true, _ => false, _ => false)
                    .SequenceEqual(["codex"]) ||
                PhoneWorkspaceGroups.ReadOnlyDefault(controlled, ownRoot, worker) != new LaunchScope("store-a", a, "codex") ||
                PhoneWorkspaceGroups.ReadOnlyDefault(controlled, ownRoot, worker with { BackendStoreId = "other" }) != null)
                throw new InvalidOperationException("A cold read-only binding was lost or changed stores.");
            var (ready, keys) = PhoneWorkspaceGroups.RegisterDefaults(["claude", "codex", "grok"],
                engine => engine == "codex" ? throw new IOException() : "worker-" + engine);
            if (!ready.SequenceEqual(["claude", "grok"]) || !keys.SequenceEqual(["worker-claude", "worker-grok"]))
                throw new InvalidOperationException("An unavailable Agent broke unrelated phone routes.");

            var store = new PhoneWorkspaceGroups(root);
            store.SetPcWorkspace("a", "codex", work, "Demo", true);
            store.SetPcWorkspace("a", "codex", folder, "Projects", true);
            store.SetPcWorkspace("b", "claude", work, "Demo", true);
            var choices = new PhoneWorkspaceGroups(root).Groups;
            if (choices.Length != 3 || choices.Any(g => g.Ids().Count != 0 || g.Grants.Length != 0) ||
                choices.Count(g => g.Device == "a" && g.PcEngine == "codex") != 2 ||
                store.Policies.Count != 0)
                throw new InvalidOperationException("Choosing a PC workspace changed execution or search grants.");
            var used = choices.Single(g => g.Device == "a" && g.Paths.Single() == work);
            store.Replace("a", used.GroupId, used with { Prepared = new() { [work] = ["codex"] } });
            store.SetPcWorkspace("a", "codex", work, "Demo", false);
            store.SetPcWorkspace("a", "codex", folder, "Projects", false);
            var remaining = store.Groups.Single(g => g.Device == "a");
            if (!remaining.Hidden || !remaining.PreparedFor(work).SequenceEqual(["codex"]) ||
                store.Groups.Single(g => g.Device == "b").Hidden)
                throw new InvalidOperationException("Hiding a choice lost history or affected another phone.");
            store.SetPcWorkspace("a", "codex", work, "Demo", true);
            if (store.Groups.Single(g => g.Device == "a").Hidden)
                throw new InvalidOperationException("Rechecking a workspace failed.");

            var group = new PhoneWorkspaceGroups.Group("a", "dir:test", "Demo", [work], [], [], [],
                Delegated: true, Operation: "organize", Prepared: new() { [work] = ["codex"] });
            store.Save([group, group with { Device = "b" }], [a, b]);
            var system = new PhoneWorkspaceGroups.Root(Path.Combine(root, "XAGT", a), ["codex"], true, true, []);
            store.SaveRoots(new() { ["a"] = [system] });
            if (LinkHost.UpdatePhoneDirectory(store, "a", new() { ["path"] = system.Path, ["remove"] = true }).Ok ||
                LinkHost.UpdatePhoneDirectory(store, "a", new() { ["path"] = system.Path, ["edit"] = true }).Ok)
                throw new InvalidOperationException("Default workspace was editable.");
            if (!LinkHost.UpdatePhoneDirectory(store, "a", new()
                {
                    ["path"] = folder, ["queryOnly"] = true, ["create"] = true,
                    ["engines"] = new JsonArray("codex"), ["remark"] = "Work"
                }).Ok || !LinkHost.UpdatePhoneDirectory(store, "a", new()
                {
                    ["path"] = folder, ["edit"] = true, ["remark"] = "  Demo  ", ["exclude"] = "archive，demo/hidden"
                }).Ok) throw new InvalidOperationException("Failed to save phone search folders.");
            var savedRoot = store.Policies["a"].Single(r => !r.System);
            if (!savedRoot.QueryOnly || savedRoot.Engines.Length != 0 || savedRoot.Create ||
                savedRoot.Remark != "Demo" || !savedRoot.Exclude.SequenceEqual(query.Exclude))
                throw new InvalidOperationException("Editing search metadata changed the directory policy.");
            var other = phone.DeepClone().AsObject();
            other["deviceGrantId"] = "b";
            other["launchScopes"] = new JsonArray(new JsonObject { ["projectId"] = b, ["engineId"] = "codex" });
            other["controlDisabledEngines"] = new JsonArray("codex");
            var id = PhoneWorkspaceGroups.WorkspaceId("codex", work);
            if (!store.PreparedProjectIds("a", phone).SetEquals([id]) ||
                store.PreparedProjectIds("b", other).Count > 0 || store.Policies.ContainsKey("b"))
                throw new InvalidOperationException("A shared project leaked a disabled engine or a search root.");
            if (!LinkHost.UpdatePhoneDirectory(store, "a", new() { ["path"] = folder, ["remove"] = true }).Ok)
                throw new InvalidOperationException("Could not remove the search folder.");
            var saved = new PhoneWorkspaceGroups(root);
            if (saved.Groups.Length != 2 || !saved.PreparedProjectIds("a", phone).SetEquals([id]) ||
                saved.Policies["a"] is not [{ System: true }] || !Directory.Exists(work))
                throw new InvalidOperationException("Removing a search root changed saved projects or files.");
            foreach (var field in new[] { "grantActive", "botWorkspaceSelection" })
            {
                var denied = phone.DeepClone().AsObject();
                denied[field] = field != "grantActive";
                if (saved.PreparedProjectIds("a", denied).Count > 0)
                    throw new InvalidOperationException("An ineligible phone retained its prepared scope.");
            }
        }
        finally { Directory.Delete(root, recursive: true); }
    }

    private static void PreparedGroupIdentity()
    {
        if (PhoneWorkspaceGroups.WorkspaceId("codex", @"C:\work") != "workspace-27a117cd2c")
            throw new InvalidOperationException("Workspace route id does not match the shared hash contract.");
        var path = @"C:\projects\demo";
        var prepared = new Dictionary<string, string[]> { [path] = ["claude", "codex"] };
        var group = new PhoneWorkspaceGroups.Group("device", "group", "Demo", [path], [], [], [],
            true, "request-1", "organize", prepared);
        if (!group.IsOrganize || group.Kind != "organize" ||
            !group.PreparedFor(path.ToUpperInvariant()).SequenceEqual(["claude", "codex"]) ||
            group.Registered().Count() != 2 ||
            group.Ids().Count != 2 ||
            !group.Ids().Contains(PhoneWorkspaceGroups.WorkspaceId("codex", path)) ||
            !group.Ids().Contains(PhoneWorkspaceGroups.WorkspaceId("claude", path)))
            throw new InvalidOperationException("Organized group route identity is invalid.");
        var legacy = new PhoneWorkspaceGroups.Group("device", "legacy", "Legacy", [path], ["codex"], [], []);
        if (legacy.IsOrganize || legacy.Kind != "save" ||
            !legacy.Ids().SetEquals([PhoneWorkspaceGroups.WorkspaceId("codex", path)]))
            throw new InvalidOperationException("Legacy group identity is invalid.");

        var device = JsonNode.Parse("""
            {"state":"ACTIVE","grantActive":true,"actions":["LAUNCH","CONTROL","INTERACT"],
             "launchScopes":[
               {"backendStoreId":"store","projectId":"public","engineId":"codex"},
               {"backendStoreId":"store","projectId":"blocked","engineId":"claude"}
             ],
             "controlDisabledEngines":["claude"]}
            """)!.AsObject();
        var engines = PhoneWorkspaceGroups.RemoteEngines(device,
            new HashSet<string>(StringComparer.Ordinal) { "blocked" });
        if (!engines.SetEquals(["codex"]))
            throw new InvalidOperationException("Remote engine projection ignored restricted or disabled engines.");
    }

    private static void HistoryRestoration()
    {
        var path = @"C:\projects\demo";
        var otherPath = @"C:\projects\other";
        var codex = PhoneWorkspaceGroups.WorkspaceId("codex", path);
        var claude = PhoneWorkspaceGroups.WorkspaceId("claude", path);
        var grok = PhoneWorkspaceGroups.WorkspaceId("grok", path);
        var acp = PhoneWorkspaceGroups.WorkspaceId("acp-test", path);
        var otherClaude = PhoneWorkspaceGroups.WorkspaceId("claude", otherPath);
        var restricted = new HashSet<string>(StringComparer.Ordinal)
        {
            codex, claude, grok, acp, otherClaude,
        };
        var history = new Dictionary<string, string[]>(StringComparer.Ordinal)
        {
            ["codex"] = [codex],
            ["claude"] = [claude],
            ["grok"] = [grok],
            ["acp-test"] = [PhoneWorkspaceGroups.WorkspaceId("acp-test", otherPath)],
        };
        var groups = new PhoneWorkspaceGroups.Group[]
        {
            new("phone", "g1", "Demo", [path], [], [], [], true, "r1", "organize",
                new Dictionary<string, string[]> { [path] = ["claude"] }),
            new("phone", "g2", "Other", [otherPath], [], [], [], true, "r2", "organize",
                new Dictionary<string, string[]> { [otherPath] = ["codex"] }),
            new("phone", "legacy", "Legacy", [path], ["codex"], [], [], false, "r3", "save"),
            new("phone", "unconfigured", "Unconfigured", [otherPath], [], [], [], true, "r4", "organize",
                new Dictionary<string, string[]>()),
            new("other-phone", "remote", "Remote", [path], [], [], [], true, "r5", "organize",
                new Dictionary<string, string[]>()),
        };
        var valid = new List<(string Engine, string Path)>();
        var changed = PhoneWorkspaceGroups.Group.RestoreHistory(groups, restricted, "phone", history,
            new HashSet<string>(StringComparer.Ordinal) { "codex", "claude", "grok", "acp-test" },
            (engine, candidate) =>
            {
                valid.Add((engine, candidate));
                return engine != "grok";
            }, out var updated);
        var demo = updated.Single(group => group.GroupId == "g1");
        var other = updated.Single(group => group.GroupId == "g2");
        if (!changed || !demo.PreparedFor(path).SequenceEqual(["claude", "codex"]) ||
            !other.PreparedFor(otherPath).SequenceEqual(["codex"]) ||
            updated.Single(group => group.GroupId == "unconfigured").PreparedFor(otherPath).Length != 0 ||
            updated.Single(group => group.GroupId == "remote").PreparedFor(path).Length != 0 ||
            !valid.Contains(("grok", path)) || valid.Any(call => call.Engine == "acp-test"))
            throw new InvalidOperationException("Workspace history restore rules diverged from Mac.");

        if (PhoneWorkspaceGroups.Group.RestoreHistory(updated, restricted, "phone", history,
                new HashSet<string>(StringComparer.Ordinal) { "codex", "claude", "grok", "acp-test" },
                (engine, _) => engine != "grok", out _))
            throw new InvalidOperationException("Workspace history restore was not idempotent.");
        if (PhoneWorkspaceGroups.Group.RestoreHistory(groups,
                restricted.Where(id => id != codex).ToHashSet(StringComparer.Ordinal), "phone", history,
                new HashSet<string>(StringComparer.Ordinal) { "codex" }, (_, _) => true, out _))
            throw new InvalidOperationException("Workspace history restore bypassed the restricted route set.");
    }
}
