using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

internal static class DeviceScopeSync
{
    internal static IEnumerable<(string DeviceId, object Body)> Changes(IReadOnlySet<LaunchScope> selected,
        IReadOnlySet<LaunchScope> available, JsonArray? devices,
        Func<string, IEnumerable<LaunchScope>>? privateScopes = null,
        IReadOnlySet<string>? restricted = null)
    {
        if (devices is null) yield break;
        var blocked = restricted ?? new HashSet<string>();

        foreach (var device in devices.OfType<JsonObject>())
        {
            // Bot workspace grants have their own owner decision and must
            // never be replaced by the automatic phone catalog.
            if (!IsPhone(device) || Text(device, "deviceGrantId") is not { } id ||
                Text(device, "grantRevision") is not { } revision || device["resources"] is not JsonArray resources ||
                device["actions"] is not JsonArray currentActions) continue;
            var existing = device["launchScopes"]?.Deserialize<LaunchScope[]>(LinkProtocol.Json) ?? [];
            var wanted = selected.Where(scope => available.Contains(scope) && !blocked.Contains(scope.ProjectId)).ToHashSet();
            wanted.UnionWith(existing.Where(scope => selected.Contains(scope) && !blocked.Contains(scope.ProjectId)));
            if (privateScopes != null)
                wanted.UnionWith(privateScopes(id).Where(scope => available.Contains(scope) || existing.Contains(scope)));
            var actions = currentActions.Select(value => value!.GetValue<string>()).ToHashSet(StringComparer.Ordinal);
            var changed = wanted.Count > 0 ? actions.Add("LAUNCH") : actions.Remove("LAUNCH");
            if (!changed && wanted.SetEquals(existing)) continue;
            yield return (id, new
            {
                requestId = "scope-sync-" + Guid.NewGuid().ToString("N"),
                expectedGrantRevision = revision,
                resources,
                launchScopes = wanted,
                actions = actions.Order(StringComparer.Ordinal).ToArray(),
            });
        }
    }

    internal static bool IsPhone(JsonObject device) =>
        Text(device, "state") == "ACTIVE" && (bool?)device["grantActive"] != false &&
        (bool?)device["botWorkspaceSelection"] != true;

    private static string? Text(JsonObject row, string key) =>
        row[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
}
