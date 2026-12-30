using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using static AgentLink.ConnectionProbe;
using static AgentLink.ClashProfile;

namespace AgentLink;

internal sealed record DirectPlan(ProbeNode[] Nodes, bool Restore, string Version, bool Active,
    IReadOnlyDictionary<string, int?> Before, IReadOnlyDictionary<string, int?> Physical,
    ClashClient Client, bool Tun, bool HandlesProxy, Route Path,
    ProbeNode[]? Coverage = null, bool SwitchMode = false)
{
    internal string Preview => string.Join(Environment.NewLine, Nodes.Select(Rule));
}

internal enum DirectOutcome { Applied, Restored, Changed, RolledBack, RecoveryRequired }

internal static class ClashOptimizer
{
    private sealed record NodeData(string Id, string Code, string Endpoint);
    private sealed record Backup(string Owner, NodeData[] Nodes, string? Original,
        SortedDictionary<string, int?> Before, SortedDictionary<string, int?> Physical,
        Route Path = Route.Default, bool Global = false);
    private sealed record Source(ClashClient Client, string Id, string OverlayPath, string? Overlay,
        string RuntimePath, string Runtime, string BackupPath, Backup? Saved, ClashSparkle? Registration)
    {
        public string Version => Convert.ToHexString(SHA256.HashData(Utf8.GetBytes(
            string.Join('\0', Id, OverlayPath, JsonSerializer.Serialize(Overlay), RuntimePath, Runtime, Registration?.Registry, Registration?.Profiles, JsonSerializer.Serialize(Saved)))));
    }

    private static NodeData ToNodeData(ProbeNode node) => new(node.Id, node.Code, node.Endpoint.AbsoluteUri);

    private static ProbeNode[] NodesOf(Backup backup) =>
        backup.Nodes.Select(n => new ProbeNode(n.Id, n.Code, new Uri(n.Endpoint, UriKind.Absolute))).ToArray();

    private static bool SameNodes(IReadOnlyList<ProbeNode> left, IReadOnlyList<ProbeNode> right) =>
        left.Count == right.Count && Enumerable.Range(0, left.Count).All(i => left[i].Matches(right[i]));

    private static bool UniqueNodes(IReadOnlyList<ProbeNode> nodes) =>
        nodes.Select(n => n.Id).Distinct(StringComparer.Ordinal).Count() == nodes.Count &&
        nodes.Select(n => n.Rule).Distinct(StringComparer.OrdinalIgnoreCase).Count() == nodes.Count;

    private static int? Median(IReadOnlyDictionary<string, int?> values, string id) =>
        values.TryGetValue(id, out var value) ? value : null;

    private static Backup ParseLegacy(JsonElement root)
    {
        static string RequiredString(JsonElement element, string name) =>
            element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
                ? value.GetString()! : throw new InvalidDataException();
        static int? NullableInt(JsonElement element)
        {
            if (element.ValueKind == JsonValueKind.Null) return null;
            if (element.ValueKind == JsonValueKind.Number && element.TryGetInt32(out var value)) return value;
            throw new InvalidDataException();
        }
        var owner = RequiredString(root, "Owner");
        if (!root.TryGetProperty("Sites", out var sitesElement) || sitesElement.ValueKind != JsonValueKind.Array ||
            !root.TryGetProperty("Before", out var beforeElement) || beforeElement.ValueKind != JsonValueKind.Array ||
            beforeElement.GetArrayLength() != 2 ||
            !root.TryGetProperty("Physical", out var physicalElement) || physicalElement.ValueKind != JsonValueKind.Array ||
            physicalElement.GetArrayLength() != 2) throw new InvalidDataException();
        var sites = new List<Site>();
        foreach (var item in sitesElement.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Number || !item.TryGetInt32(out var value) ||
                !Enum.IsDefined(typeof(Site), value) || sites.Contains((Site)value)) throw new InvalidDataException();
            sites.Add((Site)value);
        }
        if (sites.Count is < 1 or > 2) throw new InvalidDataException();
        var before = new SortedDictionary<string, int?>(StringComparer.Ordinal);
        var physical = new SortedDictionary<string, int?>(StringComparer.Ordinal);
        var nodes = new List<NodeData>();
        foreach (var site in sites)
        {
            var node = ProbeNode.Legacy(site);
            if (nodes.Any(n => n.Id == node.Id)) throw new InvalidDataException();
            nodes.Add(ToNodeData(node));
            before[node.Id] = NullableInt(beforeElement[(int)site]);
            physical[node.Id] = NullableInt(physicalElement[(int)site]);
        }
        string? original = null;
        if (root.TryGetProperty("Original", out var originalElement))
        {
            if (originalElement.ValueKind == JsonValueKind.String) original = originalElement.GetString();
            else if (originalElement.ValueKind != JsonValueKind.Null) throw new InvalidDataException();
        }
        var path = Route.Default;
        if (root.TryGetProperty("Path", out var pathElement))
        {
            if (pathElement.ValueKind != JsonValueKind.Number || !pathElement.TryGetInt32(out var pathValue) ||
                (Route)pathValue is not (Route.Default or Route.Proxy)) throw new InvalidDataException();
            path = (Route)pathValue;
        }
        var global = false;
        if (root.TryGetProperty("Global", out var globalElement))
        {
            if (globalElement.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) throw new InvalidDataException();
            global = globalElement.GetBoolean();
        }
        return new Backup(owner, nodes.ToArray(), original, before, physical, path, global);
    }

    private static Backup ReadBackup(string text, ClashClient client, string id, string? original)
    {
        using var document = JsonDocument.Parse(text, new JsonDocumentOptions { MaxDepth = 16, AllowDuplicateProperties = false });
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object) throw new InvalidDataException();
        Backup saved;
        ProbeNode[] nodes;
        if (root.TryGetProperty("Nodes", out _))
        {
            try { saved = JsonSerializer.Deserialize<Backup>(text) ?? throw new InvalidDataException(); }
            catch (JsonException) { throw new InvalidDataException(); }
            if (saved.Nodes is not { Length: >= 1 and <= 256 } || saved.Nodes.Any(n => n == null))
                throw new InvalidDataException();
            var parsed = new List<ProbeNode>();
            foreach (var data in saved.Nodes)
            {
                if (!ProbeNode.TryCreate(data.Id, data.Code, data.Endpoint, out var node)) throw new InvalidDataException();
                parsed.Add(node!);
            }
            nodes = parsed.ToArray();
        }
        else
        {
            saved = ParseLegacy(root);
            nodes = NodesOf(saved);
        }
        if (saved.Owner != id || nodes.Select(n => n.Id).Distinct(StringComparer.Ordinal).Count() != nodes.Length ||
            nodes.Select(n => n.Rule).Distinct(StringComparer.OrdinalIgnoreCase).Count() != nodes.Length ||
            saved.Before == null || saved.Physical == null ||
            saved.Before.Count != nodes.Length || saved.Physical.Count != nodes.Length ||
            nodes.Any(n => !saved.Before.ContainsKey(n.Id) || !saved.Physical.ContainsKey(n.Id)) ||
            (saved.Original == null && client.Kind == ClashKind.Verge) ||
            saved.Path is not (Route.Default or Route.Proxy) ||
            (original != saved.Original && WithRules(client, saved.Original, nodes) != original))
            throw new InvalidDataException();
        return saved;
    }

    private static string WithRules(ClashClient client, string? original, IReadOnlyList<ProbeNode> nodes)
    {
        if (client.Kind == ClashKind.Sparkle)
        {
            if (original != null) throw new InvalidDataException();
            return Add("+rules: []\n", "+rules", nodes);
        }
        var text = original ?? "prepend: []\nappend: []\ndelete: []\n";
        if (!Map(text).Children.ContainsKey("prepend")) text = "prepend: []\n" + text;
        return Add(text, "prepend", nodes);
    }

    private static Source Load(ClashClient client, string backups)
    {
        var (id, path, runtime) = client.Paths();
        var backup = Path.Combine(backups, Path.GetFileName(path) + ".json");
        var original = client.Kind != ClashKind.Verge && !File.Exists(path) ? null : Read(path);
        var saved = File.Exists(backup) ? ReadBackup(Read(backup), client, id, original) : null;
        return new(client, id, path, original, runtime, Read(runtime), backup, saved, client.Kind == ClashKind.Sparkle
            ? ClashSparkle.Prepare(client.DirectoryPath, id, saved != null) : null);
    }

    internal static ProbeNode[] Recommend(IEnumerable<ProbeNode> nodes,
        IReadOnlyDictionary<string, int?> before, IReadOnlyDictionary<string, int?> physical) =>
        nodes.Where(node =>
        {
            if (Median(physical, node.Id) is not int direct) return false;
            if (Median(before, node.Id) is not int current) return true;
            return direct < current && !Similar(current, direct);
        }).ToArray();

    private static ProbeNode[] Candidates(IEnumerable<ProbeNode> nodes, IReadOnlyDictionary<string, int?> before,
        IReadOnlyDictionary<string, int?> physical, bool tun, bool proxy) =>
        tun || proxy ? Recommend(nodes, before, physical)
            .Where(node => tun || Median(before, node.Id).HasValue).ToArray() : [];

    // Sparkle allows an explicit trial even when fake-IP prevents a baseline.
    // The live controller still has to attest the new DIRECT connection.
    private static ProbeNode[] Eligible(Source source, IReadOnlyList<ProbeNode> nodes,
        IReadOnlyDictionary<string, int?> before, IReadOnlyDictionary<string, int?> physical, bool tun, bool proxy)
    {
        if (source.Registration != null && (tun || proxy))
        {
            var rules = Values(Map(source.Runtime), "rules");
            return nodes.Where(node => !rules.Any(line => References(line, node))).ToArray();
        }
        return Candidates(nodes, before, physical, tun, proxy);
    }

    private static DirectPlan Build(Source source, IEnumerable<Result> results, IReadOnlyList<ProbeNode> nodes,
        bool tun, bool handlesProxy)
    {
        var runtime = Values(Map(source.Runtime), "rules");
        if (source.Saved is { } saved)
        {
            var savedNodes = NodesOf(saved);
            var active = runtime.Take(savedNodes.Length).SequenceEqual(savedNodes.Select(Rule));
            if (active) RemoveRuntime(source.Runtime, savedNodes);
            else if (runtime.Any(line => savedNodes.Any(node => References(line, node))))
                throw new InvalidDataException();
            return new(savedNodes, true, source.Version, active, saved.Before, saved.Physical,
                source.Client, tun, handlesProxy, saved.Path, nodes.ToArray(),
                saved.Global && Scalar(Map(source.Runtime), "mode") == "rule");
        }
        var coverage = nodes.ToArray();
        var all = results.ToList();
        SortedDictionary<string, int?> Medians(Route path)
        {
            var map = new SortedDictionary<string, int?>(StringComparer.Ordinal);
            foreach (var node in coverage)
                map[node.Id] = all.FirstOrDefault(r => r.Path == path && r.Node.Matches(node))?.Median;
            return map;
        }
        var selectedPath = tun ? Route.Default : Route.Proxy;
        var before = Medians(selectedPath);
        var physical = Medians(Route.Physical);
        // Refresh alone has no comparison. A path already confirmed DIRECT
        // (including a TUN domain/IP rule) cannot benefit from another rule.
        foreach (var node in coverage)
        {
            var baseline = all.FirstOrDefault(r => r.Node.Matches(node) && r.Path == selectedPath);
            if (baseline == null || baseline.Direct == true)
                physical[node.Id] = null;
        }
        var selected = Eligible(source, coverage, before, physical, tun, handlesProxy);
        if (selected.Length > 0)
        {
            WithRules(source.Client, source.Overlay, selected);
            Add(source.Runtime, "rules", selected);
        }
        return new(selected, false, source.Version, false, before, physical, source.Client, tun, handlesProxy,
            selectedPath, coverage, source.Registration != null && Scalar(Map(source.Runtime), "mode") == "global");
    }

    internal static async Task<DirectPlan?> PreviewAsync(IEnumerable<Result> results,
        IReadOnlyList<ProbeNode> nodes, CancellationToken token)
    {
        if (nodes.Count == 0) return null;
        try
        {
            var client = ClashClient.Running();
            if (client == null) return null;
            var source = Load(client, client.BackupDirectory);
            using var controller = new ClashController(client, nodes);
            await controller.CheckAsync(source.Runtime, token);
            return Build(source, results, nodes, controller.Tun, controller.HandlesProxy);
        }
        catch (Exception) when (!token.IsCancellationRequested) { return null; }
    }

    internal static async Task<DirectOutcome> ChangeAsync(DirectPlan plan)
    {
        if (ClashClient.Running() != plan.Client) return DirectOutcome.Changed;
        var coverage = plan.Coverage is { Length: > 0 } ? plan.Coverage : plan.Nodes;
        using var controller = new ClashController(plan.Client, coverage);
        async Task Check(string runtime, CancellationToken token)
        {
            await controller.CheckAsync(runtime, token);
            if (plan.Tun != controller.Tun || plan.HandlesProxy != controller.HandlesProxy ||
                ClashClient.Running() != plan.Client) throw new InvalidDataException();
        }
        return await ChangeAsync(plan.Client.BackupDirectory, plan, Check, controller.ReloadAsync,
            async token =>
            {
                var api = ReadyAsync(token);
                var checks = await Task.WhenAll(plan.Nodes.Select(node => MeasureAsync(node, plan.Path, token)));
                return await api && checks.All(r => r.Direct == true &&
                    (plan.Client.Kind != ClashKind.Sparkle || r.ObservedDirect == true) &&
                    r.Median is int ms && (plan.Client.Kind == ClashKind.Sparkle || Median(plan.Before, r.Node.Id) is not int before
                    || ms < before || Similar(ms, before)));
            });
    }

    internal static DirectPlan Inspect(ClashClient client, string backups, IEnumerable<Result> results,
        IReadOnlyList<ProbeNode> nodes, bool tun = true, bool handlesProxy = false) =>
        Build(Load(client, backups), results, nodes, tun, handlesProxy);

    internal static async Task<DirectOutcome> ChangeAsync(string backups, DirectPlan plan,
        Func<string, CancellationToken, Task> check, Func<string, CancellationToken, Task> reload,
        Func<CancellationToken, Task<bool>> verify)
    {
        Directory.CreateDirectory(backups);
        var lockName = plan.Client.Kind.ToString().ToLowerInvariant() + ".lock";
        using var transaction = new FileStream(Path.Combine(backups, lockName), FileMode.OpenOrCreate,
            FileAccess.Write, FileShare.None);
        var source = Load(plan.Client, backups);
        if (plan.Nodes is not { Length: >= 1 and <= 256 } || plan.Nodes.Any(n => n == null) ||
            !UniqueNodes(plan.Nodes) || plan.Before == null || plan.Physical == null)
            return DirectOutcome.Changed;
        var savedNodes = source.Saved != null ? NodesOf(source.Saved) : null;
        var coverage = plan.Coverage is { Length: > 0 } ? plan.Coverage : plan.Nodes;
        var allowed = savedNodes ?? Eligible(source, coverage, plan.Before, plan.Physical, plan.Tun, plan.HandlesProxy)
            .Where(node => plan.Nodes.Any(selected => selected.Matches(node))).ToArray();
        if (plan.Version != source.Version || plan.Restore != (source.Saved != null) ||
            (!plan.Restore && (!plan.Tun && !plan.HandlesProxy || plan.Path != (plan.Tun ? Route.Default : Route.Proxy))) ||
            !SameNodes(plan.Nodes, allowed))
            return DirectOutcome.Changed;

        var overlay = plan.Restore ? source.Saved!.Original : WithRules(source.Client, source.Overlay, plan.Nodes);
        var runtime = plan.Restore ? (plan.Active ? RemoveRuntime(source.Runtime, savedNodes!) : source.Runtime)
            : Add(source.Runtime, "rules", plan.Nodes);
        if (plan.SwitchMode)
        {
            if (source.Registration == null) return DirectOutcome.Changed;
            runtime = ClashSparkle.Switch(runtime, plan.Restore);
        }
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        await check(source.Runtime, deadline.Token);
        if (Load(plan.Client, backups).Version != plan.Version) return DirectOutcome.Changed;
        if (!plan.Restore)
        {
            // Store only the original rules extension, never the generated
            // configuration, proxy list, controller secret or subscription.
            var before = new SortedDictionary<string, int?>(StringComparer.Ordinal);
            var physical = new SortedDictionary<string, int?>(StringComparer.Ordinal);
            foreach (var node in plan.Nodes)
            {
                before[node.Id] = Median(plan.Before, node.Id);
                physical[node.Id] = Median(plan.Physical, node.Id);
            }
            var snapshot = new Backup(source.Id, plan.Nodes.Select(ToNodeData).ToArray(), source.Overlay,
                before, physical, plan.Path, plan.SwitchMode);
            using var output = new FileStream(source.BackupPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            JsonSerializer.Serialize(output, snapshot);
            output.Flush(true);
        }
        bool registered = false, wroteOverlay = false, wroteRuntime = false;
        try
        {
            ReplaceOptional(source.OverlayPath, source.Overlay, overlay);
            wroteOverlay = true;
            if (source.Registration is { } registration)
            {
                registration.Write(plan.Client.DirectoryPath, false);
                registered = true;
            }
            if (runtime != source.Runtime)
            {
                Replace(source.RuntimePath, source.Runtime, runtime);
                wroteRuntime = true;
                await reload(runtime, deadline.Token);
            }
            if (!plan.Restore && !await verify(deadline.Token)) throw new IOException();
            if (source.Registration?.Matches(plan.Client.DirectoryPath) == false ||
                plan.Client.Paths() != (source.Id, source.OverlayPath, source.RuntimePath) ||
                (overlay == null ? File.Exists(source.OverlayPath) : Read(source.OverlayPath) != overlay) ||
                Read(source.RuntimePath) != runtime) throw new IOException();
            if (plan.Restore) File.Delete(source.BackupPath);
            return plan.Restore ? DirectOutcome.Restored : DirectOutcome.Applied;
        }
        catch
        {
            try
            {
                // Restore the running network even if a concurrent edit prevents metadata cleanup.
                if (wroteRuntime)
                {
                    Replace(source.RuntimePath, runtime, source.Runtime);
                    using var rollback = new CancellationTokenSource(TimeSpan.FromSeconds(12));
                    await reload(source.Runtime, rollback.Token);
                }
                if (registered) source.Registration!.Write(plan.Client.DirectoryPath, true);
                if (wroteOverlay) ReplaceOptional(source.OverlayPath, overlay, source.Overlay);
                if (!plan.Restore) File.Delete(source.BackupPath);
                return DirectOutcome.RolledBack;
            }
            catch { return DirectOutcome.RecoveryRequired; }
        }
    }
}
