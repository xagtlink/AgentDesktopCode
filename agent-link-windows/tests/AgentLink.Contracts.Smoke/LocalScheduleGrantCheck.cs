using System.Text.Json;
using System.Text.Json.Nodes;
using AgentLink;

internal static class LocalScheduleGrantCheck
{
    internal static async Task RunAsync()
    {
        const string route = "devices/phone-a/local-schedule-grant";
        var devices = JsonNode.Parse("""
            [
              {"deviceGrantId":"phone-b","state":"ACTIVE","actions":["LAUNCH"],"launchScopes":[
                {"backendStoreId":"worker-other","projectId":"private","engineId":"codex"}]},
              {"deviceGrantId":"phone-a","state":"ACTIVE","actions":["LAUNCH"],"launchScopes":[
                {"backendStoreId":"worker-a","projectId":"work","engineId":"codex"},
                {"backendStoreId":"worker-a","projectId":"mac","engineId":"macos"}]},
              {"deviceGrantId":"revoked","state":"REVOKED","actions":["LAUNCH"],"launchScopes":[]}
            ]
            """);
        var grant = JsonNode.Parse("""{"revision":7,"launchScopes":[],"followWorkspaces":true}""");
        var calls = new List<(HttpMethod Method, string Route, object? Body)>();
        Task<JsonNode?> Owner(HttpMethod method, string path, object? body, CancellationToken _)
        {
            calls.Add((method, path, body));
            return Task.FromResult(path switch
            {
                "devices" when method == HttpMethod.Get => devices,
                route => grant,
                _ => throw new InvalidOperationException("Wrong owner endpoint."),
            });
        }

        var result = await LocalScheduleGrantRequests.HandleAsync(new("localScheduleGrant", "phone-a"),
            Owner, CancellationToken.None);
        if (!result.Ok || result.Data?["revision"]?.GetValue<long>() != 7 ||
            result.Data["followWorkspaces"]?.GetValue<bool>() != true ||
            result.Data["allowedLaunchScopes"] is not JsonArray { Count: 1 } options ||
            options[0]?["backendStoreId"]?.GetValue<string>() != "worker-a" ||
            calls.Count != 2 || calls[1] != (HttpMethod.Get, route, null))
            throw new InvalidOperationException("Expected only this phone's native launch scope and current revision.");

        calls.Clear();
        var denied = await LocalScheduleGrantRequests.HandleAsync(new("localScheduleGrant", "revoked"),
            Owner, CancellationToken.None);
        if (denied.Ok || denied.Error != "DEVICE_UNAVAILABLE" || calls.Count != 1)
            throw new InvalidOperationException("A revoked pairing must not open a grant editor.");

        calls.Clear();
        var clear = new JsonObject { ["expectedRevision"] = 7, ["launchScopes"] = new JsonArray() };
        var invalid = await LocalScheduleGrantRequests.HandleAsync(new("setLocalScheduleGrant", "../phone-b", clear),
            Owner, CancellationToken.None);
        if (invalid.Ok || calls.Count != 0)
            throw new InvalidOperationException("Invalid pairing ID reached the owner service.");

        var saved = await LocalScheduleGrantRequests.HandleAsync(new("setLocalScheduleGrant", "phone-a", clear),
            Owner, CancellationToken.None);
        if (!saved.Ok || calls.Count != 1 || calls[0] != (HttpMethod.Put, route, clear))
            throw new InvalidOperationException("Withdrawal must send the original revision and only the selected pairing.");

        var targets = Enumerable.Range(0, LaunchScopes.MaxPerGrant)
            .Select(i => new LaunchScope("store-" + i.ToString("D32"), "project-" + i.ToString("D32"), "claude-desktop")).ToArray();
        var phone = devices![1]!.AsObject();
        phone["grantRevision"] = "42";
        phone["launchScopes"] = JsonSerializer.SerializeToNode(targets, LinkProtocol.Json);
        grant!["launchScopes"] = phone["launchScopes"]!.DeepClone();
        var summary = LinkProtocol.PhoneList(devices, true);
        if (summary.Count != 3 || summary[1]!["launchEngineIds"] is not JsonArray { Count: 1 } engines ||
            engines[0]!.GetValue<string>() != "claude-desktop" || summary[1]!["launchScopes"] != null ||
            LinkProtocol.PhoneList(devices, false)[1]!["launchScopes"] != null)
            throw new InvalidOperationException("List projection leaked scopes or omitted engines.");
        var large = await LocalScheduleGrantRequests.HandleAsync(new("localScheduleGrant", "phone-a"), Owner, default);
        if (large.Data?["allowedLaunchScopes"] is not JsonArray allowed || allowed.Count != targets.Length ||
            large.Data["launchScopes"] is not JsonArray selected || selected.Count != targets.Length)
            throw new InvalidOperationException("Truncated catalog.");
        using var stream = new MemoryStream();
        await LinkProtocol.WriteReplyAsync(stream, "localScheduleGrant", large, default);
        if (stream.Length <= 128 * 1024) throw new InvalidOperationException("Large grant reply rejected.");
        var args = new JsonObject
        {
            ["expectedRevision"] = 7, ["followWorkspaces"] = false,
            ["optionsVersion"] = large.Data["optionsVersion"]!.DeepClone(),
            ["selectedIndices"] = JsonSerializer.SerializeToNode(Enumerable.Range(0, targets.Length)),
        };
        var request = new LinkRequest("setLocalScheduleGrant", "phone-a", args);
        stream.SetLength(0);
        await LinkProtocol.WriteAsync(stream, request, default);
        stream.Position = 0;
        calls.Clear();
        var write = await LocalScheduleGrantRequests.HandleAsync(await LinkProtocol.ReadAsync<LinkRequest>(stream, default), Owner, default);
        if (!write.Ok || calls.Count != 2 || calls[1].Method != HttpMethod.Put || calls[1].Route != route ||
            calls[1].Body is not JsonObject put || put["expectedRevision"]?.GetValue<int>() != 7 ||
            put["expectedGrantRevision"]?.GetValue<string>() != "42" ||
            !JsonNode.DeepEquals(put["launchScopes"], phone["launchScopes"]))
            throw new InvalidOperationException("Grant replacement must be complete and atomic.");
        calls.Clear();
        foreach (var invalidIndices in new[] { "[0,0]", "[-1]", "[16384]", "[null]" })
        {
            args["selectedIndices"] = JsonNode.Parse(invalidIndices);
            if ((await LocalScheduleGrantRequests.HandleAsync(request, Owner, default)).Ok)
                throw new InvalidOperationException("Invalid selection accepted.");
        }
        args["selectedIndices"] = JsonNode.Parse("[0]");
        phone["grantRevision"] = "43";
        if ((await LocalScheduleGrantRequests.HandleAsync(request, Owner, default)).Error != "REVISION_CONFLICT")
            throw new InvalidOperationException("Stale grant accepted.");
        phone["grantRevision"] = "42";
        phone["launchScopes"]![0]!["projectId"] = "replaced";
        if ((await LocalScheduleGrantRequests.HandleAsync(request, Owner, default)).Error != "REVISION_CONFLICT" ||
            calls.Any(call => call.Method == HttpMethod.Put))
            throw new InvalidOperationException("Changed selection reached the owner service.");
    }
}
