using System.Text.Json;
using System.Text.Json.Nodes;
using AgentLink;

internal static class PhoneWorkspaceCheck
{
    internal static void Run()
    {
        ScopeIsolation();
        RestrictedScopeFiltering();
        DirectoryRules();
        PreparedGroupIdentity();
        HistoryRestoration();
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
            if (!PhoneWorkspaceGroups.Permits([queryOnly], nested, ["codex"]) ||
                PhoneWorkspaceGroups.Permits([queryOnly], nested, ["claude"]))
                throw new InvalidOperationException("Query-only directory permit rules diverged from Mac.");
            var browseOnly = queryOnly with { BrowseOnly = true };
            if (PhoneWorkspaceGroups.Permits([browseOnly], nested, ["codex"]))
                throw new InvalidOperationException("Browse-only directory was permitted for workspace use.");
            var excluded = queryOnly with { Exclude = ["secret"] };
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
