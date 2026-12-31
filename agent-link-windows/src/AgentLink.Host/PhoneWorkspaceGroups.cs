using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

// The gateway owns short-lived requests. Link owns the per-phone decisions.
// Keep the automatic pairing exclusion list in the same atomic snapshot.
internal sealed class PhoneWorkspaceGroups(string root)
{
    internal sealed record Group(string Device, string GroupId, string Name, string[] Paths,
        string[] Engines, string[] Keys, LaunchScope[] Grants, bool Delegated = false, string? RequestId = null,
        string? Operation = null, Dictionary<string,string[]>? Prepared = null,
        string? PcEngine = null, bool Hidden = false)
    {
        internal string Kind => string.IsNullOrWhiteSpace(Operation) ? "save" : Operation;
        internal bool IsOrganize => Kind == "organize";
        internal string[] PreparedFor(string path)
        {
            if (Prepared is null) return [];
            if (Prepared.TryGetValue(path, out var exact) && exact is not null) return exact;
            foreach (var pair in Prepared)
                if (pair.Key.Equals(path, StringComparison.OrdinalIgnoreCase)) return pair.Value ?? [];
            return [];
        }
        internal IEnumerable<(string Path,string Engine)> Registered()
        {
            if (IsOrganize)
            {
                foreach (var path in Paths)
                    foreach (var engine in PreparedFor(path))
                        if (!string.IsNullOrEmpty(engine)) yield return (path, engine);
                yield break;
            }
            foreach (var path in Paths)
                foreach (var engine in Engines)
                    if (!string.IsNullOrEmpty(engine)) yield return (path, engine);
        }
        internal IReadOnlySet<string> Ids() => Registered()
            .Select(pair => PhoneWorkspaceGroups.WorkspaceId(pair.Engine, pair.Path))
            .ToHashSet(StringComparer.Ordinal);

        // Only restore previously used routes within a current phone project.
        // The initiating phone is provenance only; each reader needs its own current Agent grant.
        internal static bool RestoreHistory(Group[] groups, IReadOnlySet<string> restricted, string device,
            IReadOnlyDictionary<string,string[]> history, IReadOnlySet<string> permitted,
            Func<string,string,bool> valid, out Group[] updated)
        {
            updated = groups;
            if (history.Count == 0) return false;
            var next = groups.ToArray();
            var changed = false;
            for (var i = 0; i < next.Length; i++)
            {
                var group = next[i];
                if (group.Device != device || !group.IsOrganize || !group.Delegated || group.PcEngine != null) continue;
                var groupChanged = false;
                foreach (var path in group.Paths)
                {
                    foreach (var engine in permitted.Where(history.ContainsKey).Order(StringComparer.Ordinal))
                    {
                        var id = PhoneWorkspaceGroups.WorkspaceId(engine, path);
                        if (!restricted.Contains(id) || !history.TryGetValue(engine, out var routes) ||
                            routes is null || !routes.Contains(id, StringComparer.Ordinal) ||
                            group.PreparedFor(path).Contains(engine, StringComparer.Ordinal) ||
                            !valid(engine, path)) continue;
                        var prepared = group.Prepared is null
                            ? new Dictionary<string,string[]>(StringComparer.Ordinal)
                            : new Dictionary<string,string[]>(group.Prepared, StringComparer.Ordinal);
                        foreach (var key in prepared.Keys.Where(key =>
                            key.Equals(path, StringComparison.OrdinalIgnoreCase)).ToArray())
                            if (key != path) prepared.Remove(key);
                        prepared[path] = group.PreparedFor(path).Append(engine)
                            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();
                        group = group with { Prepared = prepared };
                        groupChanged = true;
                    }
                }
                if (groupChanged) { next[i] = group; changed = true; }
            }
            if (!changed) return false;
            updated = next;
            return true;
        }
    }
    private sealed record Book(Group[] Groups, string[] Restricted);
    internal string FileName { get; } = Path.Combine(root, "phone-directory-grants.json");
    internal sealed record Root(string Path, string[] Engines, bool Create, bool System, string[] Exclude,
        bool BrowseOnly = false, string? Remark = null, bool QueryOnly = false);
    internal Dictionary<string,Root[]> Policies => File.Exists(FileName + ".roots.json")
        ? JsonSerializer.Deserialize<Dictionary<string,Root[]>>(File.ReadAllBytes(FileName + ".roots.json"), LinkProtocol.Json)
            ?? throw new IOException("目录授权损坏")
        : new();
    internal void SaveRoots(Dictionary<string,Root[]> policies) =>
        LinkIdentity.SaveAtomic(FileName + ".roots.json", JsonSerializer.SerializeToUtf8Bytes(policies,LinkProtocol.Json));

    private static bool HasReparse(string path)
    {
        var dir = new DirectoryInfo(path);
        while (dir != null)
        {
            try
            {
                if (!dir.Exists || dir.Attributes.HasFlag(FileAttributes.ReparsePoint)) return true;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return true; }
            dir = dir.Parent;
        }
        return false;
    }

    private static bool Matches(Root root, string path, string[] engines) =>
        !HasReparse(path) &&
        (path.Equals(root.Path, StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith(root.Path + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
        && engines.All(engine => root.Engines.Contains(engine, StringComparer.Ordinal))
        && !Path.GetRelativePath(root.Path, path)
            .Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar], StringSplitOptions.None)
            .Any(segment => root.Exclude.Contains(segment, StringComparer.OrdinalIgnoreCase));

    internal static bool Permits(Root[] roots, string path, string[] engines) =>
        roots.Any(root => !root.BrowseOnly && !root.QueryOnly && Matches(root, path, engines));

    internal static bool ValidDirectory(Root root, string path, string[] engines) =>
        Matches(root, path, engines);

    // Keep the discovery boundary in sync with device-gateway/phone-directories.ts.
    // A path typed outside it continues to require the original launch policy.
    private static readonly HashSet<string> Ignored = new(StringComparer.OrdinalIgnoreCase)
        { "node_modules", "build", "target", "dist", "deriveddata", "vendor", "__pycache__", "pods" };

    internal static bool Listed(Root[] roots, string path)
    {
        if (!ValidLocation(path) || !string.Equals(Path.GetFullPath(path), path, StringComparison.Ordinal))
            return false;
        foreach (var root in roots)
        {
            if (root.System || root.BrowseOnly || !Matches(root, path, [])) continue;
            var relative = Path.GetRelativePath(root.Path, path);
            if (relative == ".") return true;
            if (relative.Split(Path.DirectorySeparatorChar).Any(part => part.StartsWith('.') ||
                part.EndsWith('.') || part.EndsWith(' ') || Ignored.Contains(part) ||
                part.Any(c => char.GetUnicodeCategory(c) == System.Globalization.UnicodeCategory.Format))) continue;
            if (!root.Exclude.Any(value =>
                {
                    var item = value.Replace('/', Path.DirectorySeparatorChar);
                    return relative.Equals(item, StringComparison.OrdinalIgnoreCase) ||
                        relative.StartsWith(item + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
                })) return true;
        }
        return false;
    }

    internal static string[] Exclusions(string? value) =>
        (value ?? "").Split([',', '，'], StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
            .Distinct(StringComparer.OrdinalIgnoreCase).ToArray();

    internal static Root NewQueryRoot(string path, string? remark, string? exclude, Root[] roots)
    {
        var full = Directories([path]).Single();
        if (!TrySafeProject(full, out _) || roots.Any(root => Overlaps(root.Path, full)))
            throw new IOException("请选择独立的项目目录，不能选择系统目录、个人主目录或重叠目录。");
        return new(full, [], false, false, Exclusions(exclude), Remark: remark, QueryOnly: true);
    }

    internal static string ItemText(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : "";

    internal static string[] RequireStrings(JsonNode? node, string message)
    {
        if (node is not JsonArray array) throw new IOException(message);
        var result = new string[array.Count];
        for (var i = 0; i < array.Count; i++)
        {
            if (array[i] is not JsonValue value || !value.TryGetValue<string>(out var text))
                throw new IOException(message);
            result[i] = text;
        }
        return result;
    }

    internal static string[] OptionalStrings(JsonNode? node)
    {
        if (node is not JsonArray array) return [];
        var result = new List<string>(array.Count);
        foreach (var item in array.OfType<JsonValue>())
            if (item.TryGetValue<string>(out var text)) result.Add(text);
        return result.ToArray();
    }

    internal static bool HasActions(JsonObject device, params string[] required)
    {
        var actions = OptionalStrings(device["actions"]).ToHashSet(StringComparer.Ordinal);
        return required.All(actions.Contains);
    }

    internal static HashSet<string> RemoteEngines(JsonObject device, IReadOnlySet<string> restricted,
        bool listed = false, string? defaultProject = null)
    {
        var result = new HashSet<string>(StringComparer.Ordinal);
        if ((string?)device["state"] != "ACTIVE" || (bool?)device["grantActive"] != true ||
            (bool?)device["botWorkspaceSelection"] == true ||
            !HasActions(device, "LAUNCH") || (!listed && !HasActions(device, "CONTROL", "INTERACT"))) return result;
        if (device["launchScopes"] is JsonArray scopes)
        {
            foreach (var scope in scopes.OfType<JsonObject>())
            {
                var engine = ItemText(scope["engineId"]);
                var project = ItemText(scope["projectId"]);
                if (engine.Length == 0 || project.Length == 0 ||
                    (restricted.Contains(project) && !(listed && project == defaultProject))) continue;
                result.Add(engine);
            }
        }
        if (device["controlDisabledEngines"] is JsonArray disabled)
            result.ExceptWith(OptionalStrings(disabled));
        return result;
    }

    internal static string WorkspaceId(string engine, string path)
    {
        var hash = System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(engine + "\0" + path));
        return "workspace-" + Convert.ToHexStringLower(hash)[..10];
    }

    internal static string DefaultName(string device)
    {
        // Keep existing directories and Worker project IDs stable across upgrades.
        var key = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(device)))[..20];
        return "Sessions-" + key;
    }

    internal static string[] DefaultEngines(JsonObject phone, string path, IReadOnlyList<ManagedAgent> agents,
        bool linkEnabled, Func<string, bool> canSeed, Func<string, bool> available)
    {
        var active = agents.Where(a => a.Enabled && ManagedAgents.IsDelegatedEngine(a.Engine)).Select(a => a.Engine);
        // Pairing with no existing public workspace has no LAUNCH yet. Only bootstrap
        // an interactive phone's private folder, never a recently opened project.
        if (linkEnabled && ((bool?)phone["ownerPhone"] == true || HasActions(phone, "CONTROL", "INTERACT")))
            active = active.Concat(new[] { "codex", "claude" }.Where(canSeed));
        var disabled = agents.Where(a => !a.Enabled && string.Equals(Path.TrimEndingDirectorySeparator(a.Project),
            path, StringComparison.OrdinalIgnoreCase)).Select(a => a.Engine);
        // The gateway enforces control blocks. Do not drop the phone's existing
        // default binding on sync: it carries read access and the switch to re-enable.
        var blocked = OptionalStrings(phone["controlDisabledEngines"]).ToHashSet(StringComparer.Ordinal);
        var retained = agents.Where(a => blocked.Contains(a.Engine) && ReadOnlyDefault(phone, path, a) != null)
            .Select(a => a.Engine).ToHashSet(StringComparer.Ordinal);
        return active.Except(disabled).Where(e => retained.Contains(e) || !blocked.Contains(e) && available(e))
            .Order(StringComparer.Ordinal).ToArray();
    }

    // A cold Worker can be absent from the catalog during startup. Retain
    // only an already granted, disabled route with its original store ID.
    internal static LaunchScope? ReadOnlyDefault(JsonObject phone, string path, ManagedAgent agent)
    {
        if (!DeviceScopeSync.IsPhone(phone) || !HasActions(phone, "LAUNCH") ||
            !agent.Enabled || agent.BackendStoreId is not { Length: > 0 } store ||
            !OptionalStrings(phone["controlDisabledEngines"]).Contains(agent.Engine) ||
            !string.Equals(Path.TrimEndingDirectorySeparator(agent.Project), path, StringComparison.OrdinalIgnoreCase) ||
            phone["deviceGrantId"] is not JsonValue id || !id.TryGetValue<string>(out var device) ||
            ManagedAgents.ProjectId(path) != DefaultName(device) || phone["launchScopes"] is not JsonArray scopes)
            return null;
        var existing = new LaunchScope(store, ManagedAgents.ProjectId(path), agent.Engine);
        return scopes.OfType<JsonObject>().Any(s => ItemText(s["engineId"]) == agent.Engine &&
            ItemText(s["projectId"]) == existing.ProjectId && ItemText(s["backendStoreId"]) == store) ? existing : null;
    }

    internal static (string[] Engines, string[] Keys) RegisterDefaults(string[] engines, Func<string,string> register)
    {
        var ready = new List<string>();
        var keys = new List<string>();
        foreach (var engine in engines)
        {
            try { keys.Add(register(engine)); ready.Add(engine); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                Console.Error.WriteLine("默认目录注册暂不可用：" + engine + " " + error.GetType().Name);
            }
        }
        return (ready.ToArray(), keys.ToArray());
    }

    private static bool Overlaps(string first, string second) =>
        first.Equals(second, StringComparison.OrdinalIgnoreCase) ||
        first.StartsWith(second + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) ||
        second.StartsWith(first + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);

    private static string TrimPath(string path) => Path.TrimEndingDirectorySeparator(path);

    internal static bool ValidLocation(string path)
    {
        if (path.Length == 0 || Encoding.UTF8.GetByteCount(path) > 1024 || path.Any(char.IsControl)) return false;
        if (!Path.IsPathFullyQualified(path) || path.StartsWith(@"\\", StringComparison.Ordinal) ||
            !char.IsAsciiLetter(path[0]) || path.Length < 3 || path[1] != ':' ||
            path[2] is not ('\\' or '/') || path[2..].Contains(':')) return false;
        var segments = path[3..].Split(['\\', '/'], StringSplitOptions.None);
        return segments.Length > 0 && segments.All(segment =>
            segment.Length > 0 && segment is not ("." or ".."));
    }

    internal static bool TrySafeProject(string path, out string full)
    {
        full = "";
        if (string.IsNullOrEmpty(path)) return false;
        try
        {
            var normalized = TrimPath(Path.GetFullPath(path));
            if (!ValidLocation(normalized) || !string.Equals(path, normalized, StringComparison.Ordinal) ||
                !Directory.Exists(normalized) || HasReparse(normalized)) return false;
            var home = TrimPath(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
            if (home.Length > 3 && normalized.Equals(home, StringComparison.OrdinalIgnoreCase)) return false;
            var blocked = new[] { Path.Combine(home, "XAGT"), Path.GetTempPath(), LinkProtocol.Root };
            foreach (var item in blocked)
            {
                if (string.IsNullOrWhiteSpace(item)) continue;
                var rootPath = TrimPath(Path.GetFullPath(item));
                if (rootPath.Length > 3 && Overlaps(normalized, rootPath)) return false;
            }
            full = normalized;
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException
            or NotSupportedException or System.Security.SecurityException) { return false; }
    }

    internal const string PcPrefix = "dir:pc-agent-";

    internal void SetPcWorkspace(string device, string engine, string path, string name, bool visible)
    {
        var id = PcPrefix + WorkspaceId(engine, path.ToUpperInvariant());
        var prior = Groups.FirstOrDefault(g => g.Device == device && g.GroupId == id);
        if (prior != null && (prior.PcEngine != engine || prior.Paths.Length != 1 ||
            !prior.Paths[0].Equals(path, StringComparison.OrdinalIgnoreCase)))
            throw new IOException("工作区标识冲突");
        // Hiding a choice must not drop a route used by an existing conversation.
        if (!visible)
        {
            if (prior != null) Replace(device, id, prior.PreparedFor(prior.Paths[0]).Length == 0
                ? null : prior with { Hidden = true });
            return;
        }
        if (!ManagedAgents.IsDelegatedEngine(engine) || !TrySafeProject(path, out _) ||
            name.Length is 0 or > 80 || name.Any(char.IsControl))
            throw new IOException("工作区不可用");
        Replace(device, id, prior is null
            ? new(device, id, name, [path], [], [], [], true, Operation: "organize", PcEngine: engine)
            : prior with { Name = name, Hidden = false });
    }

    private Book? cache;
    private Book Current => cache ??= File.Exists(FileName)
        ? JsonSerializer.Deserialize<Book>(File.ReadAllBytes(FileName), LinkProtocol.Json)
            ?? throw new IOException("无法读取手机目录授权。")
        : new([], []);
    internal Group[] Groups => Current.Groups;
    internal IReadOnlySet<string> Restricted => Current.Restricted.ToHashSet(StringComparer.Ordinal);
    internal IEnumerable<LaunchScope> Scopes(string device) =>
        Groups.Where(g => g.Device == device && !g.IsOrganize).SelectMany(g => g.Grants);
    internal IReadOnlySet<string> PreparedProjectIds(string device, JsonObject phone)
    {
        // A shared running Worker must not keep a different phone's revoked scope alive.
        var permitted = RemoteEngines(phone, Restricted, listed: true, defaultProject: DefaultName(device));
        return Groups.Where(g => g.Device == device && g.IsOrganize && g.Delegated)
            .SelectMany(g => g.Registered()).Where(pair => permitted.Contains(pair.Engine))
            .Select(pair => WorkspaceId(pair.Engine, pair.Path)).ToHashSet(StringComparer.Ordinal);
    }

    internal void Save(Group[] groups, IEnumerable<string>? reserve = null)
    {
        // Workers can outlive a removed group. Never make a former private
        // project eligible for implicit pairing simply by removing a grant.
        var excluded = Current.Restricted.Concat(reserve ?? [])
            .Concat(groups.SelectMany(g => g.Grants).Select(s => s.ProjectId))
            .Concat(groups.SelectMany(g => g.Ids()))
            .Where(id => !string.IsNullOrEmpty(id))
            .Distinct(StringComparer.Ordinal).ToArray();
        var next = new Book(groups, excluded);
        LinkIdentity.SaveAtomic(FileName, JsonSerializer.SerializeToUtf8Bytes(next, LinkProtocol.Json));
        cache = next;
    }

    internal void Replace(string device, string group, Group? replacement)
    {
        var keep = Groups.Where(g => g.Device != device || g.GroupId != group);
        Save((replacement == null ? keep : keep.Append(replacement)).ToArray());
    }

    internal bool RestoreHistory(string device, IReadOnlyDictionary<string,string[]> history,
        IReadOnlySet<string> permitted, Func<string,string,bool> valid)
    {
        if (!Group.RestoreHistory(Groups, Restricted, device, history, permitted, valid, out var updated))
            return false;
        Save(updated);
        return true;
    }

    internal static string[] Directories(string[] paths)
    {
        var result = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var path in paths)
        {
            if (string.IsNullOrEmpty(path) || path.Length > 1024 || path.Any(char.IsControl) ||
                !Path.IsPathFullyQualified(path) || !char.IsAsciiLetter(path[0]) || path.Length < 3 ||
                path[1] != ':' || path[2..].Contains(':') || path.Split('\\', '/').Any(part => part is "." or ".."))
                throw new IOException("请使用本机盘符绝对路径。");
            var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
            if (!Directory.Exists(full) || !result.Add(full))
                throw new IOException("目录不存在或重复，请核对申请。");
        }
        return result.ToArray();
    }

    internal static string[] SafeDirectories(string[] paths)
    {
        if (paths.Length is < 1 or > 12 || paths.Distinct(StringComparer.OrdinalIgnoreCase).Count() != paths.Length)
            throw new IOException("请选择目录。");
        var result = Directories(paths);
        foreach (var path in result)
            if (!TrySafeProject(path, out _)) throw new IOException("目录不可用于项目。");
        return result;
    }
}

internal sealed partial class LinkHost
{
    private sealed record HistoryCheck(string Requests, string History, string Engines, string Restricted);
    private readonly PhoneWorkspaceGroups phoneGroups = new(LinkProtocol.Root);
    private readonly Dictionary<string,HistoryCheck> historyChecks = new(StringComparer.Ordinal);
    private readonly Dictionary<(string Device,string Group),(string RequestId,HashSet<string> Ids,DateTimeOffset Expires)> organizeWaits = new();
    private volatile string[] directoryRequests = [];
    private async Task<LinkReply> AgentAccessAsync(CancellationToken cancellation)
    {
        var phones = await OwnerAsync(HttpMethod.Get, "agent-access", null, cancellation) as JsonArray;
        if (phones == null) return new(false, "无法读取手机授权");
        foreach (var phone in phones.OfType<JsonObject>())
        {
            var id = (string?)phone["deviceGrantId"];
            phone["pcWorkspaces"] = JsonSerializer.SerializeToNode(phoneGroups.Groups
                .Where(g => g.Device == id && g.PcEngine != null && !g.Hidden)
                .Select(g => new { engine = g.PcEngine, path = g.Paths.Single(), name = g.Name }), LinkProtocol.Json);
        }
        return new(true, Data: phones);
    }

    private async Task<LinkReply> SetPcWorkspaceAsync(LinkRequest request, CancellationToken cancellation)
    {
        if (request.Id is not { Length: > 0 } id || request.Args is not JsonObject args ||
            (string?)args["engine"] is not { Length: > 0 } engine ||
            (string?)args["path"] is not { Length: > 0 } path || (bool?)args["visible"] is not bool visible)
            return new(false, "INVALID_REQUEST");
        var devices = await OwnerAsync(HttpMethod.Get, "devices", null, cancellation) as JsonArray;
        var phone = devices?.OfType<JsonObject>().FirstOrDefault(d => CanManageDirectories(d, id));
        if (phone == null) return new(false, "手机授权已失效");
        // Choosing what to list is independent of current control. Publication and
        // prepare both check the phone's live Agent grant.
        phoneGroups.SetPcWorkspace(id, engine, path, (string?)args["name"] ?? "", visible);
        return new(true);
    }

    private async Task<LinkReply> PhoneDirectoriesAsync(string? id, CancellationToken cancellation)
    {
        if (string.IsNullOrEmpty(id)) return new(false, "请选择手机。");
        var devices = await OwnerAsync(HttpMethod.Get, "devices", null, cancellation) as JsonArray;
        var device = devices?.OfType<JsonObject>().FirstOrDefault(d => CanManageDirectories(d, id));
        if (device is null) return new(false, "这部手机未配对或配对已失效。");
        var roots = phoneGroups.Policies.GetValueOrDefault(id, []);
        var list = new PhoneDirectoryList(id, (string?)device["label"] ?? "手机",
            roots.Select(r => new PhoneDirectory(r.Path, r.System, r.Remark, r.Exclude,
                !r.System && !r.QueryOnly)).ToArray());
        return new(true, Data: JsonSerializer.SerializeToNode(list, LinkProtocol.Json));
    }

    private async Task<LinkReply> SetPhoneDirectoryAsync(LinkRequest request, CancellationToken cancellation)
    {
        if (request.Id is not { Length: > 0 } device || request.Args is not JsonObject args)
            return new(false,"INVALID_REQUEST");
        var devices = await OwnerAsync(HttpMethod.Get,"devices",null,cancellation) as JsonArray;
        if (devices == null || !devices.OfType<JsonObject>().Any(d => CanManageDirectories(d, device)))
            return new(false,"设备未获授权");
        return UpdatePhoneDirectory(phoneGroups, device, args);
    }

    internal static LinkReply UpdatePhoneDirectory(PhoneWorkspaceGroups phoneGroups, string device, JsonObject args)
    {
        var policies = phoneGroups.Policies;
        var roots = policies.GetValueOrDefault(device,[]);
        var path = (string?)args["path"] ?? "";
        var remark = ((string?)args["remark"])?.Trim();
        if (remark?.Length > 60) return new(false,"备注最多 60 个字符");
        if (string.IsNullOrEmpty(remark)) remark = null;
        var existing = roots.FirstOrDefault(r => string.Equals(r.Path, path, StringComparison.OrdinalIgnoreCase));
        if (existing?.System == true) return new(false, "默认工作区由系统管理。");
        if ((bool?)args["edit"] == true)
        {
            if (existing is null) return new(false, "目录已移除，请刷新。");
            // Old grants keep their execution policy until the owner explicitly removes them.
            var updated = existing with { Remark = remark,
                Exclude = existing.QueryOnly ? PhoneWorkspaceGroups.Exclusions((string?)args["exclude"]) : existing.Exclude };
            policies[device] = roots.Select(r => r == existing ? updated : r).ToArray();
            phoneGroups.SaveRoots(policies);
            return new(true);
        }
        if ((bool?)args["rename"] == true)
        {
            if (!roots.Any(r => r.Path == path)) return new(false,"目录已失效");
            policies[device] = roots.Select(r => r.Path == path ? r with { Remark = remark } : r).ToArray();
            phoneGroups.SaveRoots(policies);
            return new(true);
        }
        if ((bool?)args["remove"] == true)
        {
            if (existing is null) return new(false, "目录已移除，请刷新。");
            var remaining = roots.Where(r=>r!=existing).ToArray();
            policies[device] = remaining;
            phoneGroups.SaveRoots(policies);
            if (!existing.QueryOnly)
                phoneGroups.Save(phoneGroups.Groups.Where(g=>g.Device!=device || !g.Delegated || g.IsOrganize ||
                    g.Paths.All(p=>PhoneWorkspaceGroups.Permits(remaining,p,g.Engines))).ToArray());
            return new(true);
        }
        if ((bool?)args["queryOnly"] == true)
        {
            var queryRoot = PhoneWorkspaceGroups.NewQueryRoot(path, remark, (string?)args["exclude"], roots);
            policies[device] = [..roots, queryRoot];
            phoneGroups.SaveRoots(policies);
            return new(true);
        }
        // Compatibility for old Link clients that explicitly registered engines per directory.
        path = PhoneWorkspaceGroups.Directories([path]).Single();
        var browseOnly = (bool?)args["browseOnly"]==true;
        var engines = args["engines"]?.Deserialize<string[]>() ?? [];
        if (path.Length <= 3 || path.Equals(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),StringComparison.OrdinalIgnoreCase)
            || (!browseOnly && engines.Length==0) || engines.Any(e=>!ManagedAgents.IsDelegatedEngine(e))
            || engines.Distinct(StringComparer.Ordinal).Count()!=engines.Length
            || roots.Any(r=> (r.Path+"\\").StartsWith(path+"\\",StringComparison.OrdinalIgnoreCase) ||
                (path+"\\").StartsWith(r.Path+"\\",StringComparison.OrdinalIgnoreCase))) return new(false,"请检查目录和 Agent");
        var root = new PhoneWorkspaceGroups.Root(path,engines,(bool?)args["create"]==true && !browseOnly,false,
            ((string?)args["exclude"]??"").Split(',',StringSplitOptions.TrimEntries|StringSplitOptions.RemoveEmptyEntries),
            browseOnly, remark);
        if (!PhoneWorkspaceGroups.ValidDirectory(root,path,engines)) return new(false,"目录不可用");
        policies[device] = [..roots,root];
        phoneGroups.SaveRoots(policies);
        return new(true);
    }

    private void EnsureDefaultDirectory(string device, JsonObject phone, JsonArray devices)
    {
        var policies = phoneGroups.Policies;
        var roots = policies.GetValueOrDefault(device, []);
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (!Path.IsPathFullyQualified(home)) return;
        var parent = Directory.CreateDirectory(Path.Combine(home, "XAGT"));
        if (parent.Attributes.HasFlag(FileAttributes.ReparsePoint)) return;
        // Windows project IDs use the final path component, so it must be unique per phone.
        var path = Directory.CreateDirectory(Path.Combine(parent.FullName, PhoneWorkspaceGroups.DefaultName(device))).FullName;
        var engines = PhoneWorkspaceGroups.DefaultEngines(phone, path, managed.List(), enabled,
            managed.CanSeedPhoneCli, managed.IsEngineAvailable);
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
        if (engines.Length == 0) return;
        var registered = managed.List().Where(a => a.Enabled && string.Equals(
            Path.TrimEndingDirectorySeparator(a.Project), Path.TrimEndingDirectorySeparator(path),
            StringComparison.OrdinalIgnoreCase)).Select(a => a.Engine).ToHashSet(StringComparer.Ordinal);
        var needsRegistration = saved == null || !saved.Paths.SequenceEqual([path]) ||
            !saved.Engines.SequenceEqual(engines) || !engines.All(registered.Contains);
        if (!needsRegistration) return;
        workspaceAccess.Read(devices);
        var project = ManagedAgents.ProjectId(path);
        if (!phoneGroups.Restricted.Contains(project)) phoneGroups.Save(phoneGroups.Groups, [project]);
        var (ready, keys) = PhoneWorkspaceGroups.RegisterDefaults(engines, engine => managed.IncludeWorkspace(engine,path));
        if (ready.Length == 0 || saved != null && saved.Paths.SequenceEqual([path]) &&
            saved.Engines.SequenceEqual(ready) && saved.Keys.SequenceEqual(keys)) return;
        phoneGroups.Replace(device, group, new(device,group,"默认工作区",[path],ready,keys,[],true,Operation:"save"));
    }

    private static Dictionary<string,string[]>? HistoryRoutes(JsonNode? queue)
    {
        if (queue?["historyRoutes"] is not JsonObject rows) return null;
        var result = new Dictionary<string,string[]>(StringComparer.Ordinal);
        foreach (var (engine, value) in rows)
        {
            if (value is not JsonArray ids) return null;
            var list = new List<string>(ids.Count);
            foreach (var id in ids)
            {
                if (id is not JsonValue text || !text.TryGetValue<string>(out var route) || route.Length == 0)
                    return null;
                list.Add(route);
            }
            result[engine] = list.ToArray();
        }
        return result;
    }

    private bool ValidExecutionRoute(string engine, string path)
    {
        if (!PhoneWorkspaceGroups.TrySafeProject(path, out _)) return false;
        var normalized = Path.TrimEndingDirectorySeparator(path);
        return !managed.List().Any(agent => !agent.Enabled &&
            string.Equals(agent.Engine, engine, StringComparison.OrdinalIgnoreCase) &&
            Path.TrimEndingDirectorySeparator(agent.Project).Equals(normalized, StringComparison.OrdinalIgnoreCase));
    }

    private static string HistoryValues(IEnumerable<string> values) => string.Join("\u001f", values);
    private static string HistoryKey(IReadOnlyDictionary<string,string[]> history) =>
        string.Join("\u001e", history.OrderBy(pair => pair.Key, StringComparer.Ordinal)
            .Select(pair => pair.Key + "\u001d" + string.Join("\u001c", pair.Value)));

    // A new launch on phone A must also refresh already configured projects on
    // phone B, without requiring B to edit its project or send a turn.
    private void RestoreWorkspaceHistory(JsonArray devices, IReadOnlyDictionary<string,string[]> history)
    {
        var enabled = managed.List().Where(agent => agent.Enabled && ManagedAgents.IsDelegatedEngine(agent.Engine))
            .Select(agent => agent.Engine).ToHashSet(StringComparer.Ordinal);
        var checks = new Dictionary<string,HistoryCheck>(StringComparer.Ordinal);
        foreach (var device in devices.OfType<JsonObject>())
        {
            if ((string?)device["deviceGrantId"] is not { Length: > 0 } id ||
                !CanManageDirectories(device, id)) continue;
            var engines = PhoneWorkspaceGroups.RemoteEngines(device, phoneGroups.Restricted);
            engines.IntersectWith(enabled);
            var requests = phoneGroups.Groups.Where(g => g.Device == id && g.IsOrganize)
                .Select(g => g.RequestId ?? "").ToArray();
            var check = new HistoryCheck(HistoryValues(requests), HistoryKey(history),
                HistoryValues(engines.Order(StringComparer.Ordinal)),
                HistoryValues(phoneGroups.Restricted.Order(StringComparer.Ordinal)));
            checks[id] = check;
            if (historyChecks.GetValueOrDefault(id) == check || requests.Length == 0 || engines.Count == 0)
                continue;
            phoneGroups.RestoreHistory(id, history, engines, ValidExecutionRoute);
        }
        historyChecks.Clear();
        foreach (var pair in checks) historyChecks[pair.Key] = pair.Value;
    }

    private async Task ApplyPhoneDirectoriesAsync(JsonArray? devices,CancellationToken cancellation)
    {
        if (devices == null) return;
        foreach (var d in devices.OfType<JsonObject>())
        {
            if ((string?)d["state"] != "ACTIVE" || (bool?)d["grantActive"] != true ||
                (bool?)d["botWorkspaceSelection"] == true || (string?)d["deviceGrantId"] is not { Length: > 0 } device) continue;
            try { EnsureDefaultDirectory(device, d, devices); }
            catch (Exception e) when (e is IOException or InvalidOperationException or UnauthorizedAccessException)
            { Console.Error.WriteLine("无法配置默认工作区：" + e.GetType().Name); }
        }
        var queue = await OwnerAsync(HttpMethod.Get,"workspace-groups",null,cancellation);
        if (HistoryRoutes(queue) is { } history) RestoreWorkspaceHistory(devices, history);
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
        var groups = phoneGroups.Groups.Where(g => active.Contains(g.Device) && (!g.Delegated || g.IsOrganize ||
            g.Paths.All(p=>PhoneWorkspaceGroups.Permits(policies.GetValueOrDefault(g.Device,[]),p,g.Engines)))).ToArray();
        var changed = groups.Length != phoneGroups.Groups.Length;
        var agents = managed.List().ToDictionary(a => a.Key);
        for (var i = 0; i < groups.Length; i++)
        {
            var group = groups[i];
            if (group.IsOrganize)
            {
                if (group.Grants.Length == 0 && group.Keys.Length == 0) continue;
                groups[i] = group with { Grants = [], Keys = [] };
                changed = true;
                continue;
            }
            if (group.Keys.Length == 0) continue;
            var resolved = new List<LaunchScope>();
            var phone = group.GroupId == "dir:system-default" && group.Paths.Length == 1
                ? devices.OfType<JsonObject>().FirstOrDefault(d => (string?)d["deviceGrantId"] == group.Device) : null;
            foreach (var key in group.Keys)
            {
                if (!agents.TryGetValue(key, out var agent) || !agent.Enabled ||
                    !group.Paths.Contains(Path.TrimEndingDirectorySeparator(agent.Project), StringComparer.OrdinalIgnoreCase) ||
                    !group.Engines.Contains(agent.Engine)) continue;
                var scope = ScopeFor(agent, source, available);
                if (scope == null && phone != null)
                    scope = PhoneWorkspaceGroups.ReadOnlyDefault(phone, group.Paths[0], agent);
                if (scope != null) resolved.Add(scope);
            }
            // The private phone folder has independent transports. Other groups
            // rely on complete, positionally indexed path/engine pairs.
            if (resolved.Count != group.Keys.Length && phone == null) resolved.Clear();
            if (group.Grants.SequenceEqual(resolved)) continue;
            groups[i] = group with { Grants = resolved.ToArray() };
            changed = true;
        }
        if (changed) phoneGroups.Save(groups);
    }

    // Group tombstones remain private after revocation. Keep the registration
    // and history on disk without opening a bridge for a retired phone.
    private HashSet<string>? InactivePhoneWorkspaces(JsonArray? devices)
    {
        if (devices == null) return null;
        var active = devices.OfType<JsonObject>()
            .Where(d => (string?)d["state"] == "ACTIVE" && (bool?)d["grantActive"] == true).ToArray();
        var owners = active.Select(d => (string?)d["deviceGrantId"]).ToHashSet();
        var inactive = phoneGroups.Restricted.ToHashSet(StringComparer.Ordinal);
        inactive.ExceptWith(phoneGroups.Groups.Where(g => owners.Contains(g.Device)).SelectMany(g => g.Ids()));
        foreach (var d in active)
            if (d["launchScopes"] is JsonArray scopes)
                foreach (var scope in scopes.OfType<JsonObject>())
                    if ((string?)scope["projectId"] is string id) inactive.Remove(id);
        return inactive;
    }

    private ManagedAgents.PreparedRoute[] PreparedRoutes(JsonArray? devices)
    {
        if (devices == null) return [];
        var restricted = phoneGroups.Restricted;
        var registrations = managed.List();
        var routes = new Dictionary<string,ManagedAgents.PreparedRoute>(StringComparer.Ordinal);
        static bool SamePath(string first, string second) =>
            Path.TrimEndingDirectorySeparator(first).Equals(Path.TrimEndingDirectorySeparator(second),
                StringComparison.OrdinalIgnoreCase);
        foreach (var device in devices.OfType<JsonObject>())
        {
            if ((string?)device["deviceGrantId"] is not { Length: > 0 } deviceId) continue;
            var primary = phoneGroups.Groups.FirstOrDefault(g => g.Device == deviceId &&
                g.GroupId == "dir:system-default")?.Paths.FirstOrDefault();
            // Only consume previously prepared pairs. Removing a search root does
            // not delete projects or grant the right to prepare another path.
            var permitted = PhoneWorkspaceGroups.RemoteEngines(device, restricted, listed: true,
                defaultProject: primary is null ? null : ManagedAgents.ProjectId(primary));
            if (permitted.Count == 0) continue;
            foreach (var group in phoneGroups.Groups.Where(g => g.Device == deviceId && g.IsOrganize && g.Delegated))
            {
                foreach (var path in group.Paths)
                {
                    var engines = group.PreparedFor(path);
                    if (engines.Length == 0 || !PhoneWorkspaceGroups.TrySafeProject(path, out _)) continue;
                    foreach (var engine in engines.Distinct(StringComparer.Ordinal))
                    {
                        if (!ManagedAgents.IsDelegatedEngine(engine) || !permitted.Contains(engine)) continue;
                        var id = PhoneWorkspaceGroups.WorkspaceId(engine, path);
                        if (!restricted.Contains(id) || routes.ContainsKey(id)) continue;
                        var seed = registrations.Where(row => row.Enabled &&
                                row.Engine.Equals(engine, StringComparison.OrdinalIgnoreCase) &&
                                ((primary is not null && SamePath(row.Project, primary)) ||
                                 (!restricted.Contains(ManagedAgents.WorkspaceProjectId(row.Engine, row.Project)) &&
                                  !restricted.Contains(ManagedAgents.ProjectId(row.Project)))))
                            .OrderByDescending(row => SamePath(row.Project, path))
                            .ThenByDescending(row => primary is not null && SamePath(row.Project, primary))
                            .FirstOrDefault();
                        if (seed is null) continue;
                        var key = ManagedAgents.WorkspaceRouteKey(engine, path);
                        if (registrations.Any(row => row.Key == key)) continue;
                        routes[id] = new(key, engine, path, id, seed.Executable, seed.Model,
                            SamePath(seed.Project, path) && seed.SkipPermissions, seed.Provider);
                    }
                }
            }
        }
        return routes.Values.ToArray();
    }

    private async Task PublishPhoneGroupsAsync(JsonArray? devices, CancellationToken cancellation)
    {
        var restricted = phoneGroups.Restricted;
        var policies = phoneGroups.Policies;
        var agents = managed.List();
        var enabledAgents = agents.Where(a => a.Enabled && ManagedAgents.IsDelegatedEngine(a.Engine)).ToArray();
        var activeEngines = enabledAgents.Select(a => a.Engine).ToHashSet(StringComparer.Ordinal);
        var groups = phoneGroups.Groups.Where(g => g.GroupId.StartsWith("dir:", StringComparison.Ordinal)).ToArray();
        var catalogs = new Dictionary<string, object[]>(StringComparer.Ordinal);
        var satisfiedWaits = new List<(string Device,string Group)>();
        foreach (var device in devices?.OfType<JsonObject>() ?? [])
        {
            if ((string?)device["state"] != "ACTIVE" || (bool?)device["grantActive"] != true ||
                (bool?)device["botWorkspaceSelection"] == true ||
                (string?)device["deviceGrantId"] is not { Length: > 0 } deviceId) continue;
            var granted = device["launchScopes"]?.Deserialize<LaunchScope[]>(LinkProtocol.Json) ?? [];
            var grantedScopes = granted.ToHashSet();
            var grantedIds = granted.Select(scope => scope.ProjectId).ToHashSet(StringComparer.Ordinal);
            var permitted = PhoneWorkspaceGroups.RemoteEngines(device, restricted);
            permitted.IntersectWith(activeEngines);
            var roots = policies.GetValueOrDefault(deviceId, []);
            var listed = PhoneWorkspaceGroups.RemoteEngines(device, restricted, listed: true,
                defaultProject: PhoneWorkspaceGroups.DefaultName(deviceId));
            listed.IntersectWith(activeEngines);
            var deviceGroups = groups.Where(g => g.Device == deviceId).ToArray();
            var rows = new List<Dictionary<string,object?>>();
            foreach (var group in deviceGroups)
            {
                var key = group.GroupId.StartsWith("dir:", StringComparison.Ordinal) ? group.GroupId[4..] : group.GroupId;
                if (group.Hidden || group.PcEngine is string pc &&
                    (!listed.Contains(pc) || !PhoneWorkspaceGroups.TrySafeProject(group.Paths[0], out _))) continue;
                if (group.IsOrganize)
                {
                    var ids = group.Ids();
                    var availableByPath = new Dictionary<string,string[]>(StringComparer.Ordinal);
                    foreach (var path in group.Paths)
                        availableByPath[path] = group.PcEngine is string chosen ? [chosen] :
                            (PhoneWorkspaceGroups.Listed(roots, path) ? listed : permitted)
                            .Order(StringComparer.Ordinal).ToArray();
                    var targets = group.Registered()
                        .OrderBy(pair => pair.Path, StringComparer.Ordinal)
                        .ThenBy(pair => pair.Engine, StringComparer.Ordinal)
                        .Select(pair => new Dictionary<string,string>
                        {
                            ["path"] = pair.Path, ["engineId"] = pair.Engine,
                            ["projectId"] = PhoneWorkspaceGroups.WorkspaceId(pair.Engine, pair.Path),
                        }).ToArray();
                    var preparedReady = ids.IsSubsetOf(grantedIds);
                    var ready = true;
                    if (organizeWaits.TryGetValue((deviceId, group.GroupId), out var wait))
                    {
                        if (wait.RequestId == (group.RequestId ?? "") && wait.Expires > DateTimeOffset.UtcNow)
                        {
                            ready = wait.Ids.IsSubsetOf(grantedIds);
                            if (ready) satisfiedWaits.Add((deviceId, group.GroupId));
                        }
                        else organizeWaits.Remove((deviceId, group.GroupId));
                    }
                    rows.Add(new Dictionary<string,object?>
                    {
                        ["group"] = key, ["name"] = group.Name, ["operation"] = "organize",
                        ["requestId"] = group.RequestId ?? "", ["delegated"] = group.PcEngine == null && group.Delegated,
                        ["paths"] = group.Paths, ["engines"] = Array.Empty<string>(),
                        ["prepared"] = group.Prepared ?? new Dictionary<string,string[]>(),
                        ["availableByPath"] = availableByPath,
                        ["preparedReady"] = preparedReady, ["ready"] = ready,
                        ["projectIds"] = ids.Order(StringComparer.Ordinal).ToArray(), ["targets"] = targets,
                    });
                    continue;
                }
                var grants = group.Grants;
                var targetsLegacy = new List<Dictionary<string,string>>();
                if (grants.Length > 0 && group.Engines.Length > 0)
                {
                    for (var i = 0; i < grants.Length; i++)
                    {
                        var pathIndex = i / group.Engines.Length;
                        if (pathIndex >= group.Paths.Length) continue;
                        var grant = grants[i];
                        targetsLegacy.Add(new Dictionary<string,string>
                        {
                            ["path"] = group.Paths[pathIndex], ["engineId"] = grant.EngineId,
                            ["projectId"] = grant.ProjectId, ["backendStoreId"] = grant.BackendStoreId,
                        });
                    }
                }
                rows.Add(new Dictionary<string,object?>
                {
                    ["group"] = key, ["name"] = group.Name, ["operation"] = group.Kind,
                    ["requestId"] = group.RequestId ?? "", ["delegated"] = group.Delegated,
                    ["paths"] = group.Paths, ["engines"] = group.Engines,
                    ["targets"] = targetsLegacy.ToArray(),
                    ["projectIds"] = grants.Select(grant => grant.ProjectId).Distinct(StringComparer.Ordinal).ToArray(),
                    ["ready"] = grants.Length > 0 && grants.All(grantedScopes.Contains),
                });
            }
            var groupedPaths = deviceGroups.Where(g => g.PcEngine == null).SelectMany(g => g.Paths)
                .Select(Path.TrimEndingDirectorySeparator).ToHashSet(StringComparer.OrdinalIgnoreCase);
            var existingByPath = new Dictionary<string,Dictionary<string,HashSet<string>>>(StringComparer.OrdinalIgnoreCase);
            foreach (var agent in enabledAgents)
            {
                var projectPath = Path.TrimEndingDirectorySeparator(agent.Project);
                if (projectPath.Equals(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                        StringComparison.OrdinalIgnoreCase) || groupedPaths.Contains(projectPath) || deviceGroups.Any(g => g.PcEngine == agent.Engine &&
                    g.Paths.Contains(projectPath, StringComparer.OrdinalIgnoreCase))) continue;
                var projectId = ManagedAgents.ProjectId(agent.Project);
                if (!grantedScopes.Any(scope => scope.ProjectId == projectId && scope.EngineId == agent.Engine)) continue;
                if (!existingByPath.TryGetValue(projectPath, out var enginesByPath))
                    existingByPath[projectPath] = enginesByPath = new(StringComparer.OrdinalIgnoreCase);
                var entry = enginesByPath.GetValueOrDefault(agent.Engine) ?? (enginesByPath[agent.Engine] = new(StringComparer.Ordinal));
                entry.Add(agent.Engine);
            }
            foreach (var (projectPath, enginesByPath) in existingByPath)
            {
                var engines = enginesByPath.Keys.Order(StringComparer.Ordinal).ToArray();
                var projectId = ManagedAgents.ProjectId(projectPath);
                rows.Add(new Dictionary<string,object?>
                {
                    ["group"] = "", ["name"] = Path.GetFileName(projectPath), ["operation"] = "existing",
                    ["requestId"] = "", ["delegated"] = false,
                    ["paths"] = new[] { projectPath }, ["engines"] = engines,
                    ["targets"] = engines.Select(engine => new Dictionary<string,string>
                    {
                        ["path"] = projectPath, ["engineId"] = engine, ["projectId"] = projectId,
                    }).ToArray(),
                    ["projectIds"] = new[] { projectId }, ["ready"] = true,
                });
            }
            catalogs[deviceId] = rows.ToArray();
        }
        await OwnerAsync(HttpMethod.Post, "workspace-groups",
            new { catalogs, synced = true, directoryRequests = true, onDemand = true }, cancellation);
        foreach (var entry in satisfiedWaits) organizeWaits.Remove(entry);
    }

    private static string[] AccessRequests(JsonArray? devices, JsonNode? queue)
    {
        var eligible = devices?.OfType<JsonObject>()
            .Where(d => CanManageDirectories(d, (string?)d["deviceGrantId"]))
            .Select(d => (string)d["deviceGrantId"]!).ToHashSet(StringComparer.Ordinal) ?? [];
        return (queue?["accessRequests"] as JsonArray)?.OfType<JsonValue>()
            .Select(v => v.GetValue<string>()).Where(eligible.Contains).Distinct().ToArray() ?? [];
    }

    private async Task RefreshDirectoryRequestsAsync(JsonArray? devices, CancellationToken cancellation)
    {
        try
        {
            var queue = await OwnerAsync(HttpMethod.Get, "workspace-groups", null, cancellation);
            directoryRequests = AccessRequests(devices, queue);
        }
        catch (HttpRequestException) { }
    }

    private async Task<LinkReply> PhoneRequestsAsync(CancellationToken cancellation)
    {
        var devices = await OwnerAsync(HttpMethod.Get, "devices", null, cancellation) as JsonArray;
        JsonNode? bot;
        try { bot = await OwnerAsync(HttpMethod.Get, "bot-workspace-requests", null, cancellation); }
        catch (HttpRequestException) { bot = null; }
        JsonNode? queue = null;
        try { queue = await OwnerAsync(HttpMethod.Get, "workspace-groups", null, cancellation); }
        catch (HttpRequestException) { }
        var accessRequests = AccessRequests(devices, queue);
        return new(true, Data: new JsonObject
        {
            ["roots"] = JsonSerializer.SerializeToNode(phoneGroups.Policies, LinkProtocol.Json),
            ["phones"] = JsonSerializer.SerializeToNode(devices?.OfType<JsonObject>()
                .Select(d => new { id = (string?)d["deviceGrantId"], label = (string?)d["label"] })),
            ["bot"] = bot,
            ["groups"] = JsonSerializer.SerializeToNode(phoneGroups.Groups, LinkProtocol.Json),
            ["accessRequests"] = JsonSerializer.SerializeToNode(accessRequests, LinkProtocol.Json)
        });
    }

    private static bool CanManageDirectories(JsonObject device, string? id) =>
        !string.IsNullOrEmpty(id) && (string?)device["deviceGrantId"] == id &&
        (string?)device["state"] == "ACTIVE" && (bool?)device["grantActive"] == true &&
        (bool?)device["botWorkspaceSelection"] != true;

    private async Task<LinkReply> AcknowledgePhoneDirectoryAsync(LinkRequest request, CancellationToken cancellation)
    {
        var device = request.Id is { Length: > 0 } id ? id : (string?)request.Args?["device"];
        if (string.IsNullOrEmpty(device)) return new(false, "INVALID_REQUEST");
        var devices = await OwnerAsync(HttpMethod.Get, "devices", null, cancellation) as JsonArray;
        if (devices == null || !devices.OfType<JsonObject>().Any(d => CanManageDirectories(d, device)))
            return new(false, "设备未获授权");
        await OwnerAsync(HttpMethod.Post, "workspace-groups",
            new { operation = "acknowledgeAccess", device }, cancellation);
        directoryRequests = directoryRequests.Where(id => id != device).ToArray();
        return new(true, Data: new JsonObject { ["ok"] = true });
    }


    private async Task<LinkReply> DecidePhoneWorkspaceAsync(LinkRequest request, CancellationToken cancellation)
    {
        if (request.Id is not { Length: > 0 } device || request.Args is not JsonObject args ||
            (string?)args["id"] is not { } id || args["allow"] is not JsonValue flag ||
            !flag.TryGetValue<bool>(out var allow)) return new(false, "INVALID_REQUEST");
        var devices = await OwnerAsync(HttpMethod.Get, "devices", null, cancellation) as JsonArray;
        if (devices == null || !devices.OfType<JsonObject>().Any(d =>
                (string?)d["deviceGrantId"] == device && (string?)d["state"] == "ACTIVE" &&
                (bool?)d["grantActive"] != false && (bool?)d["botWorkspaceSelection"] != true))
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
        var history = HistoryRoutes(queue);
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
        if (!allow)
        {
            await OwnerAsync(HttpMethod.Post, "workspace-groups",
                new { device, id, state = "REJECTED" }, cancellation);
            return new(true);
        }
        var operation = (string?)proposal["operation"] ?? "save";
        var requestId = (string?)proposal["requestId"];
        var name = (string?)proposal["name"] ?? "";
        var existingGroup = phoneGroups.Groups.FirstOrDefault(g => g.Device == device && g.GroupId == group);
        if (group.StartsWith(PhoneWorkspaceGroups.PcPrefix, StringComparison.Ordinal) &&
            (operation != "prepare" || existingGroup is not { PcEngine: not null, Hidden: false }))
            return new(false, "请在电脑上管理此工作区");
        PhoneWorkspaceGroups.Group? replacement = null;
        switch (operation)
        {
            case "save":
            {
                var paths = PhoneWorkspaceGroups.Directories(
                    PhoneWorkspaceGroups.RequireStrings(proposal["paths"], "目录申请无效"));
                var engines = PhoneWorkspaceGroups.RequireStrings(proposal["engines"], "目录申请无效")
                    .Distinct(StringComparer.Ordinal).ToArray();
                if (engines.Length == 0 || engines.Any(e => !ManagedAgents.IsDelegatedEngine(e)))
                    return new(false, "目录包含不支持的 Agent");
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
                replacement = new(device, group, name, paths, engines, keys, [], true, requestId, "save");
                break;
            }
            case "organize":
            {
                if (!devices.OfType<JsonObject>().Any(d => CanManageDirectories(d, device)))
                    return new(false, "设备未获授权");
                var paths = PhoneWorkspaceGroups.SafeDirectories(
                    PhoneWorkspaceGroups.RequireStrings(proposal["paths"], "目录申请无效"));
                var engines = PhoneWorkspaceGroups.RequireStrings(proposal["engines"], "目录申请无效");
                if (engines.Length != 0 || name.Length == 0 || name.Length > 80) return new(false, "项目设置无效");
                if (existingGroup is { Delegated: false }) return new(false, "工作区不可用");
                var prepared = new Dictionary<string,string[]>(StringComparer.Ordinal);
                if (existingGroup is not null)
                    foreach (var path in paths)
                    {
                        var priorPath = existingGroup.Paths.FirstOrDefault(item =>
                            item.Equals(path, StringComparison.OrdinalIgnoreCase));
                        if (priorPath is null) continue;
                        var kept = existingGroup.IsOrganize ? existingGroup.PreparedFor(priorPath) : existingGroup.Engines;
                        if (kept.Length > 0)
                            prepared[path] = kept.Distinct(StringComparer.Ordinal).ToArray();
                    }
                replacement = new(device, group, name, paths, [], [], [], true, requestId, "organize", prepared);
                phoneGroups.Save(phoneGroups.Groups, replacement.Ids());
                organizeWaits.Remove((device, group));
                if (history is not null)
                {
                    var deviceObj = devices.OfType<JsonObject>().First(d => (string?)d["deviceGrantId"] == device);
                    var permitted = PhoneWorkspaceGroups.RemoteEngines(deviceObj, phoneGroups.Restricted);
                    var enabled = managed.List().Where(a => a.Enabled && ManagedAgents.IsDelegatedEngine(a.Engine))
                        .Select(a => a.Engine).ToHashSet(StringComparer.Ordinal);
                    permitted.IntersectWith(enabled);
                    var next = phoneGroups.Groups.Where(g => g.Device != device || g.GroupId != group)
                        .Append(replacement).ToArray();
                    var before = next.Where(g => g.Device == device).SelectMany(g => g.Ids())
                        .ToHashSet(StringComparer.Ordinal);
                    if (PhoneWorkspaceGroups.Group.RestoreHistory(next, phoneGroups.Restricted, device,
                            history, permitted, ValidExecutionRoute, out var restored))
                    {
                        phoneGroups.Save(restored, replacement.Ids());
                        replacement = restored.First(g => g.Device == device && g.GroupId == group);
                        var restoredIds = restored.Where(g => g.Device == device).SelectMany(g => g.Ids())
                            .ToHashSet(StringComparer.Ordinal);
                        restoredIds.ExceptWith(before);
                        if (restoredIds.Count > 0)
                            organizeWaits[(device, group)] = (requestId ?? "", restoredIds,
                                DateTimeOffset.UtcNow.AddSeconds(15));
                    }
                }
                break;
            }
            case "prepare":
            {
                if (!devices.OfType<JsonObject>().Any(d => CanManageDirectories(d, device)))
                    return new(false, "设备未获授权");
                var paths = PhoneWorkspaceGroups.SafeDirectories(
                    PhoneWorkspaceGroups.RequireStrings(proposal["paths"], "目录申请无效"));
                var engines = PhoneWorkspaceGroups.RequireStrings(proposal["engines"], "目录申请无效");
                if (paths.Length != 1 || engines.Length != 1) return new(false, "项目申请无效");
                var path = paths[0];
                var engine = engines[0];
                if (!ManagedAgents.IsDelegatedEngine(engine)) return new(false, "不支持此 Agent");
                if (existingGroup is not { IsOrganize: true, Delegated: true } previous ||
                    !previous.Paths.Any(item => item.Equals(path, StringComparison.OrdinalIgnoreCase)))
                    return new(false, "项目未保存，请刷新。");
                var restricted = phoneGroups.Restricted;
                var enabledEngines = managed.List().Where(a => a.Enabled).Select(a => a.Engine)
                    .ToHashSet(StringComparer.Ordinal);
                var deviceObj = devices.OfType<JsonObject>().First(d => (string?)d["deviceGrantId"] == device);
                if (previous.PcEngine != null && (previous.Hidden || previous.PcEngine != engine))
                    return new(false, "工作区与 Agent 不匹配");
                var listed = previous.PcEngine != null || PhoneWorkspaceGroups.Listed(phoneGroups.Policies.GetValueOrDefault(device, []), path);
                var permitted = PhoneWorkspaceGroups.RemoteEngines(deviceObj, restricted, listed,
                    PhoneWorkspaceGroups.DefaultName(device));
                permitted.IntersectWith(enabledEngines);
                if (!permitted.Contains(engine)) return new(false, "此 Agent 未获得授权");
                if (!ValidExecutionRoute(engine, path))
                    return new(false, "所选目录或 Agent 不可用");
                var prepared = new Dictionary<string,string[]>(StringComparer.Ordinal);
                foreach (var savedPath in previous.Paths)
                {
                    var kept = previous.PreparedFor(savedPath);
                    if (kept.Length > 0) prepared[savedPath] = kept.Distinct(StringComparer.Ordinal).ToArray();
                }
                var existingPath = previous.Paths.First(item =>
                    item.Equals(path, StringComparison.OrdinalIgnoreCase));
                var added = prepared.TryGetValue(existingPath, out var current)
                    ? current.ToList() : [];
                if (!added.Contains(engine, StringComparer.Ordinal)) added.Add(engine);
                prepared[existingPath] = added.Order(StringComparer.Ordinal).ToArray();
                replacement = previous with { Prepared = prepared, RequestId = requestId };
                phoneGroups.Save(phoneGroups.Groups,
                    [PhoneWorkspaceGroups.WorkspaceId(engine, existingPath)]);
                break;
            }
            case "remove":
                if (existingGroup is null) return new(false, "工作区已移除");
                replacement = null;
                break;
            default:
                return new(false, "不支持的目录操作");
        }
        await OwnerAsync(HttpMethod.Post, "workspace-groups",
            new { device, id, state = "SYNCING" }, cancellation);
        if (replacement is not null)
            phoneGroups.Save(phoneGroups.Groups, replacement.Ids());
        phoneGroups.Replace(device, group, replacement);
        return new(true);
    }
}
