using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentLink;

// The desktop speaks in sessions. An attached native Pi workspace speaks in
// tasks. Keep its bearer, store guard and native command guards inside Link.
internal sealed class NativePiWorkbench(HttpClient client, string origin, string token,
    string store, string projectId, string project, string? configuredModel = null, string? funding = null)
{
    internal const string Prefix = "native-pi.";
    internal string Key { get; } = Prefix + Convert.ToHexStringLower(
        SHA256.HashData(Encoding.UTF8.GetBytes(store + "\n" + projectId)));
    internal object CatalogRow => new { key = Key, engine = "sage-pi", project, enabled = true, running = true };
    private bool legacyDirectory;
    internal async Task ReserveModelChange(CancellationToken ct)
    {
        var id = Guid.NewGuid().ToString("N");
        var reply = await Call("/local/v1/update-reservation", ct, new JsonObject { ["operationId"] = id });
        if ((string?)reply["state"] != "held" || (string?)reply["operationId"] != id || (string?)reply["storeId"] != store)
            throw new IOException("MODEL_OVERRIDE_REQUIRES_IDLE");
    }
    private static bool ValidId(string? id) => id is not null && Regex.IsMatch(id, @"\A[A-Za-z0-9._-]{1,128}\z");

    private async Task<JsonNode> Call(string route, CancellationToken ct, JsonObject? body = null,
        bool missingReceiptAllowed = false)
    {
        using var request = new HttpRequestMessage(body is null ? HttpMethod.Get : HttpMethod.Post,
            new Uri(new Uri(origin), route));
        request.Headers.Authorization = new("Bearer", token);
        request.Headers.Add("X-Worker-Local-Store", store);
        if (body is not null)
        {
            if (body["requestKey"]?.GetValue<string>() is { } key) request.Headers.Add("Idempotency-Key", key);
            request.Content = JsonContent.Create(body);
        }
        using var response = await client.SendAsync(request, ct);
        var data = JsonNode.Parse(await response.Content.ReadAsStringAsync(ct));
        if (!response.IsSuccessStatusCode)
        {
            var code = (string?)data?["code"];
            if (missingReceiptAllowed && code == "REQUEST_NOT_FOUND") return new JsonObject();
            throw new IOException(ValidId(code) ? code : $"HTTP {(int)response.StatusCode}");
        }
        return data ?? throw new IOException("LINK_PROTOCOL");
    }

    private async Task<JsonNode> Detail(string? taskId, CancellationToken ct)
    {
        if (!ValidId(taskId)) throw new IOException("INVALID_REQUEST");
        var task = await Call("/local/v1/tasks/" + taskId, ct);
        if ((string?)task["projectId"] != projectId || (string?)task["engineId"] != "sage-pi"
            || (string?)task["taskId"] != taskId) throw new IOException("SESSION_NOT_FOUND");
        return task;
    }

    internal async Task<JsonNode> Handle(LinkRequest request, CancellationToken ct)
    {
        var args = request.Args;
        var session = (string?)args?["sessionId"];
        switch (request.Operation)
        {
            case "agentWorkbenchCapabilities":
                return new JsonObject { ["sharedSessions"] = true, ["models"] = new JsonArray(),
                    ["controls"] = true, ["review"] = false, ["taskSharing"] = true,
                    ["configuredModel"] = configuredModel, ["funding"] = funding };
            case "agentWorkbenchRun":
                if (args?["taskId"] is { } pinned && (string?)pinned != session) throw new IOException("SESSION_NOT_FOUND");
                return await Run(session, (string?)args?["inputId"], ct);
            case "agentWorkbenchAction":
                return await Respond(session, args!, ct);
            case "agentSessionList":
                var rows = new JsonArray();
                JsonArray? waiting = null;
                string? cursor = null;
                do
                {
                    var page = await DirectoryPage(cursor, ct);
                    waiting ??= page["pendingTasks"] as JsonArray;
                    foreach (var row in page["items"]!.AsArray())
                    {
                        if ((string?)row?["engineId"] != "sage-pi" || (string?)row["projectId"] != projectId) continue;
                        var taskId = (string?)row["taskId"];
                        if (!ValidId(taskId)) throw new IOException("LINK_PROTOCOL");
                        var state = (string?)row["state"];
                        rows.Add(new JsonObject { ["id"] = taskId, ["taskId"] = taskId, ["title"] = (string?)row["title"] ?? taskId,
                            ["at"] = (string?)row["createdAt"], ["runState"] = (bool?)row["hasPendingInput"] == true ? "WAITING_INPUT" : state,
                            ["live"] = Active(state), ["paused"] = state == "PAUSED" });
                        if (rows.Count == 30) break;
                    }
                    cursor = (string?)page["nextCursor"];
                } while (cursor is not null && rows.Count < 30);
                foreach (var row in waiting?.OfType<JsonObject>() ?? [])
                {
                    var id = (string?)row["taskId"];
                    if ((string?)row["engineId"] != "sage-pi" || (string?)row["projectId"] != projectId || !ValidId(id)
                        || rows.Any(item => (string?)item?["id"] == id)) continue;
                    rows.Add(new JsonObject { ["id"] = id, ["taskId"] = id, ["title"] = (string?)row["title"] ?? id,
                        ["at"] = (string?)row["createdAt"], ["runState"] = "WAITING_INPUT", ["live"] = true });
                }
                return new JsonObject { ["items"] = rows };
            case "agentSessionTranscript":
                var detail = await Detail(session, ct);
                var before = (string?)args?["before"];
                var after = (string?)args?["after"];
                // Worker sequence numbers start at zero. The desktop reserves zero
                // as its empty cursor and uses exclusive bounds in both directions.
                var query = after is not null ? "cursor=" + Cursor(after, 0) :
                    "before=" + (before is null ? "9007199254740991" : (Cursor(before, 1) - 1).ToString());
                var pageData = await Call($"/local/v1/tasks/{session}/messages?limit=20&{query}", ct);
                var messages = new JsonArray();
                string? earlier = null;
                var bytes = 0;
                var items = pageData["items"]!.AsArray();
                // Preserve the edge nearest the requested cursor. The owner pipe
                // allows 128 KiB including its envelope and escaped Unicode.
                foreach (var message in after is null ? items.Reverse() : items.AsEnumerable())
                {
                    var seq = (long)message!["seq"]!;
                    var id = (seq + 1).ToString();
                    var text = (string?)message["text"] ?? "";
                    var row = new JsonObject { ["id"] = id, ["kind"] = "message",
                        ["role"] = (string?)message["role"], ["text"] = text };
                    var size = Encoding.UTF8.GetByteCount(row.ToJsonString(LinkProtocol.Json));
                    if (size + bytes > 120000)
                    {
                        if (messages.Count > 0) break;
                        var length = Math.Min(text.Length, 19000);
                        if (length > 0 && char.IsHighSurrogate(text[length - 1])) length--;
                        row["text"] = text[..length];
                        row["truncated"] = true;
                    }
                    if (after is null) { messages.Insert(0, row); earlier = seq > 0 ? id : null; }
                    else messages.Add(row);
                    bytes += size;
                }
                // The preview and durable rows come from the same Worker snapshot.
                var preview = pageData["livePreview"];
                var reached = after is not null ? Cursor(after, 0) : 0;
                if (messages.LastOrDefault()?["id"] is { } last) reached = Cursor((string?)last ?? "", 1);
                if (before is null && preview is JsonObject tail && (long?)tail["afterMessages"] == reached)
                {
                    var row = new JsonObject { ["id"] = "live", ["kind"] = "live", ["role"] = "assistant",
                        ["text"] = (string?)tail["text"], ["seq"] = (long?)tail["seq"], ["done"] = false,
                        ["truncated"] = (bool?)tail["truncated"] == true };
                    if (bytes + Encoding.UTF8.GetByteCount(row.ToJsonString(LinkProtocol.Json)) < 120000) messages.Add(row);
                }
                return new JsonObject { ["schemaVersion"] = "worker-vendor-transcript/1", ["sessionId"] = session,
                    ["items"] = messages, ["before"] = earlier, ["live"] = Active((string?)detail["state"]),
                    ["actualModel"] = (string?)detail["actualModel"], ["configuredModel"] = (string?)detail["configuredModel"],
                    ["funding"] = (string?)detail["modelBinding"]?["funding"],
                    ["previewEnded"] = before is null && pageData is JsonObject doc && doc.ContainsKey("livePreview") && preview is null };
            case "agentSessionSend":
                return await Send(session, args, ct);
            default:
                throw new IOException("LINK_UNSUPPORTED");
        }
    }

    private static long Cursor(string value, long min) =>
        long.TryParse(value, System.Globalization.NumberStyles.None, null, out var number)
        && number >= min && number <= 9007199254740991 ? number : throw new IOException("INVALID_REQUEST");

    private static bool Active(string? state) => state is "QUEUED" or "PREPARING" or "RUNNING" or "WAITING_INPUT";

    private async Task<JsonNode> DirectoryPage(string? cursor, CancellationToken ct)
    {
        var query = "?limit=50" + (cursor is null ? "" : "&cursor=" + Uri.EscapeDataString(cursor));
        if (!legacyDirectory)
        {
            try { return await Call("/local/v1/workbench-sessions" + query + "&projectId=" + Uri.EscapeDataString(projectId), ct); }
            catch (IOException e) when (e.Message == "FIXED_LOCAL_ROUTE_REQUIRED") { legacyDirectory = true; }
        }
        return await Call("/local/v1/tasks" + query, ct);
    }

    private async Task<JsonNode> Run(string? session, string? inputId, CancellationToken ct)
    {
        var task = await Detail(session, ct);
        var inputs = await Call($"/local/v1/tasks/{session}/input-requests", ct);
        var requests = new JsonArray();
        var history = new JsonArray();
        var bytes = 0;
        // Prioritize the selected original even when this task has many older turns.
        foreach (var q in inputs["items"]!.AsArray().OfType<JsonObject>().Reverse()
            .OrderByDescending(q => inputId != null && (string?)q["inputRequestId"] == inputId)
            .ThenByDescending(q => (string?)q["state"] == "PENDING"))
        {
            var id = (string?)q["inputRequestId"];
            if (!ValidId(id) || q["generation"] is null || q["targetCommandId"] is null) continue;
            var state = (string?)q["state"];
            var current = (string?)q["generation"] == (string?)task["generation"]
                && (string?)q["targetCommandId"] == (string?)task["currentCommandId"]
                && (string?)q["nativeTurnId"] == (string?)task["nativeTurnId"]
                && (string?)q["nativeSessionId"] == (string?)task["nativeSessionId"];
            if (state == "PENDING" && !current) state = "EXPIRED";
            var row = new JsonObject { ["id"] = id, ["method"] = (string?)q["method"],
                ["title"] = (string?)q["title"], ["options"] = q["options"]?.DeepClone(),
                ["createdAt"] = (string?)q["createdAt"], ["generation"] = (string?)q["generation"],
                ["commandId"] = (string?)q["targetCommandId"], ["state"] = state,
                ["answer"] = state == "ANSWERED" ? q["answer"]?.DeepClone() : null, ["respondedAt"] = (string?)q["respondedAt"] };
            var size = Encoding.UTF8.GetByteCount(row.ToJsonString(LinkProtocol.Json));
            if (bytes + size > 118000) continue;
            bytes += size;
            (state == "PENDING" ? requests : history).Add(row);
        }
        return new JsonObject { ["sessionId"] = session, ["run"] = new JsonObject {
            ["taskId"] = session, ["commandId"] = (string?)task["currentCommandId"], ["generation"] = (string?)task["generation"],
            ["state"] = (string?)task["state"], ["stop"] = false, ["requests"] = requests, ["history"] = history } };
    }

    internal async Task<JsonNode> ApprovalPhones(JsonNode args,
        Func<HttpMethod, string, object?, CancellationToken, Task<JsonNode?>> owner, CancellationToken ct)
    {
        var session = (string?)args["sessionId"];
        var input = (string?)args["inputId"];
        if (!ValidId(input) || session != (string?)args["taskId"]) throw new IOException("INVALID_REQUEST");
        var run = (await Run(session, input, ct))["run"]!;
        if ((string?)run["generation"] != (string?)args["generation"] ||
            (string?)run["commandId"] != (string?)args["commandId"] ||
            !run["requests"]!.AsArray().Any(q => (string?)q?["id"] == input))
            throw new IOException("NATIVE_TARGET_CHANGED");

        var devices = await owner(HttpMethod.Get, "devices", null, ct) as JsonArray ?? throw new IOException("LINK_PROTOCOL");
        var result = new JsonArray();
        var selected = (string?)args["deviceId"];
        foreach (var device in devices.OfType<JsonObject>())
        {
            var id = (string?)device["deviceGrantId"];
            if (!ValidId(id) || (bool?)device["grantActive"] != true ||
                device["resources"] is not JsonArray resources || device["actions"] is not JsonArray actions) continue;
            var resource = resources.FirstOrDefault(r => (string?)r?["kind"] == "WORKER_LOCAL" &&
                (string?)r["backendStoreId"] == store && (string?)r["taskId"] == session);
            var capable = actions.Any(x => (string?)x == "APPROVE") && actions.Any(x => (string?)x == "OBSERVE");
            if (selected == id)
            {
                var enabled = (bool?)args["enabled"] ?? throw new IOException("INVALID_REQUEST");
                if (enabled && !capable) throw new IOException("DEVICE_SCOPE_DENIED");
                if ((resource is not null) == enabled) return JsonValue.Create(true)!;
                if ((string?)device["grantRevision"] != (string?)args["revision"]) throw new IOException("GRANT_REVISION_CONFLICT");
                if (enabled) resources.Add(new JsonObject { ["kind"] = "WORKER_LOCAL", ["backendStoreId"] = store, ["taskId"] = session });
                else resources.Remove(resource);
                await owner(HttpMethod.Put, $"devices/{Uri.EscapeDataString(id!)}/scope", new {
                    requestId = Guid.NewGuid().ToString("N"), expectedGrantRevision = (string?)device["grantRevision"],
                    resources, launchScopes = device["launchScopes"], actions
                }, ct);
                return JsonValue.Create(true)!;
            }
            result.Add(new JsonObject { ["id"] = id, ["label"] = (string?)device["label"] ?? id,
                ["revision"] = (string?)device["grantRevision"], ["shared"] = resource is not null,
                ["capable"] = capable, ["actions"] = actions.DeepClone() });
        }
        if (selected is not null) throw new IOException("DEVICE_SCOPE_DENIED");
        return result;
    }

    private async Task<JsonNode> Respond(string? session, JsonNode args, CancellationToken ct)
    {
        var input = (string?)args["inputId"];
        var key = (string?)args["requestKey"];
        var answer = (string?)args["answer"];
        if ((string?)args["kind"] != "respond" || (string?)args["taskId"] != session || !ValidId(key)
            || !ValidId(input) || string.IsNullOrWhiteSpace(answer) || answer.Length > 4096) throw new IOException("INVALID_REQUEST");
        await Detail(session, ct);
        var inputs = await Call($"/local/v1/tasks/{session}/input-requests", ct);
        var q = inputs["items"]!.AsArray().FirstOrDefault(q => (string?)q?["inputRequestId"] == input);
        if (q is null || (string?)q["generation"] != (string?)args["generation"]
            || (string?)q["targetCommandId"] != (string?)args["commandId"]) throw new IOException("NATIVE_TARGET_CHANGED");
        var value = (string?)q["method"] switch {
            "confirm" when answer is "yes" or "no" => JsonValue.Create(answer == "yes"),
            "select" when q["options"]!.AsArray().Any(o => (string?)o == answer) => JsonValue.Create(answer),
            "input" => JsonValue.Create(answer),
            _ => throw new IOException("INVALID_REQUEST")
        };
        var receipt = await Call($"/local/v1/tasks/{session}/input-requests/{input}/responses", ct,
            new JsonObject { ["requestKey"] = key, ["response"] = new JsonObject { ["value"] = value },
                ["generation"] = (string?)q["generation"], ["nativeSessionId"] = (string?)q["nativeSessionId"],
                ["nativeTurnId"] = (string?)q["nativeTurnId"], ["targetCommandId"] = (string?)q["targetCommandId"] });
        if ((string?)receipt["taskId"] != session || (string?)receipt["requestKey"] != key
            || (string?)receipt["request"]?["inputRequestId"] != input || (string?)receipt["kind"] != "INPUT_RESPONSE")
            throw new IOException("LINK_PROTOCOL");
        return new JsonObject { ["taskId"] = session, ["requestKey"] = key, ["inputRequestId"] = input, ["state"] = "ACKNOWLEDGED" };
    }

    private async Task<JsonNode> Send(string? session, JsonNode? args, CancellationToken ct)
    {
        var text = (string?)args?["text"];
        var key = (string?)args?["requestKey"];
        if (!ValidId(key) || string.IsNullOrWhiteSpace(text) || Encoding.UTF8.GetByteCount(text) > 16384)
            throw new IOException("INVALID_REQUEST");
        var task = session is null ? null : await Detail(session, ct);
        // Look up the original receipt before obtaining fresh launch/turn guards.
        // A retry after an accepted send must never start another turn.
        var receipt = await Call("/worker-host/v1/operations/lookup", ct,
            new JsonObject { ["requestKey"] = key }, missingReceiptAllowed: true);
        if (receipt["request"] is { } original)
        {
            var matches = session is null
                ? (string?)original["projectId"] == projectId && (string?)original["engineId"] == "sage-pi" && (string?)original["instruction"] == text
                : (string?)receipt["taskId"] == session && (string?)original["kind"] == "NATIVE_FOLLOW_UP" && (string?)original["content"] == text;
            if (!matches) throw new IOException("IDEMPOTENCY_CONFLICT");
            return new JsonObject { ["taskId"] = (string?)receipt["taskId"] };
        }
        JsonNode accepted;
        if (task is null)
        {
            var body = new JsonObject { ["engineId"] = "sage-pi", ["projectId"] = projectId };
            var preflight = await Call("/local/v1/task-preflights", ct, body);
            body["optionsRevision"] = (string?)preflight["optionsRevision"];
            body["requestKey"] = key;
            body["instruction"] = text;
            accepted = await Call("/local/v1/tasks", ct, body);
        }
        else
        {
            accepted = await Call($"/local/v1/tasks/{session}/messages", ct, new JsonObject {
                ["requestKey"] = key, ["kind"] = "NATIVE_FOLLOW_UP", ["content"] = text,
                ["generation"] = (string?)task["generation"], ["nativeSessionId"] = (string?)task["nativeSessionId"],
                ["targetCommandId"] = (string?)task["currentCommandId"] });
        }
        return new JsonObject { ["taskId"] = (string?)accepted["taskId"] };
    }
}
