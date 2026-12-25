using System.IO;
using System.Text.Json.Nodes;

namespace AgentLink;

internal sealed record AcpDiscoveryCandidate(
    string Id, string DisplayName, string ProviderCommand, string? ProductId,
    string? Workspace, bool Available);

internal static class EngineCatalog
{
    private static readonly string[] MacOrder =
        ["claude", "codex", "claude-desktop", "codex-desktop", "acp-grok-cli", "grok"];
    private static readonly string[] NativeDisplay =
        ["codex-desktop", "codex", "claude-desktop", "claude", "opencode", "devin"];
    private static readonly string[] NativeRegistration =
        ["claude", "codex", "opencode", "pi", "devin"];
    private static readonly SemaphoreSlim gate = new(1, 1);
    private static IReadOnlyList<AcpDiscoveryCandidate> candidates = [];
    private static IReadOnlySet<string> registered = new HashSet<string>(StringComparer.Ordinal);
    private static DateTimeOffset loadedAt = DateTimeOffset.MinValue;

    internal static IReadOnlyList<AcpDiscoveryCandidate> Candidates => candidates;

    internal static bool IsAcp(string engine) =>
        engine.StartsWith("acp-", StringComparison.Ordinal) && engine.Length > 4;

    internal static bool IsDelegated(string engine) =>
        engine is "codex" or "claude" or "codex-desktop" or "claude-desktop" or "grok" || IsAcp(engine);

    internal static bool Shows(string engine) => engine is not ("pi" or "sage-pi");

    internal static string Product(string engine) => engine switch
    {
        "acp-grok-cli" or "acp-cursor" => "grok",
        "acp-gemini" => "gemini",
        _ => engine,
    };

    internal static string? Tint(string engine) => TrayMenuModel.EngineTint(Product(engine));

    internal static string Name(string engine)
    {
        var candidate = candidates.FirstOrDefault(item =>
            string.Equals(item.Id, engine, StringComparison.Ordinal));
        if (!string.IsNullOrWhiteSpace(candidate?.DisplayName) && IsAcp(engine))
            return candidate.DisplayName;
        return engine switch
        {
            "claude" => "Claude Code CLI",
            "claude-desktop" => "Claude 桌面版",
            "codex" => "Codex CLI",
            "codex-desktop" => "Codex 桌面版",
            "opencode" => "OpenCode",
            "devin" => "Devin",
            "acp-grok-cli" or "acp-cursor" => "Grok Build CLI",
            "acp-gemini" => "Gemini CLI",
            "grok" => "Grok Build Desktop",
            "gemini" => "Gemini CLI",
            "pi" => "Sage Pi",
            _ => TrayMenuModel.ManagedEngineName(engine),
        };
    }

    internal static void ObserveManaged(IEnumerable<ManagedAgent> managed)
    {
        var next = managed.Where(item => item.Enabled).Select(item => item.Engine)
            .Where(engine => engine.Length > 0).ToHashSet(StringComparer.Ordinal);
        registered = next;
    }

    internal static void RefreshFromDisk()
    {
        try
        {
            var path = Path.Combine(LinkProtocol.Root, "acp-discovery.json");
            if (!File.Exists(path)) { candidates = []; return; }
            var rows = JsonNode.Parse(File.ReadAllText(path)) as JsonArray ?? [];
            var next = new List<AcpDiscoveryCandidate>();
            foreach (var row in rows.OfType<JsonObject>())
            {
                var id = row["id"]?.GetValue<string>();
                var command = row["providerCommand"]?.GetValue<string>();
                if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(command)) continue;
                var available = Path.IsPathFullyQualified(command) && File.Exists(command);
                next.Add(new(id, row["displayName"]?.GetValue<string>() ?? Name(id), command,
                    row["productId"]?.GetValue<string>(), row["workspace"]?.GetValue<string>(), available));
            }
            candidates = next;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or
            System.Text.Json.JsonException or InvalidOperationException) { }
    }

    internal static async Task RefreshAsync(bool force = false)
    {
        if (!force && DateTimeOffset.UtcNow - loadedAt < TimeSpan.FromSeconds(3)) return;
        await gate.WaitAsync();
        try
        {
            if (!force && DateTimeOffset.UtcNow - loadedAt < TimeSpan.FromSeconds(3)) return;
            try
            {
                var reply = await LinkProtocol.CallAsync(new("acpDiscovery"));
                if (reply.Ok && reply.Data is JsonObject data)
                {
                    var next = new List<AcpDiscoveryCandidate>();
                    foreach (var row in data["candidates"]?.AsArray().OfType<JsonObject>() ?? [])
                    {
                        var id = AsText(row["id"]);
                        var command = AsText(row["providerCommand"]);
                        if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(command)) continue;
                        next.Add(new(id, AsText(row["displayName"]) ?? Name(id), command,
                            AsText(row["productId"]), AsText(row["workspace"]),
                            (bool?)row["available"] == true));
                    }
                    candidates = next;
                    registered = (data["registered"]?.AsArray() ?? [])
                        .Select(node => AsText(node)).Where(id => !string.IsNullOrWhiteSpace(id))
                        .Select(id => id!).ToHashSet(StringComparer.Ordinal);
                }
                else RefreshFromDisk();
            }
            catch (Exception error) when (error is IOException or TimeoutException
                or OperationCanceledException or System.Text.Json.JsonException)
            {
                RefreshFromDisk();
            }
            finally { loadedAt = DateTimeOffset.UtcNow; }
        }
        finally { gate.Release(); }
    }

    internal static bool UnifiedGrok =>
        registered.Contains("acp-grok-cli") &&
        candidates.Any(item => item.Id == "acp-grok-cli" && item.Available);

    internal static IReadOnlyList<string> VisibleEngines(
        IEnumerable<string>? sessions = null, IEnumerable<ManagedAgent>? managed = null)
    {
        var ids = new List<string>();
        ids.AddRange(NativeDisplay);
        if (managed is not null) ids.AddRange(managed.Select(item => item.Engine));
        if (sessions is not null) ids.AddRange(sessions);
        ids.AddRange(registered);
        foreach (var candidate in candidates)
            if (candidate.Available || registered.Contains(candidate.Id)) ids.Add(candidate.Id);
        return Order(ids);
    }

    internal static IReadOnlyList<string> RegistrationEngines(IEnumerable<ManagedAgent>? managed = null)
    {
        var ids = new List<string>();
        ids.AddRange(NativeRegistration);
        ids.AddRange(["claude-desktop", "codex-desktop", "grok"]);
        if (managed is not null) ids.AddRange(managed.Select(item => item.Engine));
        foreach (var candidate in candidates)
            if (candidate.Available) ids.Add(candidate.Id);
        return Order(ids, hidePi: false);
    }

    internal static IReadOnlyList<string> DirectoryEngines(IEnumerable<ManagedAgent>? managed = null) =>
        ActivePhoneEngines(managed);

    internal static IReadOnlyList<string> PhoneEngines(IEnumerable<ManagedAgent>? managed = null) =>
        ActivePhoneEngines(managed);

    private static IReadOnlyList<string> ActivePhoneEngines(IEnumerable<ManagedAgent>? managed)
    {
        var active = (managed ?? []).Where(item => item.Enabled).Select(item => item.Engine)
            .Distinct(StringComparer.Ordinal).ToList();
        string[] builtIn = ["codex", "claude", "codex-desktop", "claude-desktop", "grok"];
        var ids = builtIn.Where(active.Contains).ToList();
        ids.AddRange(active.Where(IsAcp).Order(StringComparer.Ordinal));
        return Order(ids);
    }

    internal static bool CanStartPhone(string engine, IEnumerable<ManagedAgent> managed)
    {
        if (engine is "codex" or "claude" or "opencode") return true;
        if (IsAcp(engine))
            return candidates.Any(item => item.Id == engine && item.Available) ||
                managed.Any(item => item.Enabled && item.Engine == engine);
        if (engine is "codex-desktop" or "claude-desktop" or "grok")
            return managed.Any(item => item.Enabled && item.Engine == engine);
        return false;
    }

    private static IReadOnlyList<string> Order(IEnumerable<string> source, bool hidePi = true)
    {
        var distinct = source.Where(id => !string.IsNullOrWhiteSpace(id))
            .Where(id => !hidePi || Shows(id))
            .Where(id => !(UnifiedGrok && id == "acp-cursor"))
            .Distinct(StringComparer.Ordinal).ToList();
        var ordered = new List<string>();
        foreach (var id in MacOrder)
            if (distinct.Remove(id)) ordered.Add(id);
        foreach (var id in distinct)
            if (!ordered.Contains(id, StringComparer.Ordinal)) ordered.Add(id);
        return ordered;
    }

    private static string? AsText(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
}
