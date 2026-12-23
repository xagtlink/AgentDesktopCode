using System.Text.Json.Nodes;

namespace AgentLink;

internal static class RelayMeasurements
{
    internal const string UnavailableNotice = "暂时无法读取中继节点，请重试。";
    private static readonly SemaphoreSlim gate = new(1, 1);
    private static readonly Dictionary<string, int> samples = new(StringComparer.Ordinal);
    private static DateTimeOffset? measuredAt;
    private static string? notice;

    internal static DateTimeOffset? MeasuredAt => measuredAt;
    internal static string? Notice => notice;
    internal static bool Fresh => RelayLatency.IsFresh(measuredAt, DateTimeOffset.UtcNow);

    internal static int? For(string nodeId) =>
        samples.TryGetValue(nodeId, out var latency) && latency >= 0 ? latency : null;

    internal static int? BestConnected(IEnumerable<string> ids) =>
        RelayLatency.BestConnected(ids, samples, measuredAt, DateTimeOffset.UtcNow);

    internal static void Clear(string? message = null)
    {
        samples.Clear();
        measuredAt = null;
        notice = message;
    }

    internal static async Task<bool> LoadAsync(bool force = false, CancellationToken cancellation = default)
    {
        if (!force && Fresh)
        {
            notice = null;
            return true;
        }
        await gate.WaitAsync(cancellation);
        try
        {
            if (!force && Fresh)
            {
                notice = null;
                return true;
            }
            var reply = await LinkProtocol.CallAsync(new("relayMeasure"), cancellation);
            if (!reply.Ok || !RelayLatency.TryParseMeasure(reply.Data, out var next, out var at))
            {
                Clear(UnavailableNotice);
                return false;
            }
            samples.Clear();
            foreach (var (id, latency) in next)
                if (latency >= 0) samples[id] = latency;
            measuredAt = at;
            notice = null;
            return true;
        }
        catch (Exception error) when (MainWindow.IsUnavailable(error))
        {
            Clear(UnavailableNotice);
            return false;
        }
        finally { gate.Release(); }
    }
}
