using System.ComponentModel;
using System.Diagnostics;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentLink;

internal sealed partial class LinkHost
{
    private const string ChatGptLabel = "ChatGPT-";
    private static readonly string[] ChatGptCoreTools =
        ["xagt_list_targets", "xagt_list_sessions", "xagt_get_activity"];
    private readonly object chatGptGate = new();
    private readonly Dictionary<string, PairTicket> pairTickets = new(StringComparer.Ordinal);
    private readonly Dictionary<string, PairInvite> pairInvites = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim accountUsageGate = new(1, 1);
    private JsonNode? accountUsageCache;
    private DateTimeOffset accountUsageAt;

    private sealed class PairTicket : IDisposable
    {
        internal required RSA Key { get; init; }
        internal required DateTimeOffset ExpiresAt { get; init; }
        internal bool Used { get; set; }
        public void Dispose() => Key.Dispose();
    }

    private sealed record PairInvite(string Origin, string CertSha256, string SourceReaderId, string Token);

    private bool ChatGptReady => status.Ready && ports is not null;

    private async Task<LinkReply> AccountUsageAsync(LinkRequest request, CancellationToken cancellation)
    {
        if (!ChatGptReady) return new(false, "GATEWAY_UNAVAILABLE");
        var force = (bool?)request.Args?["force"] == true;
        await accountUsageGate.WaitAsync(cancellation);
        try
        {
            if (!force && accountUsageCache is not null &&
                DateTimeOffset.UtcNow - accountUsageAt < TimeSpan.FromSeconds(300))
                return new(true, Data: accountUsageCache.DeepClone());
            try
            {
                accountUsageCache = await OwnerAsync(HttpMethod.Get, "account-usage", null, cancellation);
                accountUsageAt = accountUsageCache?["reports"] is JsonArray reports &&
                    reports.OfType<JsonObject>().Any(r => (string?)r["report"]?["status"] != "available")
                    ? DateTimeOffset.UtcNow.AddSeconds(-270) : DateTimeOffset.UtcNow;
                return new(true, Data: accountUsageCache?.DeepClone());
            }
            catch
            {
                accountUsageCache = null;
                accountUsageAt = default;
                throw;
            }
        }
        finally { accountUsageGate.Release(); }
    }

    private async Task<LinkReply> ChatGptHandleAsync(LinkRequest request, CancellationToken cancellation)
    {
        if (!ChatGptReady) return new(false, "GATEWAY_UNAVAILABLE");
        try
        {
            return request.Operation switch
            {
                "chatGptReaders" => await ChatGptReadersAsync(cancellation),
                "chatGptChoices" => await ChatGptChoicesAsync(request, cancellation),
                "chatGptIssue" => await ChatGptIssueAsync(request, cancellation),
                "chatGptSnippet" => ChatGptSnippetReply(request),
                "chatGptTest" => await ChatGptTestAsync(request, cancellation),
                "chatGptRevoke" => await ChatGptRevokeAsync(request, cancellation),
                "chatGptPairTicket" => ChatGptPairTicketReply(),
                "chatGptPairOpen" => ChatGptPairOpen(request),
                "chatGptPairConfirm" => await ChatGptPairConfirmAsync(request, cancellation),
                "chatGptPeers" => await ChatGptPeersAsync(cancellation),
                "chatGptPeerRemove" => await ChatGptPeerRemoveAsync(request, cancellation),
                _ => new(false, "操作当前不可用"),
            };
        }
        catch (HttpRequestException error)
        {
            return new(false, error.Message switch
            {
                "SCOPE_DENIED" => "授权范围不一致或当前网关版本不支持精选分享。",
                "INVALID_REQUEST" => "请求内容无效，请刷新后重试。",
                _ => "操作失败，请检查 Link 连接状态与授权。",
            });
        }
        catch (JsonException) { return new(false, "网关返回的授权信息无效。"); }
        catch (CryptographicException) { return new(false, "邀请解密失败，请重新生成临时公钥。"); }
        catch (IOException error) { return new(false, error.Message); }
    }

    private async Task<LinkReply> ChatGptReadersAsync(CancellationToken cancellation)
    {
        var list = await OwnerAsync(HttpMethod.Get, "mcp-readers", null, cancellation);
        var items = new JsonArray();
        foreach (var row in (list?["items"] as JsonArray)?.OfType<JsonObject>() ?? [])
        {
            var name = row["name"]?.GetValue<string>() ?? "";
            if (!name.StartsWith(ChatGptLabel, StringComparison.Ordinal) ||
                row["sharePolicy"] is null || row["state"]?.GetValue<string>() != "ACTIVE") continue;
            var item = (JsonObject)row.DeepClone();
            item["key"] = name[ChatGptLabel.Length..];
            items.Add(item);
        }
        return new(true, Data: new JsonObject { ["items"] = items });
    }

    private async Task<LinkReply> ChatGptChoicesAsync(LinkRequest request, CancellationToken cancellation)
    {
        var query = request.Args?["query"]?.GetValue<string>() ?? "";
        if (query.Length > 160) return new(false, "搜索内容过长。");
        var result = await OwnerAsync(HttpMethod.Post, "mcp-reader-choices", new { query }, cancellation);
        var items = (result?["items"]?.DeepClone() as JsonArray) ?? [];
        var partial = result?["partial"]?.GetValue<bool>() == true;
        var peers = await OwnerAsync(HttpMethod.Get, "xagt-peers", null, cancellation);
        foreach (var peer in (peers?["items"] as JsonArray)?.OfType<JsonObject>() ?? [])
        {
            if (peer["sourceReaderId"] is null) continue;
            var name = peer["name"]?.GetValue<string>() ?? "";
            if (query.Length > 0 && !name.Contains(query, StringComparison.OrdinalIgnoreCase)) continue;
            items.Add(new JsonObject
            {
                ["peerId"] = peer["peerId"]?.DeepClone(),
                ["sourceReaderId"] = peer["sourceReaderId"]?.DeepClone(),
                ["name"] = name,
                ["origin"] = peer["origin"]?.DeepClone(),
                ["title"] = name,
                ["remote"] = true,
            });
        }
        return new(true, Data: new JsonObject
        {
            ["items"] = items,
            ["partial"] = partial,
            ["notice"] = partial ? "仅展示部分来源，可继续搜索。" : $"共 {items.Count} 个选项",
        });
    }

    private static string SessionField(JsonObject row, string key) =>
        row[key]?.GetValue<string>() ?? "";

    private async Task<LinkReply> ChatGptIssueAsync(LinkRequest request, CancellationToken cancellation)
    {
        if (request.Args is not JsonObject args ||
            args["row"] is not JsonObject row ||
            args["id"]?.GetValue<string>() is not { } id ||
            !Regex.IsMatch(id, "^[A-F0-9]{32}$") ||
            args["days"]?.GetValue<int>() is not { } days)
            return new(false, "授权参数无效。");
        if (args["files"] is { } fileNode &&
            (fileNode is not JsonArray fileArray || fileArray.Any(v => v is not JsonValue jv ||
                !jv.TryGetValue<string>(out var s) || string.IsNullOrWhiteSpace(s))))
            return new(false, "材料路径无效。");
        days = Math.Clamp(days, 1, 30);
        var history = (bool?)args["history"] == true;
        var preview = (bool?)args["preview"] == true;
        var remoteFiles = (bool?)args["remoteFiles"] == true;
        var files = (args["files"] as JsonArray)?.Select(v => v!.GetValue<string>()).Distinct(StringComparer.OrdinalIgnoreCase).ToArray() ?? [];
        var endpoint = $"http://127.0.0.1:{ports!.Owner}";
        var peer = row["peerId"]?.GetValue<string>();
        var remote = !string.IsNullOrEmpty(peer);
        if (peer is not null && !Regex.IsMatch(peer, "^xgps-[a-f0-9-]{36}$"))
            return new(false, "远端来源无效。");
        var label = ChatGptLabel + id;
        var tools = new List<string>(ChatGptCoreTools);
        var body = new JsonObject
        {
            ["requestId"] = id,
            ["name"] = label,
            ["expiresInDays"] = days,
        };
        var session = new JsonObject();
        foreach (var field in new[] { "backendStoreId", "kind", "sessionId", "taskId", "engine" })
            if (row[field] is { } value && value.GetValueKind() != JsonValueKind.Null)
                session[field] = value.DeepClone();
        if (remote)
        {
            if (preview || files.Length != 0)
                return new(false, "远端来源只支持默认进度或选定的文本材料。");
            body["peers"] = new JsonArray(peer);
            if (remoteFiles) tools.AddRange(["xagt_list_materials", "xagt_read_material"]);
        }
        else
        {
            var backend = SessionField(row, "backendStoreId");
            if (string.IsNullOrWhiteSpace(backend)) return new(false, "请选择有效的本机会话。");
            if (args["files"] is not null && preview)
                return new(false, "分享材料时不能再分享最近消息正文。");
            body["backends"] = new JsonArray(backend);
            var task = SessionField(row, "taskId");
            var sessionId = SessionField(row, "sessionId");
            var engine = SessionField(row, "engine");
            if (!string.IsNullOrWhiteSpace(task)) body["tasks"] = new JsonArray(task);
            else if (!string.IsNullOrWhiteSpace(sessionId) && !string.IsNullOrWhiteSpace(engine))
                body["vendorSessions"] = new JsonArray(new JsonObject { ["engine"] = engine, ["sessionId"] = sessionId });
            else return new(false, "会话缺少任务或原生会话标识。");
        }
        if (history) tools.AddRange(["xagt_read_history", "xagt_search_history"]);
        if (files.Length > 0) tools.AddRange(["xagt_list_materials", "xagt_read_material"]);
        string? material = null;
        string? issued = null;
        try
        {
            if (files.Length > 0)
            {
                var roots = files.Select(f => Path.GetDirectoryName(Path.GetFullPath(f)) ?? "").Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
                if (roots.Length != 1 || string.IsNullOrEmpty(roots[0]) || !Directory.Exists(roots[0]))
                    return new(false, "请选择同一目录下存在的文本材料。");
                var names = new JsonArray(files.Select(f => (JsonNode)Path.GetFileName(f)).ToArray());
                foreach (var name in names) if (string.IsNullOrEmpty(name?.GetValue<string>())) return new(false, "材料文件名无效。");
                var createdMaterial = await OwnerAsync(HttpMethod.Post, "xagt-materials", new JsonObject
                {
                    ["requestId"] = id,
                    ["name"] = label,
                    ["root"] = roots[0],
                    ["files"] = names,
                    ["session"] = session.DeepClone(),
                    ["selectedOnly"] = true,
                }, cancellation);
                if (createdMaterial?["selectedOnly"]?.GetValue<bool>() != true || createdMaterial?["matId"]?.GetValue<string>() is not { Length: > 0 } mat)
                    throw new IOException("材料范围未确认。");
                material = mat;
                body["materials"] = new JsonArray(mat);
            }
            var policy = new JsonObject
            {
                ["version"] = 1,
                ["mode"] = "selected",
                ["tools"] = new JsonArray(tools.Select(t => (JsonNode)t).ToArray()),
                ["includeActivityText"] = preview,
            };
            if (remote) policy["peerImport"] = true;
            body["sharePolicy"] = policy;
            var created = await OwnerAsync(HttpMethod.Post, "mcp-readers", body, cancellation);
            if (created?["readerId"]?.GetValue<string>() is not { Length: > 0 } rid ||
                created?["token"]?.GetValue<string>() is not { Length: > 0 } token ||
                created?["expiresAt"]?.GetValue<string>() is not { Length: > 0 } expiry)
                throw new IOException("网关未返回完整授权。");
            issued = rid;
            var listed = await OwnerAsync(HttpMethod.Get, "mcp-readers", null, cancellation);
            var saved = (listed?["items"] as JsonArray)?.OfType<JsonObject>()
                .FirstOrDefault(x => x["readerId"]?.GetValue<string>() == rid);
            static JsonNode Expected(JsonObject source, string field) =>
                source[field]?.DeepClone() ?? new JsonArray();
            var savedName = saved?["name"]?.GetValue<string>() ?? "";
            if (saved is null || savedName != label ||
                !new[] { "peers", "backends", "tasks", "vendorSessions", "materials", "sharePolicy" }
                    .All(field => JsonNode.DeepEquals(saved[field]?.DeepClone() ?? new JsonArray(), Expected(body, field))))
                throw new IOException("授权范围不一致或当前网关版本不支持精选分享。");
            var cleanTools = tools.Distinct(StringComparer.Ordinal).ToArray();
            ChatGptCredentials.Change(id, new ChatGptProfile(endpoint, token, cleanTools, rid, expiry));
            return new(true, Data: new JsonObject
            {
                ["id"] = id,
                ["readerId"] = rid,
                ["expiresAt"] = expiry,
                ["tools"] = new JsonArray(cleanTools.Select(t => (JsonNode)t).ToArray()),
                ["snippet"] = ChatGptSnippet(id),
            });
        }
        catch
        {
            if (issued is not null)
                try { await OwnerAsync(HttpMethod.Delete, "mcp-readers/" + Uri.EscapeDataString(issued), null, CancellationToken.None); } catch { }
            if (material is not null)
                try { await OwnerAsync(HttpMethod.Delete, "xagt-materials/" + Uri.EscapeDataString(material), null, CancellationToken.None); } catch { }
            try { ChatGptCredentials.Change(id, null); } catch { }
            throw;
        }
    }

    private LinkReply ChatGptSnippetReply(LinkRequest request)
    {
        if (request.Id is not { } id || !Regex.IsMatch(id, "^[A-F0-9]{32}$") ||
            request.Args?["key"]?.GetValue<string>() is not { } key || !Regex.IsMatch(key, "^[A-F0-9]{32}$"))
            return new(false, "授权标识无效。");
        return new(true, Data: new JsonObject { ["snippet"] = ChatGptSnippet(key) });
    }

    private static string ChatGptSnippet(string id)
    {
        var node = Path.Combine(InstallRoot, "runtime", "gateway-node.exe");
        var script = Path.Combine(InstallRoot, "components", "gateway", "xagt-collab-mcp.mjs");
        if (!File.Exists(node) || !File.Exists(script))
            throw new IOException("安装缺少 ChatGPT 只读运行组件。");
        static string Quote(string value) => JsonSerializer.Serialize(value, LinkProtocol.Json);
        return $$"""
            [mcp_servers.xagt_link_read]
            command = {{Quote(node)}}
            args = [{{Quote(script)}}, "--chatgpt-read", {{Quote(id)}}]
            required = false
            tool_timeout_sec = 25
            env = { LINK_PROFILE_FILE = {{Quote(ChatGptCredentials.ForProfile(id))}} }
            """;
    }

    private static async Task<bool> RunChatGptCheckAsync(string id, CancellationToken cancellation)
    {
        var node = Path.Combine(InstallRoot, "runtime", "gateway-node.exe");
        var script = Path.Combine(InstallRoot, "components", "gateway", "xagt-collab-mcp.mjs");
        if (!File.Exists(node) || !File.Exists(script)) throw new IOException("安装缺少 ChatGPT 只读运行组件。");
        var launch = ProcessInfo(node, InstallRoot);
        launch.ArgumentList.Add(script);
        launch.ArgumentList.Add("--chatgpt-check");
        launch.ArgumentList.Add(id);
        launch.Environment.Clear();
        launch.Environment["SystemRoot"] = Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows";
        launch.Environment["LINK_PROFILE_FILE"] = ChatGptCredentials.ForProfile(id);
        using var process = WindowsSession.StartChild(launch) ?? throw new IOException("测试进程启动失败。");
        try { process.StandardInput.Close(); } catch (IOException) { }
        _ = process.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
        _ = process.StandardError.BaseStream.CopyToAsync(Stream.Null);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(TimeSpan.FromSeconds(20));
        try
        {
            await process.WaitForExitAsync(timeout.Token);
            return process.ExitCode == 0;
        }
        catch (OperationCanceledException)
        {
            try { if (!process.HasExited) process.Kill(); } catch (Exception error) when (error is InvalidOperationException or Win32Exception) { }
            throw new IOException("测试超时，请重试。");
        }
    }

    private async Task<LinkReply> ChatGptTestAsync(LinkRequest request, CancellationToken cancellation)
    {
        if (request.Id is not { } id || !Regex.IsMatch(id, "^[A-F0-9]{32}$"))
            return new(false, "授权标识无效。");
        var ok = await RunChatGptCheckAsync(id, cancellation);
        return new(true, Data: new JsonObject { ["ok"] = ok });
    }

    private async Task<LinkReply> ChatGptRevokeAsync(LinkRequest request, CancellationToken cancellation)
    {
        var id = request.Id;
        var rid = request.Args?["readerId"]?.GetValue<string>();
        if (id is not { } keyId || !Regex.IsMatch(keyId, "^[A-F0-9]{32}$") ||
            rid is null || !Regex.IsMatch(rid, "^xgrd-[a-f0-9-]{36}$"))
            return new(false, "授权参数无效。");
        try
        {
            await OwnerAsync(HttpMethod.Delete, "mcp-readers/" + Uri.EscapeDataString(rid), null, cancellation);
        }
        catch (HttpRequestException)
        {
            try { ChatGptCredentials.Change(keyId, null); } catch { }
            return new(true, Data: new JsonObject
            {
                ["revoked"] = false,
                ["notice"] = "已禁用本地配置。服务端撤销未确认，请恢复 Link 后重试，已有进程仍可能访问。",
            });
        }
        ChatGptCredentials.Change(keyId, null);
        var listed = await ChatGptReadersAsync(cancellation);
        return new(true, Data: new JsonObject
        {
            ["revoked"] = true,
            ["notice"] = "授权已撤销，请移除对应的客户端配置。",
            ["readers"] = listed.Data?["items"]?.DeepClone(),
        });
    }

    private LinkReply ChatGptPairTicketReply()
    {
        var now = DateTimeOffset.UtcNow;
        lock (chatGptGate)
        {
            foreach (var stale in pairTickets.Where(pair => pair.Value.ExpiresAt <= now).ToArray())
            {
                pairTickets.Remove(stale.Key);
                stale.Value.Dispose();
            }
            var rsa = RSA.Create(3072);
            try
            {
                var raw = rsa.ExportRSAPublicKey();
                var code = "L1." + Convert.ToBase64String(raw);
                var mark = Convert.ToHexStringLower(SHA256.HashData(raw))[..16];
                pairTickets[mark] = new PairTicket { Key = rsa, ExpiresAt = now.AddSeconds(600) };
                return new(true, Data: new JsonObject { ["code"] = code, ["mark"] = mark });
            }
            catch { rsa.Dispose(); throw; }
        }
    }

    private LinkReply ChatGptPairOpen(LinkRequest request)
    {
        var code = request.Args?["code"]?.GetValue<string>()?.Trim() ?? "";
        var check = request.Args?["check"]?.GetValue<string>()?.Trim() ?? "";
        if (!Regex.IsMatch(check, "^[0-9a-f]{16}$") || code.Length != 515 ||
            !code.StartsWith("L1.", StringComparison.Ordinal))
            return new(false, "邀请过期、已使用或核对码不匹配。");
        var encoded = code[3..];
        if (!Regex.IsMatch(encoded, "^[A-Za-z0-9+/]{512}$"))
            return new(false, "邀请过期、已使用或核对码不匹配。");
        byte[] cipher;
        try { cipher = Convert.FromBase64String(encoded); }
        catch (FormatException) { return new(false, "邀请过期、已使用或核对码不匹配。"); }
        if (cipher.Length != 384) return new(false, "邀请过期、已使用或核对码不匹配。");
        var mark = Convert.ToHexStringLower(SHA256.HashData(cipher))[..16];
        if (!string.Equals(mark, check, StringComparison.Ordinal))
            return new(false, "邀请过期、已使用或核对码不匹配。");
        PairTicket? ticket = null;
        string? ticketKey = null;
        byte[]? plain = null;
        lock (chatGptGate)
        {
            var now = DateTimeOffset.UtcNow;
            foreach (var entry in pairTickets)
            {
                if (entry.Value.Used || entry.Value.ExpiresAt <= now) continue;
                try
                {
                    plain = entry.Value.Key.Decrypt(cipher, RSAEncryptionPadding.OaepSHA256);
                    ticket = entry.Value;
                    ticketKey = entry.Key;
                    break;
                }
                catch (CryptographicException) { }
            }
        }
        if (ticket is null || ticketKey is null || plain is null)
            return new(false, "邀请过期、已使用或核对码不匹配。");
        JsonArray? parts;
        try { parts = JsonNode.Parse(plain) as JsonArray; }
        catch (JsonException) { return new(false, "邀请过期、已使用或核对码不匹配。"); }
        if (parts is not { Count: 5 } ||
            parts[0]?.GetValue<string>() is not { } origin ||
            !Regex.IsMatch(origin, @"^https://[a-zA-Z0-9.\-]+:[0-9]{1,5}$") ||
            parts[1]?.GetValue<string>() is not { } pin || !Regex.IsMatch(pin, "^[0-9a-f]{64}$") ||
            parts[2]?.GetValue<string>() is not { } reader || !Regex.IsMatch(reader, "^xgrd-[a-f0-9-]{36}$") ||
            parts[3]?.GetValue<string>() is not { } token || !Regex.IsMatch(token, "^xgr-[a-zA-Z0-9_-]{32}$") ||
            parts[4] is not JsonValue expiryNode || !expiryNode.TryGetValue<double>(out var expiryMs))
            return new(false, "邀请过期、已使用或核对码不匹配。");
        var remaining = expiryMs / 1000 - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() / 1000d;
        if (remaining < 0 || remaining > 330)
            return new(false, "邀请过期、已使用或核对码不匹配。");
        string pairId;
        lock (chatGptGate)
        {
            if (ticket.Used || !pairTickets.TryGetValue(ticketKey, out var current) || !ReferenceEquals(current, ticket) ||
                ticket.ExpiresAt <= DateTimeOffset.UtcNow)
                return new(false, "邀请过期、已使用或核对码不匹配。");
            ticket.Used = true;
            pairTickets.Remove(ticketKey);
            ticket.Dispose();
            pairId = Guid.NewGuid().ToString("N");
            pairInvites[pairId] = new PairInvite(origin, pin, reader, token);
        }
        return new(true, Data: new JsonObject
        {
            ["pairId"] = pairId,
            ["origin"] = origin,
            ["certSha256"] = pin,
            ["sourceReaderId"] = reader,
        });
    }

    private async Task<LinkReply> ChatGptPairConfirmAsync(LinkRequest request, CancellationToken cancellation)
    {
        var pairId = request.Args?["pairId"]?.GetValue<string>();
        var name = request.Args?["name"]?.GetValue<string>()?.Trim();
        if (pairId is null || string.IsNullOrEmpty(name) || name.Length > 60)
            return new(false, "请输入 1 至 60 个字符的设备别名。");
        PairInvite? invite;
        lock (chatGptGate)
        {
            if (!pairInvites.TryGetValue(pairId, out invite))
                return new(false, "邀请已失效，请重新生成临时公钥。");
        }
        await OwnerAsync(HttpMethod.Post, "xagt-peers", new JsonObject
        {
            ["requestId"] = Guid.NewGuid().ToString(),
            ["name"] = name,
            ["origin"] = invite.Origin,
            ["certSha256"] = invite.CertSha256,
            ["token"] = invite.Token,
            ["sourceReaderId"] = invite.SourceReaderId,
        }, cancellation);
        lock (chatGptGate) pairInvites.Remove(pairId);
        var peers = await ChatGptPeersAsync(cancellation);
        return new(true, Data: new JsonObject
        {
            ["notice"] = "已登记。返回选择此来源，另行授权 ChatGPT。",
            ["peers"] = peers.Data?["items"]?.DeepClone(),
        });
    }

    private async Task<LinkReply> ChatGptPeersAsync(CancellationToken cancellation)
    {
        var peers = await OwnerAsync(HttpMethod.Get, "xagt-peers", null, cancellation);
        var items = new JsonArray();
        foreach (var row in (peers?["items"] as JsonArray)?.OfType<JsonObject>() ?? [])
        {
            if (row["sourceReaderId"] is null) continue;
            items.Add(row.DeepClone());
        }
        return new(true, Data: new JsonObject { ["items"] = items });
    }

    private async Task<LinkReply> ChatGptPeerRemoveAsync(LinkRequest request, CancellationToken cancellation)
    {
        if (request.Id is not { } peerId || !Regex.IsMatch(peerId, "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"))
            return new(false, "来源标识无效。");
        await OwnerAsync(HttpMethod.Delete, "xagt-peers/" + Uri.EscapeDataString(peerId), null, cancellation);
        return new(true, Data: new JsonObject { ["removed"] = peerId });
    }
}
