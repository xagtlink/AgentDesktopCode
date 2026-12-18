using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

// The gateway owns short-lived requests. Link owns the per-phone decisions.
// Keep the automatic pairing exclusion list in the same atomic snapshot.
internal sealed class PhoneWorkspaceGroups(string root)
{
    internal sealed record Group(string Device, string GroupId, string Name, string[] Paths,
        string[] Engines, string[] Keys, LaunchScope[] Grants, bool Delegated = false, string? RequestId = null);
    private sealed record Book(Group[] Groups, string[] Restricted);
    internal string FileName { get; } = Path.Combine(root, "phone-directory-grants.json");
    internal sealed record Root(string Path, string[] Engines, bool Create, bool System, string[] Exclude, bool BrowseOnly = false, string? Remark = null);
    internal Dictionary<string,Root[]> Policies => File.Exists(FileName + ".roots.json")
        ? JsonSerializer.Deserialize<Dictionary<string,Root[]>>(File.ReadAllBytes(FileName + ".roots.json"), LinkProtocol.Json)
            ?? throw new IOException("目录授权损坏")
        : new();
    internal void SaveRoots(Dictionary<string,Root[]> policies) =>
        LinkIdentity.SaveAtomic(FileName + ".roots.json", JsonSerializer.SerializeToUtf8Bytes(policies,LinkProtocol.Json));

    internal static bool Permits(Root[] roots, string path, string[] engines)
    {
        var dir = new DirectoryInfo(path);
        while (dir != null)
        {
            if (!dir.Exists || dir.Attributes.HasFlag(FileAttributes.ReparsePoint)) return false;
            dir = dir.Parent;
        }
        return roots.Any(root => !root.BrowseOnly && (path.Equals(root.Path, StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith(root.Path + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            && engines.All(root.Engines.Contains) && !Path.GetRelativePath(root.Path,path)
                .Split(Path.DirectorySeparatorChar).Any(segment=>root.Exclude.Contains(segment,StringComparer.OrdinalIgnoreCase)));
    }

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
    private async Task<LinkReply> SetPhoneDirectoryAsync(LinkRequest request, CancellationToken cancellation)
    {
        if (request.Id is not { Length: > 0 } device || request.Args is not JsonObject args)
            return new(false,"INVALID_REQUEST");
        var devices = await OwnerAsync(HttpMethod.Get,"devices",null,cancellation) as JsonArray;
        if (devices == null || !devices.OfType<JsonObject>().Any(d=>(string?)d["deviceGrantId"] == device &&
            (string?)d["state"]=="ACTIVE" && (bool?)d["botWorkspaceSelection"]!=true))
            return new(false,"设备未获授权");
        var policies = phoneGroups.Policies;
        var roots = policies.GetValueOrDefault(device,[]);
        var path = (string?)args["path"] ?? "";
        var remark = ((string?)args["remark"])?.Trim();
        if (remark?.Length > 60) return new(false,"备注最多 60 个字符");
        if (string.IsNullOrEmpty(remark)) remark = null;
        if ((bool?)args["rename"] == true)
        {
            if (!roots.Any(r => r.Path == path)) return new(false,"目录已失效");
            policies[device] = roots.Select(r => r.Path == path ? r with { Remark = remark } : r).ToArray();
            phoneGroups.SaveRoots(policies);
            return new(true);
        }
        if ((bool?)args["remove"] == true)
        {
            if (roots.Any(r => r.Path == path && r.System)) return new(false,"不能移除默认工作区");
            policies[device] = roots.Where(r=>r.Path!=path).ToArray();
            phoneGroups.SaveRoots(policies);
            phoneGroups.Save(phoneGroups.Groups.Where(g=>g.Device!=device || !g.Delegated ||
                g.Paths.All(p=>PhoneWorkspaceGroups.Permits(policies[device],p,g.Engines))).ToArray());
            lastDirectoryCatalog = null;
            return new(true);
        }
        path = PhoneWorkspaceGroups.Directories([path]).Single();
        var engines = args["engines"]?.Deserialize<string[]>() ?? [];
        var browseOnly = (bool?)args["browseOnly"]==true;
        if (path.Length <= 3 || path.Equals(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),StringComparison.OrdinalIgnoreCase)
            || (!browseOnly && engines.Length==0) || engines.Any(e=>e is not ("codex" or "claude" or "codex-desktop" or "claude-desktop"))
            || roots.Any(r=> (r.Path+"\\").StartsWith(path+"\\",StringComparison.OrdinalIgnoreCase) ||
                (path+"\\").StartsWith(r.Path+"\\",StringComparison.OrdinalIgnoreCase))) return new(false,"请检查目录和 Agent");
        var root = new PhoneWorkspaceGroups.Root(path,engines,(bool?)args["create"]==true,false,
            ((string?)args["exclude"]??"").Split(',',StringSplitOptions.TrimEntries|StringSplitOptions.RemoveEmptyEntries));
        if (!PhoneWorkspaceGroups.Permits([root],path,engines)) return new(false,"目录不可用");
        policies[device] = [..roots,root with { Remark = remark, BrowseOnly = browseOnly, Create = root.Create && !browseOnly }];
        phoneGroups.SaveRoots(policies);
        lastDirectoryCatalog = null;
        return new(true);
    }

    private void EnsureDefaultDirectory(string device, JsonArray devices)
    {
        var policies = phoneGroups.Policies;
        var roots = policies.GetValueOrDefault(device, []);
        var key = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(device)))[..20];
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (!Path.IsPathFullyQualified(home)) return;
        var parent = Directory.CreateDirectory(Path.Combine(home, "XAGT"));
        if (parent.Attributes.HasFlag(FileAttributes.ReparsePoint)) return;
        // Windows project IDs use the final path component, so it must be unique per phone.
        var path = Directory.CreateDirectory(Path.Combine(parent.FullName, "Sessions-" + key)).FullName;
        var engines = managed.List().Where(a => a.Enabled).Select(a => a.Engine)
            .Where(e => e is "codex" or "claude" or "codex-desktop" or "claude-desktop").Distinct().Order().ToArray();
        var prior = roots.FirstOrDefault(r => r.System);
        var root = new PhoneWorkspaceGroups.Root(path, engines, true, true, [], Remark: prior?.Remark);
        if (!PhoneWorkspaceGroups.Permits([root],path,engines)) return;
        if (prior?.Path != path || !prior.Engines.SequenceEqual(engines))
        {
            policies[device] = [root, .. roots.Where(r => !r.System && r.Path != path)];
            phoneGroups.SaveRoots(policies);
        }
        const string group = "dir:system-default";
        var saved = phoneGroups.Groups.FirstOrDefault(g => g.Device == device && g.GroupId == group);
        if (engines.Length == 0 || (saved != null && saved.Paths.SequenceEqual([path]) &&
            saved.Engines.SequenceEqual(engines))) return;
        workspaceAccess.Read(devices);
        phoneGroups.Save(phoneGroups.Groups, [ManagedAgents.ProjectId(path)]);
        var keys = engines.Select(engine => managed.IncludeWorkspace(engine,path)).ToArray();
        phoneGroups.Replace(device, group, new(device,group,"默认工作区",[path],engines,keys,[],true));
        lastDirectoryCatalog = null;
    }

    private async Task ApplyPhoneDirectoriesAsync(JsonArray? devices,CancellationToken cancellation)
    {
        if (devices == null) return;
        foreach (var d in devices.OfType<JsonObject>())
        {
            if ((string?)d["state"] != "ACTIVE" || (bool?)d["grantActive"] != true ||
                (bool?)d["botWorkspaceSelection"] == true || (string?)d["deviceGrantId"] is not { Length: > 0 } device) continue;
            try { EnsureDefaultDirectory(device, devices); }
            catch (Exception e) when (e is IOException or InvalidOperationException or UnauthorizedAccessException)
            { Console.Error.WriteLine("无法配置默认工作区：" + e.GetType().Name); }
        }
        var queue = await OwnerAsync(HttpMethod.Get,"workspace-groups",null,cancellation);
        if (queue?["requests"] is not JsonArray rows) return;
        foreach (var item in rows.OfType<JsonObject>().Where(x=>(bool?)x["delegated"]==true))
        {
            var device = (string)item["device"]!;
            var id = (string)item["id"]!;
            try
            {
                var result = await DecidePhoneWorkspaceAsync(new("decidePhoneWorkspace",device,
                    new JsonObject {["id"]=id,["allow"]=true}),cancellation);
                if (result.Ok) continue;
            }
            catch (Exception e) when (e is IOException or InvalidOperationException or UnauthorizedAccessException) { }
            await OwnerAsync(HttpMethod.Post,"workspace-groups",new {device,id,state="FAILED"},cancellation);
        }
    }

    private void RefreshPhoneGroups(JsonNode? source, HashSet<LaunchScope> available, JsonArray? devices)
    {
        if (devices == null) return;
        var active = devices.OfType<JsonObject>().Where(d => (string?)d["state"] == "ACTIVE")
            .Select(d => (string?)d["deviceGrantId"]).ToHashSet();
        var policies = phoneGroups.Policies;
        var groups = phoneGroups.Groups.Where(g => active.Contains(g.Device) && (!g.Delegated ||
            g.Paths.All(p=>PhoneWorkspaceGroups.Permits(policies.GetValueOrDefault(g.Device,[]),p,g.Engines)))).ToArray();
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
                group = g.GroupId[4..], g.RequestId, g.Delegated, targets = g.Grants.Select((s,i)=>new {
                    path = g.Paths[i/g.Engines.Length], s.ProjectId, s.EngineId, s.BackendStoreId
                }).ToArray(), g.Name, g.Paths, g.Engines, projectIds = g.Grants.Select(s=>s.ProjectId).Distinct().ToArray(), ready = g.Grants.Length > 0,
            }).ToArray());
        var json = JsonSerializer.Serialize(catalogs, LinkProtocol.Json);
        if (lastDirectoryCatalog == json) return;
        await OwnerAsync(HttpMethod.Post, "workspace-groups", new { catalogs, synced = true }, cancellation);
        lastDirectoryCatalog = json;
    }

    private async Task<LinkReply> PhoneRequestsAsync(CancellationToken cancellation)
    {
        var devices = await OwnerAsync(HttpMethod.Get, "devices", null, cancellation) as JsonArray;
        JsonNode? bot;
        try { bot = await OwnerAsync(HttpMethod.Get, "bot-workspace-requests", null, cancellation); }
        catch (HttpRequestException) { bot = null; }
        return new(true, Data: new JsonObject
        {
            ["roots"] = JsonSerializer.SerializeToNode(phoneGroups.Policies, LinkProtocol.Json),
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
            if (id == "dir:system-default") return new(false,"不能移除默认工作区");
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
        if ((bool?)row["delegated"] != true) return new(false,"未授权的目录");
        if ((group == "dir:system-default" ||
            phoneGroups.Groups.Any(g=>g.Device==device && g.GroupId==group && !g.Delegated) ||
            devices.OfType<JsonObject>().Any(d=>(string?)d["deviceGrantId"]==device && (bool?)d["botWorkspaceSelection"]==true)))
            return new(false,"设备或工作区不可用");
        PhoneWorkspaceGroups.Group? replacement = null;
        if (allow && (string?)proposal["operation"] == "save")
        {
            var paths = PhoneWorkspaceGroups.Directories(proposal["paths"]!.Deserialize<string[]>()!);
            var engines = proposal["engines"]!.Deserialize<string[]>()!.Distinct().ToArray();
            if (!paths.All(path=>PhoneWorkspaceGroups.Permits(phoneGroups.Policies.GetValueOrDefault(device,[]),path,engines)))
                return new(false,"未授权的目录");
            if (paths.Select(ManagedAgents.ProjectId).Distinct(StringComparer.OrdinalIgnoreCase).Count()!=paths.Length)
                return new(false,"目录名称重复，请分别设置唯一名称");
            if (paths.Any(path=>managed.List().Any(agent=>
                ManagedAgents.ProjectId(agent.Project) == ManagedAgents.ProjectId(path) &&
                !string.Equals(Path.TrimEndingDirectorySeparator(agent.Project),path,StringComparison.OrdinalIgnoreCase))))
                return new(false,"目录名称与已有工作区冲突");
            // Exclude these projects before starting any new Worker.
            phoneGroups.Save(phoneGroups.Groups, paths.Select(ManagedAgents.ProjectId));
            var keys = paths.SelectMany(path => engines.Select(engine =>
                managed.IncludeWorkspace(engine, path))).ToArray();
            replacement = new(device, group, (string)proposal["name"]!, paths, engines, keys, [], true, (string?)proposal["requestId"]);
        }
        await OwnerAsync(HttpMethod.Post, "workspace-groups",
            new { device, id, state = allow ? "SYNCING" : "REJECTED" }, cancellation);
        if (allow)
        {
            phoneGroups.Replace(device, group, replacement);
            lastDirectoryCatalog = null;
        }
        return new(true);
    }
}
