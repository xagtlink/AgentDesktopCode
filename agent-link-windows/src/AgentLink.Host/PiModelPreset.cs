using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentLink;

// Operator-managed custom (BYOK) model presets. Keys stay inside the same
// DPAPI user-bound file as the active binding — the desktop only ever sees
// the public projection (id/label/endpoint/model), never the key.
internal sealed record PiModelPreset(string Id, string Label, string Endpoint, string Model, string Key, string? Session = null)
{
    private const int MaxPresets = 16;
    private static string FileName => Path.Combine(LinkProtocol.Root, "sage-pi", "model-presets.dpapi");

    internal static bool ValidId(string? id) =>
        id is not null && Regex.IsMatch(id, @"\A[a-z0-9][a-z0-9._-]{0,63}\z");

    internal static List<PiModelPreset> ReadAll()
    {
        if (!File.Exists(FileName)) return [];
        try {
            var clear = ProtectedData.Unprotect(File.ReadAllBytes(FileName), null, DataProtectionScope.CurrentUser);
            try {
                var list = JsonSerializer.Deserialize<List<PiModelPreset>>(clear) ?? [];
                return list.Where(p => ValidId(p.Id)).Take(MaxPresets).ToList();
            } finally { CryptographicOperations.ZeroMemory(clear); }
        } catch (Exception error) when (error is CryptographicException or JsonException) {
            return [];
        }
    }

    private static void WriteAll(List<PiModelPreset> presets)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(FileName)!);
        var clear = JsonSerializer.SerializeToUtf8Bytes(presets);
        try { LinkIdentity.SaveAtomic(FileName, ProtectedData.Protect(clear, null, DataProtectionScope.CurrentUser)); }
        finally { CryptographicOperations.ZeroMemory(clear); }
    }

    internal static void Upsert(PiModelPreset preset)
    {
        var presets = ReadAll();
        var index = presets.FindIndex(p => p.Id == preset.Id);
        if (index >= 0) presets[index] = preset;
        else {
            if (presets.Count >= MaxPresets) throw new IOException("INVALID_REQUEST");
            presets.Add(preset);
        }
        WriteAll(presets);
    }

    internal static void Delete(string id) => WriteAll(ReadAll().Where(p => p.Id != id).ToList());

    internal static string NextId(string model, IEnumerable<PiModelPreset> existing)
    {
        var slug = Regex.Replace(model.ToLowerInvariant(), "[^a-z0-9._-]+", "-").Trim('-');
        if (slug.Length == 0) slug = "custom";
        if (slug.Length > 48) slug = slug[..48].TrimEnd('-');
        var taken = existing.Select(p => p.Id).ToHashSet();
        var id = slug;
        for (var i = 2; taken.Contains(id); i++) id = slug + "-" + i;
        return id;
    }

    internal static PiModelPreset From(JsonObject args, IEnumerable<PiModelPreset> existing)
    {
        var model = new PiModel("custom", ((string?)args["model"] ?? "").Trim(),
            ((string?)args["endpoint"] ?? "").Trim().TrimEnd('/'), ((string?)args["key"] ?? "").Trim(),
            ((string?)args["session"])?.Trim());
        if (model.Error() is { } error) throw new IOException(error);
        var label = ((string?)args["label"] ?? "").Trim();
        if (label.Length == 0) label = model.Model;
        if (label.Length > 64 || label.Any(char.IsControl)) throw new IOException("INVALID_REQUEST");
        var id = (string?)args["id"];
        if (id is not null && !ValidId(id)) throw new IOException("INVALID_REQUEST");
        return new PiModelPreset(id ?? NextId(model.Model, existing), label,
            model.Endpoint, model.Model, model.Key, model.Session);
    }
}
