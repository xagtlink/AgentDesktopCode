using System.Globalization;
using System.Text.Json.Nodes;

namespace AgentLink;

public static class RelayLatency
{
    public const int CacheSeconds = 300;

    public static bool IsFresh(DateTimeOffset? measuredAt, DateTimeOffset now)
    {
        if (measuredAt is not { } at) return false;
        var age = (now - at).TotalSeconds;
        return age >= 0 && age < CacheSeconds;
    }

    public static int? BestConnected(IEnumerable<string>? connectedIds,
        IReadOnlyDictionary<string, int>? samples, DateTimeOffset? measuredAt, DateTimeOffset now)
    {
        if (!IsFresh(measuredAt, now) || connectedIds is null || samples is null) return null;
        int? best = null;
        foreach (var id in connectedIds)
            if (samples.TryGetValue(id, out var latency) && latency >= 0 && (best is null || latency < best))
                best = latency;
        return best;
    }

    public static bool TryParseMeasure(JsonNode? data, out Dictionary<string, int> samples,
        out DateTimeOffset? measuredAt)
    {
        samples = new(StringComparer.Ordinal);
        measuredAt = null;
        if (data is not JsonObject root || root["nodes"] is not JsonArray rows) return false;
        if (!DateTimeOffset.TryParse((string?)root["measuredAt"], CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var at)) return false;
        foreach (var row in rows.OfType<JsonObject>())
        {
            if ((string?)row["nodeId"] is not { Length: > 0 } id) continue;
            if (row["latencyMs"] is JsonValue value && value.TryGetValue<int>(out var latency) && latency >= 0)
                samples[id] = latency;
        }
        measuredAt = at;
        return true;
    }
}
