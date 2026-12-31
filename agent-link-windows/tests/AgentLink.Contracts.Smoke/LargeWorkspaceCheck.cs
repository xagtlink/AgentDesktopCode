using System.IO.Pipes;
using System.Text.Json;
using System.Text.Json.Nodes;
using AgentLink;

internal static class LargeWorkspaceCheck
{
    internal static async Task RunAsync()
    {
        var root = Directory.CreateTempSubdirectory("link-large-");
        Environment.SetEnvironmentVariable("AGENT_LINK_WINDOWS_STATE", root.FullName);
        try
        {
            if (LinkProtocol.Root != root.FullName) throw new InvalidOperationException("State not isolated.");
            var scopes = Enumerable.Range(0, 500)
                .Select(i => new LaunchScope($"store-{i}", $"project-{i}", "claude-desktop")).ToArray();
            var devices = JsonNode.Parse("""
                [
                  {"deviceGrantId":"a","state":"ACTIVE","grantRevision":"1","actions":["OBSERVE"],"resources":[]},
                  {"deviceGrantId":"b","state":"ACTIVE","grantRevision":"2","actions":["OBSERVE"],"resources":[]}
                ]
                """)!.AsArray();
            var access = new WorkspaceAccess();
            foreach (var scope in scopes.Take(101)) access.Set(scope, true, devices);
            var selected = new WorkspaceAccess().Read(devices);
            if (!selected.SetEquals(scopes.Take(101))) throw new InvalidOperationException("Selection lost on restart.");

            var changes = DeviceScopeSync.Changes(selected, scopes.ToHashSet(), devices,
                id => id == "a" ? [scopes[^1]] : [], new HashSet<string> { scopes[^1].ProjectId }).ToArray();
            if (changes.Length != 2) throw new InvalidOperationException("Missing phone update.");
            foreach (var (id, body) in changes)
            {
                var grants = JsonSerializer.SerializeToNode(body, LinkProtocol.Json)!["launchScopes"]!
                    .Deserialize<HashSet<LaunchScope>>(LinkProtocol.Json)!;
                if (!grants.SetEquals(id == "a" ? selected.Append(scopes[^1]) : selected))
                    throw new InvalidOperationException("Cross-phone launch grant.");
            }

            var rows = JsonSerializer.SerializeToNode(scopes.Select((scope, i) =>
                new ManagedAgent($"agent-{i}", scope.EngineId, Path.Combine(root.FullName, scope.ProjectId),
                    null, null, false, true, true, $"managed-agent-{i}", null, null, null, null,
                    BackendStoreId: scope.BackendStoreId)), LinkProtocol.Json);
            var reply = new LinkReply(true, Data: rows);
            if (JsonSerializer.SerializeToUtf8Bytes(reply, LinkProtocol.Json).Length <= 128 * 1024)
                throw new InvalidOperationException("Fixture must cross the small frame limit.");
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            var token = timeout.Token;
            foreach (var operation in new[] { "managedAgents", "agents", "workspaceAccess", "status" })
            {
                await using var pipe = new NamedPipeServerStream(LinkProtocol.Pipe, PipeDirection.InOut, 1,
                    PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                var call = LinkProtocol.CallAsync(new(operation), token);
                await pipe.WaitForConnectionAsync(token);
                var request = await LinkProtocol.ReadAsync<LinkRequest>(pipe, token);
                await LinkProtocol.WriteReplyAsync(pipe, request.Operation, reply, token);
                var result = await call;
                if (operation == "status" ? result.Ok || result.Data != null :
                    !result.Ok || !JsonNode.DeepEquals(result.Data, rows))
                    throw new InvalidOperationException($"Invalid large reply for {operation}.");
            }

            using var invalid = new MemoryStream(BitConverter.GetBytes(128 * 1024 + 1));
            try
            {
                await LinkProtocol.ReadAsync<LinkRequest>(invalid, token);
                throw new InvalidOperationException("Oversized request was accepted.");
            }
            catch (InvalidDataException) { }
        }
        finally { root.Delete(true); }
    }
}
