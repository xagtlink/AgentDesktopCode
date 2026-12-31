using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

internal static class LocalScheduleGrantRequests
{
    internal static async Task<LinkReply> HandleAsync(LinkRequest request,
        Func<HttpMethod, string, object?, CancellationToken, Task<JsonNode?>> owner,
        CancellationToken cancellation)
    {
        if (request.Id is not { Length: > 0 and < 129 } id || !char.IsAsciiLetterOrDigit(id[0]) ||
            id.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not '-' and not '_' and not '.'))
            return new(false, "INVALID_REQUEST");

        var route = $"devices/{id}/local-schedule-grant";
        var saving = request.Operation == "setLocalScheduleGrant";
        if (saving)
        {
            if (request.Args is not JsonObject body) return new(false, "INVALID_REQUEST");
            if (!body.ContainsKey("selectedIndices") && !body.ContainsKey("optionsVersion"))
                return new(true, Data: await owner(HttpMethod.Put, route, body, cancellation));
        }

        var devices = await owner(HttpMethod.Get, "devices", null, cancellation) as JsonArray;
        var device = devices?.OfType<JsonObject>().FirstOrDefault(row =>
            row["deviceGrantId"]?.GetValue<string>() == id);
        if (device is null || device["state"]?.GetValue<string>() != "ACTIVE" ||
            device["grantActive"]?.GetValue<bool>() == false)
            return new(false, "DEVICE_UNAVAILABLE");

        LaunchScope[] options = [];
        if (device["actions"] is JsonArray actions && actions.Any(action => action?.GetValue<string>() == "LAUNCH") &&
            device["launchScopes"] is JsonArray scopes)
        {
            options = (scopes.Deserialize<LaunchScope[]>(LinkProtocol.Json) ?? [])
                .Where(target => target.EngineId != "macos").Distinct().ToArray();
        }
        // Indices fit in the normal request frame even when all 16,384 entries
        // are selected. Bind them to this device and the exact ordered catalog.
        var version = Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(
            new { id, revision = device["grantRevision"], options }, LinkProtocol.Json)));
        if (saving)
        {
            var selection = request.Args!.AsObject();
            if (selection.Count != 4 || selection["optionsVersion"] is not JsonValue token ||
                !token.TryGetValue<string>(out var expected) ||
                selection["selectedIndices"] is not JsonArray indices ||
                selection["followWorkspaces"] is not JsonValue follow || !follow.TryGetValue<bool>(out var follows) ||
                !selection.ContainsKey("expectedRevision") || (follows && indices.Count != 0))
                return new(false, "INVALID_REQUEST");
            if (expected != version) return new(false, "REVISION_CONFLICT");
            if (indices.Count > options.Length) return new(false, "INVALID_REQUEST");
            var chosen = new List<LaunchScope>();
            var seen = new HashSet<int>();
            foreach (var item in indices)
            {
                if (item is not JsonValue value || !value.TryGetValue<int>(out var index) ||
                    index < 0 || index >= options.Length || !seen.Add(index)) return new(false, "INVALID_REQUEST");
                chosen.Add(options[index]);
            }
            var update = new JsonObject
            {
                ["expectedRevision"] = selection["expectedRevision"]?.DeepClone(),
                ["followWorkspaces"] = follows,
                ["launchScopes"] = JsonSerializer.SerializeToNode(chosen, LinkProtocol.Json),
            };
            if (device["grantRevision"] is { } grantRevision)
                update["expectedGrantRevision"] = grantRevision.DeepClone();
            return new(true, Data: await owner(HttpMethod.Put, route, update, cancellation));
        }

        if (await owner(HttpMethod.Get, route, null, cancellation) is not JsonObject grant ||
            grant["revision"] is not JsonValue revision || !revision.TryGetValue<long>(out var number) ||
            number < 0 || grant["launchScopes"] is not JsonArray selected)
            return new(false, "INVALID_RESPONSE");
        return new(true, Data: new JsonObject
        {
            ["revision"] = number,
            ["followWorkspaces"] = grant["followWorkspaces"]?.GetValue<bool>() ?? false,
            ["launchScopes"] = selected.DeepClone(),
            ["allowedLaunchScopes"] = JsonSerializer.SerializeToNode(options, LinkProtocol.Json),
            ["optionsVersion"] = version,
        });
    }
}
