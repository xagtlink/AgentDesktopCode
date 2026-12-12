using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using YamlDotNet.RepresentationModel;
using static AgentLink.ConnectionProbe;

namespace AgentLink;

// Only edit the active, unshared profile-specific rules overlay. Do not
// serialize a subscription or round-trip its comments and provider settings.
internal static class ClashProfile
{
    internal const string Folder = "io.github.clash-verge-rev.clash-verge-rev";
    internal static string Root => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), Folder);
    internal static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    internal static string Rule(Site site) => $"DOMAIN,{Endpoint(site).Host},DIRECT";

    internal static YamlMappingNode Map(string text)
    {
        var yaml = new YamlStream();
        using var input = new StringReader(text.TrimStart('\uFEFF'));
        yaml.Load(input);
        if (yaml.Documents.Count != 1 || yaml.Documents[0].RootNode is not YamlMappingNode map)
            throw new InvalidDataException();
        return map;
    }

    internal static string? Scalar(YamlMappingNode map, string key) =>
        map.Children.TryGetValue(key, out var node) && node is YamlScalarNode scalar ? scalar.Value : null;

    internal static string[] Values(YamlMappingNode map, string key)
    {
        if (!map.Children.TryGetValue(key, out var value) || value is not YamlSequenceNode seq)
            throw new InvalidDataException();
        return seq.Children.Select(v => v is YamlScalarNode { Value: { } text } ? text
            : throw new InvalidDataException()).ToArray();
    }

    internal static (string Id, string File) Active(string text)
    {
        var data = Map(text);
        var current = Scalar(data, "current");
        if (string.IsNullOrWhiteSpace(current) || data["items"] is not YamlSequenceNode rows)
            throw new InvalidDataException();
        var entries = rows.Children.Cast<YamlMappingNode>().ToList();
        var profile = entries.Single(r => Scalar(r, "uid") == current);
        static string? Rules(YamlMappingNode r) => r.Children.TryGetValue("option", out var opt) &&
            opt is YamlMappingNode map ? Scalar(map, "rules") : null;
        var id = Rules(profile);
        if (id == null || !Regex.IsMatch(id, @"\A[A-Za-z0-9_-]{1,80}\z") ||
            entries.Count(r => Rules(r) == id) != 1) throw new InvalidDataException();
        var overlay = entries.Single(r => Scalar(r, "uid") == id);
        var file = Scalar(overlay, "file");
        if (Scalar(overlay, "type") != "rules" || file != id + ".yaml" ||
            entries.Count(r => string.Equals(Scalar(r, "file"), file, StringComparison.OrdinalIgnoreCase)) != 1)
            throw new InvalidDataException();
        return (current, file);
    }

    // Splice only the list prefix and validate the parsed result. The backup
    // restores the original inline [] syntax and the exact original bytes.
    internal static string Add(string text, string key, Site[] sites)
    {
        var rules = sites.Select(Rule).ToArray();
        if (rules.Length == 0 || rules.Distinct().Count() != rules.Length) throw new InvalidDataException();
        var existing = Values(Map(text), key);
        if (existing.Any(x => sites.Any(site => x.Contains(Endpoint(site).Host, StringComparison.OrdinalIgnoreCase))))
            throw new InvalidDataException();
        var matches = Regex.Matches(text, @"(?m)^(?:\uFEFF)?" + Regex.Escape(key) + @":[ \t]*(?:\[\])?[ \t]*(?:\r?\n|\z)");
        if (matches.Count != 1) throw new InvalidDataException();
        var header = matches[0];
        var tail = text[(header.Index + header.Length)..];
        var indent = existing.Length == 0 ? "" : Regex.Match(tail, @"(?m)^( *)- ").Groups[1].Value;
        var nl = text.Contains("\r\n") ? "\r\n" : "\n";
        var start = header.Index + header.Value.IndexOf(':') + 1;
        var modified = text[..start] + nl + string.Concat(rules.Select(r => $"{indent}- {r}{nl}")) + tail;
        if (!Values(Map(modified), key).SequenceEqual(rules.Concat(existing))) throw new InvalidDataException();
        return modified;
    }

    // Verge may regenerate the runtime after a restart. Remove only our
    // exact leading entries, including when Verge changed the indentation.
    internal static string RemoveRuntime(string text, Site[] sites)
    {
        var existing = Values(Map(text), "rules");
        if (!existing.Take(sites.Length).SequenceEqual(sites.Select(Rule))) throw new InvalidDataException();
        var header = Regex.Match(text, @"(?m)^rules:[ \t]*\r?\n");
        if (!header.Success) throw new InvalidDataException();
        var start = header.Index + header.Length;
        var end = start;
        foreach (var site in sites)
        {
            var line = Regex.Match(text[end..], @"\A *- +" + Regex.Escape(Rule(site)) + @"[ \t]*\r?\n");
            if (!line.Success) throw new InvalidDataException();
            end += line.Length;
        }
        var updated = text.Remove(start, end - start);
        if (!Values(Map(updated), "rules").SequenceEqual(existing.Skip(sites.Length))) throw new InvalidDataException();
        return updated;
    }

    internal static string Read(string file)
    {
        var info = new FileInfo(file);
        if (!info.Exists || info.Length > 8 * 1024 * 1024 || info.Attributes.HasFlag(FileAttributes.ReparsePoint) ||
            info.Directory!.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw new IOException();
        return Utf8.GetString(File.ReadAllBytes(file));
    }

    // Party does not create its per-profile rule file until the first edit.
    // A null original means undo must remove only the file created by Link.
    internal static void ReplaceOptional(string path, string? expected, string? contents)
    {
        if (expected == contents) return;
        if (contents == null)
        {
            if (Read(path) != expected) throw new IOException();
            File.Delete(path);
        }
        else if (expected == null)
        {
            var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllBytes(temp, Utf8.GetBytes(contents));
                File.Move(temp, path, overwrite: false);
            }
            finally { File.Delete(temp); }
        }
        else Replace(path, expected, contents);
    }

    internal static void Replace(string path, string expected, string contents)
    {
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(Utf8.GetBytes(contents));
                stream.Flush(true);
            }
            if (Read(path) != expected) throw new IOException();
            File.Replace(temp, path, null);
        }
        finally { File.Delete(temp); }
    }
}
