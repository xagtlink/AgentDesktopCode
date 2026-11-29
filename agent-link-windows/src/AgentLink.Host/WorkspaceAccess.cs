using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

internal sealed class WorkspaceAccess
{
    private readonly string file = Path.Combine(LinkProtocol.Root, "phone-workspaces.json");
    private readonly string pendingFile = Path.Combine(LinkProtocol.Root, "phone-workspace-pending.json");
    private HashSet<LaunchScope>? selection;
    private HashSet<string>? pending;

    internal sealed record ManualWorkspace(string Engine, string Directory);
    private readonly string manualFile = Path.Combine(LinkProtocol.Root, "phone-workspace-folders.json");
    internal ManualWorkspace[] Manual => File.Exists(manualFile)
        ? JsonSerializer.Deserialize<ManualWorkspace[]>(File.ReadAllBytes(manualFile), LinkProtocol.Json) ?? [] : [];

    internal void AddFolder(string engine, string directory)
    {
        if (engine is not ("claude" or "codex" or "opencode" or "devin" or "codex-desktop" or "claude-desktop"))
            throw new IOException("请选择工作区所属的 Agent。");
        if (!Path.IsPathFullyQualified(directory)) throw new IOException("请选择本机目录。");
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        if (full.StartsWith(@"\\") || full.Length > 1024 || !Directory.Exists(full)) throw new IOException("本机目录不存在。");
        var folders = Manual;
        if (folders.Any(item => item.Engine == engine && string.Equals(item.Directory, full, StringComparison.OrdinalIgnoreCase))) return;
        LinkIdentity.SaveAtomic(manualFile, JsonSerializer.SerializeToUtf8Bytes(folders.Append(new(engine, full)), LinkProtocol.Json));
    }

    internal IReadOnlySet<string> Pending => pending ??= File.Exists(pendingFile)
        ? JsonSerializer.Deserialize<string[]>(File.ReadAllBytes(pendingFile), LinkProtocol.Json)?.ToHashSet(StringComparer.Ordinal) ?? []
        : [];

    internal void SetPending(string key, bool enabled)
    {
        var next = Pending.ToHashSet(StringComparer.Ordinal);
        var changed = enabled ? next.Add(key) : next.Remove(key);
        if (!changed) return;
        LinkIdentity.SaveAtomic(pendingFile, JsonSerializer.SerializeToUtf8Bytes(next, LinkProtocol.Json));
        pending = next;
    }

    internal IReadOnlySet<LaunchScope> Read(JsonArray? devices)
    {
        if (selection is not null) return selection;
        if (File.Exists(file))
        {
            selection = JsonSerializer.Deserialize<LaunchScope[]>(File.ReadAllBytes(file), LinkProtocol.Json)?.ToHashSet()
                ?? throw new IOException("不能读取手机工作区授权。");
            return selection;
        }
        if (devices is null) throw new IOException("暂时无法读取现有手机授权。");
        // An upgrade adopts grants already held by paired phones.
        var existing = devices.OfType<JsonObject>()
            .Where(device => device["state"]?.GetValue<string>() == "ACTIVE")
            .SelectMany(device => device["launchScopes"]?.Deserialize<LaunchScope[]>(LinkProtocol.Json) ?? [])
            .ToHashSet();
        Save(existing);
        return selection!;
    }

    internal void Set(LaunchScope scope, bool enabled, JsonArray? devices)
    {
        var updated = Read(devices).ToHashSet();
        if (enabled && !updated.Contains(scope) && updated.Count >= 100)
            throw new IOException("可启用的手机工作区已达到上限。");
        if (enabled) updated.Add(scope); else updated.Remove(scope);
        Save(updated);
    }

    private void Save(HashSet<LaunchScope> updated)
    {
        LinkIdentity.SaveAtomic(file, JsonSerializer.SerializeToUtf8Bytes(updated, LinkProtocol.Json));
        selection = updated;
    }
}
