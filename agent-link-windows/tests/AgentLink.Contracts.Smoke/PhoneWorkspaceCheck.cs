using System.Text.Json;
using System.Text.Json.Nodes;
using AgentLink;

internal static class PhoneWorkspaceCheck
{
    internal static void Run()
    {
        var devices = JsonNode.Parse("""
            [
              {"deviceGrantId":"a","state":"ACTIVE","grantRevision":"1","actions":["OBSERVE"],"resources":[]},
              {"deviceGrantId":"b","state":"ACTIVE","grantRevision":"2","actions":["OBSERVE"],"resources":[]}
            ]
            """)!.AsArray();
        var scope = new LaunchScope("store", "project", "codex");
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
}
