using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using static AgentLink.ConnectionProbe;

namespace AgentLink;

// Process discovery is a hint for the picker, never permission to change files.
internal enum VpnKind { Verge, Party, Sparkle, FlClash, Nyanpasu, V2rayN, Hiddify }

internal sealed record VpnClient(VpnKind Kind, string Name, string? Extension, params string[] Processes)
{
    public override string ToString() => Name;
    internal bool Managed => Extension == null;
    internal static readonly VpnClient[] All =
    [
        new(VpnKind.Verge, "Clash Verge", null, "clash-verge", "clash-verge-rev"),
        new(VpnKind.Party, "Clash Party", null, "Clash Party"),
        new(VpnKind.Sparkle, "Sparkle", null, "Sparkle"),
        new(VpnKind.FlClash, "FlClash", "js", "FlClash"),
        new(VpnKind.Nyanpasu, "Clash Nyanpasu", "yaml", "clash-nyanpasu"),
        new(VpnKind.V2rayN, "v2rayN", "json", "v2rayN", "v2rayN.Desktop"),
        new(VpnKind.Hiddify, "Hiddify", "json", "Hiddify", "HiddifyNext", "Hiddify-Next")
    ];

    internal static Dictionary<VpnKind, HashSet<int>> Running()
    {
        using var self = Process.GetCurrentProcess();
        var found = new Dictionary<VpnKind, HashSet<int>>();
        foreach (var client in All)
        foreach (var name in client.Processes)
        foreach (var process in Process.GetProcessesByName(name))
        {
            using (process)
            {
                try
                {
                    if (process.SessionId != self.SessionId) continue;
                    if (!found.TryGetValue(client.Kind, out var ids)) found[client.Kind] = ids = [];
                    ids.Add(process.Id);
                }
                catch (InvalidOperationException) { } // Exited since enumeration.
                catch (System.ComponentModel.Win32Exception) { }
            }
        }
        return found;
    }

    internal static VpnClient? Unique(IEnumerable<VpnKind> kinds)
    {
        var ids = kinds.Distinct().Take(2).ToArray();
        return ids.Length == 1 ? All.Single(c => c.Kind == ids[0]) : null;
    }
}

internal static class VpnRules
{
    private const string Label = "XAGT Link Beta DIRECT";
    private static readonly JsonSerializerOptions Json = new() { WriteIndented = true };

    internal static ProbeNode[] Suggest(IEnumerable<Result> results)
    {
        var rows = results.ToList();
        var nodes = rows.Where(r => r.Path == Route.Default)
            .Select(r => r.Node).GroupBy(n => n.Id).Select(group => group.First());
        return nodes.Where(node =>
            rows.FirstOrDefault(r => r.Path == Route.Default && r.Node.Matches(node)) is
                { Tunnel: true, Direct: not true, Median: int current } &&
            rows.FirstOrDefault(r => r.Path == Route.Physical && r.Node.Matches(node))?.Median is int direct &&
            direct < current && !Similar(direct, current)).ToArray();
    }

    internal static string[] Hosts(ProbeNode[] nodes)
    {
        if (nodes is not { Length: >= 1 and <= 256 } || nodes.Any(n => n == null) ||
            nodes.Select(n => n.Id).Distinct(StringComparer.Ordinal).Count() != nodes.Length ||
            nodes.Select(n => n.Rule).Distinct(StringComparer.OrdinalIgnoreCase).Count() != nodes.Length)
            throw new ArgumentException("Select one or more distinct nodes.");
        return nodes.Select(n => n.IsIp ? n.Cidr : n.Host).ToArray();
    }

    // Only public relay catalog endpoints are used. No local subscriptions,
    // credentials or private addresses are ever put into a generated rule.
    internal static string Export(VpnKind kind, ProbeNode[] nodes, string? hiddifyExport = null,
        IReadOnlyList<ProbeNode>? known = null)
    {
        var hosts = Hosts(nodes);
        var lines = nodes.Select(ClashProfile.Rule).ToArray();
        var domains = nodes.Where(n => !n.IsIp).Select(n => n.Host).ToArray();
        var cidrs = nodes.Where(n => n.IsIp).Select(n => n.Cidr).ToArray();
        return kind switch
        {
            VpnKind.FlClash => $$"""
                // XAGT Link Beta
                function main(config) {
                  const direct = {{JsonSerializer.Serialize(lines)}};
                  const previous = config.rules || [];
                  if (!Array.isArray(previous)) throw new Error("Expected a rules list");
                  config.rules = direct.concat(previous.filter(rule => !direct.includes(rule)));
                  return config;
                }
                """,
            VpnKind.Nyanpasu => "prepend-rules:\n" + string.Concat(lines.Select(line => $"  - {line}\n")),
            VpnKind.V2rayN => JsonSerializer.Serialize(new[]
            {
                new { enabled = true, remarks = Label, type = "field", outboundTag = "direct",
                    domain = domains.Select(host => "full:" + host).ToArray(), ip = cidrs }
            }, Json),
            VpnKind.Hiddify => MergeHiddify(nodes, known, hiddifyExport),
            _ => throw new NotSupportedException()
        };
    }

    // RouteRule.writeToJson uses protobuf field numbers, not the core's
    // sing-box format. Import replaces the list, so never export a partial
    // list. Keep existing entries in their original order and renumber them.
    private static bool RuleField(string key, JsonNode? node)
    {
        static bool Integer(JsonNode? n, uint max) =>
            n is JsonValue value && value.TryGetValue<uint>(out var number) && number <= max;
        return key switch
        {
            "1" => Integer(node, uint.MaxValue),
            "2" => node is JsonValue flag && flag.TryGetValue<bool>(out _),
            "3" => node is JsonValue name && name.TryGetValue<string>(out _),
            "4" => Integer(node, 3),
            "9" => Integer(node, 2),
            "12" => node is JsonArray protocols && protocols.All(n => Integer(n, 5)),
            "5" or "6" or "7" or "8" or "10" or "11" or "13" or "14" or "15" or "16" or "17" or "18"
                => node is JsonArray values && values.All(n => n is JsonValue text && text.TryGetValue<string>(out _)),
            _ => false
        };
    }

    private static string MergeHiddify(ProbeNode[] nodes, IReadOnlyList<ProbeNode>? known, string? input)
    {
        if (string.IsNullOrWhiteSpace(input) || input.Length > 4 * 1024 * 1024 ||
            JsonNode.Parse(input, new JsonNodeOptions(), new JsonDocumentOptions
                { MaxDepth = 16, AllowDuplicateProperties = false }) is not JsonObject root ||
            root.Count != 1 || root["1"] is not JsonArray rules)
            throw new InvalidDataException();
        var source = known ?? nodes;
        var knownHosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var knownCidrs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var node in source.Concat([ProbeNode.LegacyRelay, ProbeNode.LegacyService]))
        {
            if (node.IsIp) knownCidrs.Add(node.Cidr);
            else knownHosts.Add(node.Host);
        }
        var existing = -1;
        for (int i = 0; i < rules.Count; i++)
        {
            if (rules[i] is not JsonObject row || row.Count == 0 ||
                row.Any(kv => !RuleField(kv.Key, kv.Value)) ||
                row["3"] is not JsonValue name || !name.TryGetValue<string>(out var text))
                throw new InvalidDataException();
            if (text != Label) continue;
            // Never take ownership of an unrelated rule with the same name.
            if (existing >= 0 || row.Any(kv => kv.Key is not ("1" or "2" or "3" or "4" or "13" or "15")) ||
                row["4"] is not JsonValue version || !version.TryGetValue<int>(out var number) || number != 1)
                throw new InvalidDataException();
            var hasDomains = row.TryGetPropertyValue("15", out var domainsNode);
            var hasCidrs = row.TryGetPropertyValue("13", out var cidrsNode);
            if (!hasDomains && !hasCidrs) throw new InvalidDataException();
            if (hasDomains && (domainsNode is not JsonArray domains || domains.Count == 0 ||
                domains.Any(d => d is not JsonValue value || !value.TryGetValue<string>(out var host) ||
                    !knownHosts.Contains(host)))) throw new InvalidDataException();
            if (hasCidrs && (cidrsNode is not JsonArray cidrs || cidrs.Count == 0 ||
                cidrs.Any(c => c is not JsonValue value || !value.TryGetValue<string>(out var cidr) ||
                    !knownCidrs.Contains(cidr)))) throw new InvalidDataException();
            existing = i;
        }
        if (existing >= 0) rules.RemoveAt(existing);
        var inserted = new JsonObject { ["2"] = true, ["3"] = Label, ["4"] = 1 };
        if (nodes.Any(n => !n.IsIp))
            inserted["15"] = JsonSerializer.SerializeToNode(nodes.Where(n => !n.IsIp).Select(n => n.Host).ToArray());
        if (nodes.Any(n => n.IsIp))
            inserted["13"] = JsonSerializer.SerializeToNode(nodes.Where(n => n.IsIp).Select(n => n.Cidr).ToArray());
        rules.Insert(0, inserted);
        for (int i = 0; i < rules.Count; i++) rules[i]!["1"] = i;
        return root.ToJsonString(Json);
    }

    internal static void SaveNew(string path, string extension, string data)
    {
        if (!string.Equals(Path.GetExtension(path), "." + extension, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException();
        // Exclusive creation also protects the file the user exported as a backup.
        using var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        using var writer = new StreamWriter(file, ClashProfile.Utf8);
        writer.Write(data);
    }
}
