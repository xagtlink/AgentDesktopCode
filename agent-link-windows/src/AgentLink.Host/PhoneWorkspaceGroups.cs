using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

// The gateway owns short-lived requests. Link owns the per-phone decisions.
// Keep the automatic pairing exclusion list in the same atomic snapshot.
internal sealed class PhoneWorkspaceGroups(string root)
{
    internal sealed record Group(string Device, string GroupId, string Name, string[] Paths,
        string[] Engines, string[] Keys, LaunchScope[] Grants);
    private sealed record Book(Group[] Groups, string[] Restricted);
    internal string FileName { get; } = Path.Combine(root, "phone-directory-grants.json");
    private Book? cache;
    private Book Current => cache ??= File.Exists(FileName)
        ? JsonSerializer.Deserialize<Book>(File.ReadAllBytes(FileName), LinkProtocol.Json)
            ?? throw new IOException("无法读取手机目录授权。")
        : new([], []);
    internal Group[] Groups => Current.Groups;
    internal IEnumerable<LaunchScope> Scopes(string device) =>
        Groups.Where(g => g.Device == device).SelectMany(g => g.Grants);

    internal void Save(Group[] groups, IEnumerable<string>? reserve = null)
    {
        // Workers can outlive a removed group. Never make a former private
        // project eligible for implicit pairing simply by removing a grant.
        var excluded = Current.Restricted.Concat(reserve ?? [])
            .Concat(groups.SelectMany(g => g.Grants).Select(s => s.ProjectId))
            .Distinct().ToArray();
        var next = new Book(groups, excluded);
        LinkIdentity.SaveAtomic(FileName, JsonSerializer.SerializeToUtf8Bytes(next, LinkProtocol.Json));
        cache = next;
    }

    internal void Replace(string device, string group, Group? replacement)
    {
        var keep = Groups.Where(g => g.Device != device || g.GroupId != group);
        Save((replacement == null ? keep : keep.Append(replacement)).ToArray());
    }

    internal static string[] Directories(string[] paths)
    {
        var result = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var path in paths)
        {
            if (!Path.IsPathFullyQualified(path) || !char.IsAsciiLetter(path[0]) || path[1] != ':' ||
                path[2..].Contains(':') || path.Split('\\', '/').Any(part => part is "." or ".."))
                throw new IOException("请使用本机盘符绝对路径。");
            var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
            if (!Directory.Exists(full) || !result.Add(full))
                throw new IOException("目录不存在或重复，请核对申请。");
        }
        return result.ToArray();
    }
}

internal sealed partial class LinkHost
{
    private readonly PhoneWorkspaceGroups phoneGroups = new(LinkProtocol.Root);
    private string? lastDirectoryCatalog;

    private void RefreshPhoneGroups(JsonNode? source, HashSet<LaunchScope> available, JsonArray? devices)
    {
        if (devices == null) return;
        var active = devices.OfType<JsonObject>().Where(d => (string?)d["state"] == "ACTIVE")
            .Select(d => (string?)d["deviceGrantId"]).ToHashSet();
        var groups = phoneGroups.Groups.Where(g => active.Contains(g.Device)).ToArray();
        var changed = groups.Length != phoneGroups.Groups.Length;
        var agents = managed.List().ToDictionary(a => a.Key);
        for (var i = 0; i < groups.Length; i++)
        {
            var group = groups[i];
            if (group.Keys.Length == 0) continue;
            var resolved = new List<LaunchScope>();
            foreach (var key in group.Keys)
            {
                if (!agents.TryGetValue(key, out var agent) || !agent.Enabled ||
                    !group.Paths.Contains(Path.TrimEndingDirectorySeparator(agent.Project), StringComparer.OrdinalIgnoreCase) ||
                    !group.Engines.Contains(agent.Engine)) break;
                if (ScopeFor(agent, source, available) is not { } scope) break;
                resolved.Add(scope);
            }
            if (resolved.Count != group.Keys.Length) resolved.Clear();
            if (group.Grants.SequenceEqual(resolved)) continue;
            groups[i] = group with { Grants = resolved.ToArray() };
            changed = true;
        }
        if (changed) phoneGroups.Save(groups);
    }

    private async Task PublishPhoneGroupsAsync(CancellationToken cancellation)
    {
        var catalogs = phoneGroups.Groups.Where(g => g.Keys.Length > 0).GroupBy(g => g.Device)
            .ToDictionary(rows => rows.Key, rows => rows.Select(g => new
            {
                group = g.GroupId[4..], g.Name, g.Paths, g.Engines, ready = g.Grants.Length > 0,
            }).ToArray());
        var json = JsonSerializer.Serialize(catalogs, LinkProtocol.Json);
        if (lastDirectoryCatalog == json) return;
        await OwnerAsync(HttpMethod.Post, "workspace-groups", new { catalogs, synced = true }, cancellation);
        lastDirectoryCatalog = json;
    }

    private async Task<LinkReply> PhoneRequestsAsync(CancellationToken cancellation)
    {
        var directories = await OwnerAsync(HttpMethod.Get, "workspace-groups", null, cancellation);
        var devices = await OwnerAsync(HttpMethod.Get, "devices", null, cancellation) as JsonArray;
        JsonNode? bot;
        try { bot = await OwnerAsync(HttpMethod.Get, "bot-workspace-requests", null, cancellation); }
        catch (HttpRequestException) { bot = null; }
        return new(true, Data: new JsonObject
        {
            ["directories"] = directories?["requests"]?.DeepClone(),
            ["phones"] = JsonSerializer.SerializeToNode(devices?.OfType<JsonObject>()
                .Select(d => new { id = (string?)d["deviceGrantId"], label = (string?)d["label"] })),
            ["bot"] = bot,
            ["groups"] = JsonSerializer.SerializeToNode(phoneGroups.Groups, LinkProtocol.Json)
        });
    }

    private async Task<LinkReply> DecidePhoneWorkspaceAsync(LinkRequest request, CancellationToken cancellation)
    {
        if (request.Id is not { Length: > 0 } device || request.Args is not JsonObject args ||
            (string?)args["id"] is not { } id || args["allow"] is not JsonValue flag ||
            !flag.TryGetValue<bool>(out var allow)) return new(false, "INVALID_REQUEST");
        var devices = await OwnerAsync(HttpMethod.Get, "devices", null, cancellation) as JsonArray;
        if (devices == null || !devices.OfType<JsonObject>().Any(d =>
                (string?)d["deviceGrantId"] == device && (string?)d["state"] == "ACTIVE"))
            return new(false, "这部手机的授权已失效。");
        // Freeze legacy global selection before any per-device grant is added.
        workspaceAccess.Read(devices);
        if ((bool?)args["revoke"] == true)
        {
            phoneGroups.Replace(device, id, null);
            return new(true);
        }
        if ((bool?)args["bot"] == true)
        {
            var project = allow ? args["project"] : null;
            var scope = project?.Deserialize<LaunchScope>(LinkProtocol.Json);
            if (allow && scope == null) return new(false, "请选择 Bot 工作区。");
            await OwnerAsync(HttpMethod.Post, $"bot-workspace-requests/{Uri.EscapeDataString(device)}/decision",
                new { requestId = id, project }, cancellation);
            if (scope != null)
            {
                var key = "bot:" + id;
                phoneGroups.Replace(device, key, new(device, key, "Bot",
                    [(string)project!["path"]!], [scope.EngineId], [], [scope]));
            }
            return new(true);
        }

        var queue = await OwnerAsync(HttpMethod.Get, "workspace-groups", null, cancellation);
        var row = queue?["requests"]?.AsArray().OfType<JsonObject>().FirstOrDefault(item =>
            (string?)item["device"] == device && (string?)item["id"] == id);
        if (row?["request"] is not JsonObject proposal)
            return new(false, "申请已失效，请刷新。");
        var group = "dir:" + (string)proposal["group"]!;
        PhoneWorkspaceGroups.Group? replacement = null;
        if (allow && (string?)proposal["operation"] == "save")
        {
            var paths = PhoneWorkspaceGroups.Directories(proposal["paths"]!.Deserialize<string[]>()!);
            var engines = proposal["engines"]!.Deserialize<string[]>()!.Distinct().ToArray();
            // Exclude these projects before starting any new Worker.
            phoneGroups.Save(phoneGroups.Groups, paths.Select(ManagedAgents.ProjectId));
            var keys = paths.SelectMany(path => engines.Select(engine =>
                managed.IncludeWorkspace(engine, path))).ToArray();
            replacement = new(device, group, (string)proposal["name"]!, paths, engines, keys, []);
        }
        await OwnerAsync(HttpMethod.Post, "workspace-groups",
            new { device, id, state = allow ? "SYNCING" : "REJECTED", waitForCatalog = allow }, cancellation);
        if (allow)
        {
            phoneGroups.Replace(device, group, replacement);
            lastDirectoryCatalog = null;
        }
        return new(true);
    }
}
