using System.IO;
using System.Text.RegularExpressions;
using YamlDotNet.RepresentationModel;
using static AgentLink.ClashProfile;

namespace AgentLink;

// Sparkle 1.26 uses a local YAML override plus a per-profile reference.
// Keep subscription metadata in memory only. Never write the provider file.
internal sealed record ClashSparkle(string Registry, string Profiles, string NextRegistry, string NextProfiles)
{
    internal static ClashSparkle Prepare(string folder, string id, bool restore)
    {
        var registry = Read(Path.Combine(folder, "override.yaml"));
        var profiles = Read(Path.Combine(folder, "profile.yaml"));
        var key = "xagt-" + id;
        static string Nl(string s) => s.Contains("\r\n") ? "\r\n" : "\n";
        static IEnumerable<YamlMappingNode> Rows(string text) =>
            ((YamlSequenceNode)Map(text)["items"]).Children.Cast<YamlMappingNode>();
        static string[] Overrides(YamlMappingNode row) =>
            row.Children.ContainsKey("override") ? Values(row, "override") : [];
        var rows = Rows(profiles).ToArray();
        var profile = rows.Single(r => Scalar(r, "id") == id);
        var prior = Overrides(profile);
        if (Scalar(Map(profiles), "current") != id ||
            rows.Any(r => r != profile && Overrides(r).Contains(key)) ||
            prior.Contains(key) != restore ||
            Rows(registry).Count(r => Scalar(r, "id") == key) != (restore ? 1 : 0))
            throw new InvalidDataException();

        var nl = Nl(registry);
        var entry = string.Join(nl, $"  - id: {key}", "    name: Xagt Link DIRECT", "    type: local",
            "    ext: yaml", "    global: false") + nl;
        string nextRegistry;
        if (restore)
        {
            if (!registry.Contains(entry, StringComparison.Ordinal)) throw new InvalidDataException();
            nextRegistry = registry.Replace(entry, "");
            if (Rows(registry).Count() == 1) nextRegistry = nextRegistry.Replace("items:" + nl, "items: []" + nl);
        }
        else
        {
            var header = Rows(registry).Any() ? "items:" + nl : "items: []" + nl;
            if (!registry.StartsWith(header, StringComparison.Ordinal)) throw new InvalidDataException();
            nextRegistry = "items:" + nl + entry + registry[header.Length..];
        }
        if (Rows(nextRegistry).Count(r => Scalar(r, "id") == key) != (restore ? 0 : 1))
            throw new InvalidDataException();

        // Only splice Sparkle's own block format. Preserve all unrelated bytes.
        var lines = profiles.Split(Nl(profiles)).ToList();
        var field = profile.Children.Keys.Single(k => k.ToString() == "override");
        var line = checked((int)field.Start.Line - 1);
        if (line < 0 || !lines[line].StartsWith("    override:", StringComparison.Ordinal))
            throw new InvalidDataException();
        if (restore)
        {
            if (lines[line + prior.Length] != "      - " + key) throw new InvalidDataException();
            lines.RemoveAt(line + prior.Length);
            if (prior.Length == 1) lines[line] = "    override: []";
        }
        else
        {
            if (lines[line] != (prior.Length == 0 ? "    override: []" : "    override:")) throw new InvalidDataException();
            lines[line] = "    override:";
            lines.Insert(line + prior.Length + 1, "      - " + key);
        }
        var nextProfiles = string.Join(Nl(profiles), lines);
        if (!Overrides(Rows(nextProfiles).Single(r => Scalar(r, "id") == id))
            .SequenceEqual(restore ? prior.Where(x => x != key) : prior.Append(key))) throw new InvalidDataException();
        return new(registry, profiles, nextRegistry, nextProfiles);
    }

    internal bool Matches(string folder) =>
        Read(Path.Combine(folder, "override.yaml")) == NextRegistry &&
        Read(Path.Combine(folder, "profile.yaml")) == NextProfiles;

    internal void Write(string folder, bool undo)
    {
        var registry = Path.Combine(folder, "override.yaml");
        var profiles = Path.Combine(folder, "profile.yaml");
        Replace(registry, undo ? NextRegistry : Registry, undo ? Registry : NextRegistry);
        try { Replace(profiles, undo ? NextProfiles : Profiles, undo ? Profiles : NextProfiles); }
        catch
        {
            Replace(registry, undo ? Registry : NextRegistry, undo ? NextRegistry : Registry);
            throw;
        }
    }

    internal static string Switch(string text, bool global)
    {
        var from = global ? "rule" : "global";
        var to = global ? "global" : "rule";
        var updated = Regex.Replace(text, $"(?m)^mode: {from}(?=\\r?$)", "mode: " + to);
        if (Scalar(Map(updated), "mode") != to) throw new InvalidDataException();
        return updated;
    }
}
