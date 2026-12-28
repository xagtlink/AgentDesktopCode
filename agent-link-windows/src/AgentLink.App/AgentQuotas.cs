using System.Globalization;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;

namespace AgentLink;

internal sealed record AgentQuotaWindow(string Label, bool? Summary, double Remaining, double Used, DateTimeOffset? ResetsAt);

internal sealed class AgentQuota
{
    internal required string SourceId { get; init; }
    internal string? Plan { get; init; }
    internal required AgentQuotaWindow Primary { get; init; }
    internal required AgentQuotaWindow[] Others { get; init; }
    internal double Remaining => Primary.Remaining;

    internal string Tooltip(string? agent)
    {
        var lines = new List<string>();
        var first = string.Join(" · ", new[] { agent, Plan }.Where(value => !string.IsNullOrWhiteSpace(value)));
        if (first.Length > 0) lines.Add(first);
        foreach (var window in Others.Prepend(Primary))
        {
            var label = LabelText(window.Label);
            var left = (int)Math.Round(window.Remaining);
            var used = Math.Clamp(100 - left, 0, 100);
            lines.Add(label + "    " + Ui.T($"剩余 {left}%  ·  已用 {used}%", $"{left}% left  ·  {used}% used"));
        }
        if (Primary.ResetsAt is { } reset)
        {
            var local = reset.ToLocalTime();
            lines.Add(Ui.T($"重置时间  {local:M月d日 HH:mm}", $"Resets  {local:MMM d, HH:mm}"));
        }
        foreach (var window in Others)
            if (window.ResetsAt is { } other)
            {
                var local = other.ToLocalTime();
                lines.Add(LabelText(window.Label) + " " + Ui.T($"重置时间 {local:M月d日 HH:mm}", $"resets {local:MMM d, HH:mm}"));
            }
        return string.Join(Environment.NewLine, lines);
    }

    private static string LabelText(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return Ui.T("额度", "Quota");
        var parts = raw.Split(" · ", StringSplitOptions.RemoveEmptyEntries)
            .Select(part => part.Trim() switch
            {
                "Weekly" => Ui.T("每周", "Weekly"),
                "Daily" => Ui.T("每日", "Daily"),
                "Monthly" => Ui.T("每月", "Monthly"),
                "Plan" => Ui.T("套餐额度", "Plan quota"),
                "5-hour" => Ui.T("5 小时", "5-hour"),
                "Code review" => Ui.T("代码审查", "Code review"),
                "Primary limit" => Ui.T("主要额度", "Primary limit"),
                "Secondary limit" => Ui.T("次要额度", "Secondary limit"),
                var other => other,
            });
        return string.Join(" · ", parts);
    }
}

internal static class AgentQuotaStore
{
    private static readonly TimeSpan CacheTtl = TimeSpan.FromSeconds(300);
    private static readonly SemaphoreSlim gate = new(1, 1);
    private static readonly Dictionary<string, AgentQuota> quotas = new(StringComparer.Ordinal);
    private static JsonArray? reports;
    private static DateTimeOffset fetchedAt = DateTimeOffset.MinValue;
    private static string? lastError;

    internal static IReadOnlyDictionary<string, AgentQuota> Quotas => quotas;
    internal static JsonArray? Reports => reports;
    internal static DateTimeOffset FetchedAt => fetchedAt;
    internal static string? LastError => lastError;
    internal static bool Fresh => fetchedAt != DateTimeOffset.MinValue && DateTimeOffset.UtcNow - fetchedAt < CacheTtl;

    internal static string Source(string? engine) => engine switch
    {
        "codex-desktop" => "codex",
        "claude-desktop" => "claude",
        _ => engine ?? "",
    };

    internal static AgentQuota? Quota(string? engine) =>
        engine is not null && quotas.TryGetValue(Source(engine), out var quota) ? quota : null;

    internal static async Task<bool> RefreshAsync(bool force = false)
    {
        if (!force && Fresh) return true;
        await gate.WaitAsync();
        try
        {
            if (!force && Fresh) return true;
            try
            {
                var args = force ? new JsonObject { ["force"] = true } : null;
                LinkReply reply;
                try { reply = await LinkProtocol.CallAsync(new("accountUsage", Args: args)); }
                catch (Exception error) when (MainWindow.IsUnavailable(error))
                {
                    await Task.Delay(500);
                    reply = await LinkProtocol.CallAsync(new("accountUsage", Args: args));
                }
                if (!reply.Ok || reply.Data is null)
                {
                    Clear(reply.Error ?? "暂时无法查询账户额度。");
                    return false;
                }
                var nextReports = reply.Data["reports"] as JsonArray ?? [];
                if (reports != null) RetainRecentQuota(nextReports, reports, DateTimeOffset.UtcNow);
                reports = nextReports.DeepClone() as JsonArray;
                quotas.Clear();
                foreach (var (source, quota) in Decode(nextReports)) quotas[source] = quota;
                fetchedAt = nextReports.OfType<JsonObject>().Any(r => (string?)r["report"]?["status"] != "available")
                    ? DateTimeOffset.UtcNow - CacheTtl + TimeSpan.FromSeconds(30) : DateTimeOffset.UtcNow;
                lastError = null;
                return true;
            }
            catch (Exception error) when (MainWindow.IsUnavailable(error))
            {
                Clear("暂时无法查询账户额度。");
                return false;
            }
        }
        finally { gate.Release(); }
    }

    // Never transfer a reading across users or treat it as a fresh tray quota.
    internal static void RetainRecentQuota(JsonArray next, JsonArray prior, DateTimeOffset now)
    {
        foreach (var entry in next.OfType<JsonObject>())
        {
            if ((string?)entry["sourceId"] != "codex" || (string?)entry["report"]?["status"] != "error" ||
                (string?)entry["account"]?["label"] is not { Length: > 0 } account ||
                (string?)entry["id"] is not { Length: > 0 } id) continue;
            var match = prior.OfType<JsonObject>().FirstOrDefault(old => (string?)old["id"] == id &&
                (string?)old["account"]?["label"] == account && (string?)old["sourceId"] == "codex");
            var last = (string?)match?["report"]?["status"] == "available" ? match : match?["lastSuccessful"];
            if (last?["report"] is JsonObject report && DateTimeOffset.TryParse((string?)last["fetchedAt"], out var at)
                && at <= now && now - at < TimeSpan.FromMinutes(30))
                entry["lastSuccessful"] = new JsonObject { ["report"] = report.DeepClone(), ["fetchedAt"] = at.ToString("O") };
        }
    }

    private static void Clear(string error)
    {
        quotas.Clear();
        reports = null;
        fetchedAt = DateTimeOffset.MinValue;
        lastError = error;
    }

    private static Dictionary<string, AgentQuota> Decode(JsonArray entries)
    {
        var result = new Dictionary<string, AgentQuota>(StringComparer.Ordinal);
        foreach (var entry in entries.OfType<JsonObject>())
        {
            var source = entry["sourceId"]?.GetValue<string>();
            var report = entry["report"] as JsonObject;
            if (string.IsNullOrWhiteSpace(source) || report is null ||
                report["status"]?.GetValue<string>() != "available" ||
                report["windows"] is not JsonArray windows || windows.Count == 0)
                continue;
            var parsed = windows.OfType<JsonObject>()
                .Select((window, index) => (Index: index, Window: DecodeWindow(window)))
                .Where(item => item.Window is not null)
                .Select(item => (item.Index, Window: item.Window!))
                .ToList();
            if (parsed.Count == 0) continue;
            var primary = parsed.FirstOrDefault(item => item.Window.Summary == true);
            if (primary.Window is null) primary = parsed[0];
            var others = parsed.Where(item => item.Index != primary.Index).Select(item => item.Window).ToArray();
            var quota = new AgentQuota
            {
                SourceId = Source(source),
                Plan = entry["report"]?["planLabel"]?.GetValue<string>()?.Trim(),
                Primary = primary.Window,
                Others = others,
            };
            var key = quota.SourceId;
            if (!result.TryGetValue(key, out var previous) || previous.Remaining > quota.Remaining)
                result[key] = quota;
        }
        return result;
    }

    private static AgentQuotaWindow? DecodeWindow(JsonObject window)
    {
        double? remaining = null;
        if (window["remainingPct"] is JsonValue remainingValue && remainingValue.TryGetValue<double>(out var left))
            remaining = left;
        else if (window["usedPct"] is JsonValue usedValue && usedValue.TryGetValue<double>(out var used))
            remaining = 100 - used;
        if (remaining is not { } value || double.IsNaN(value) || double.IsInfinity(value)) return null;
        var clamped = Math.Clamp(value, 0, 100);
        var usedPct = window["usedPct"] is JsonValue usedNode && usedNode.TryGetValue<double>(out var usedNumber) &&
                      !double.IsNaN(usedNumber) && !double.IsInfinity(usedNumber)
            ? Math.Clamp(usedNumber, 0, 100)
            : Math.Clamp(100 - clamped, 0, 100);
        DateTimeOffset? reset = null;
        if (window["resetsAt"] is JsonValue resetValue && resetValue.TryGetValue<string>(out var resetText) &&
            DateTimeOffset.TryParse(resetText, CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var parsedReset))
            reset = parsedReset;
        return new AgentQuotaWindow(
            window["label"]?.GetValue<string>() ?? "",
            window["summary"]?.GetValue<bool>(),
            clamped,
            usedPct,
            reset);
    }

    internal static FrameworkElement Indicator(AgentQuota quota, string? agent)
    {
        var warn = quota.Remaining < 15;
        var percent = (int)Math.Round(quota.Remaining);
        var panel = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(8, 0, 0, 0),
            ToolTip = quota.Tooltip(agent),
            Width = 46,
        };
        panel.Children.Add(new QuotaRing { Remaining = quota.Remaining, Warn = warn, Width = 11, Height = 11,
            VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 4, 0) });
        var text = new TextBlock
        {
            Text = $"{percent}%",
            FontSize = 11,
            VerticalAlignment = VerticalAlignment.Center,
        };
        text.SetResourceReference(TextBlock.ForegroundProperty, warn ? "LinkWarn" : "LinkQuota");
        panel.Children.Add(text);
        AutomationProperties.SetName(panel, $"{agent ?? quota.SourceId} {quota.Tooltip(agent)}");
        return panel;
    }
}

internal sealed class QuotaRing : FrameworkElement
{
    internal double Remaining { get; init; }
    internal bool Warn { get; init; }

    protected override void OnRender(DrawingContext dc)
    {
        var color = (TryFindResource(Warn ? "LinkWarn" : "LinkQuota") as SolidColorBrush)?.Color ?? Colors.Gray;
        var center = new Point(ActualWidth / 2, ActualHeight / 2);
        var radius = Math.Max(1, Math.Min(ActualWidth, ActualHeight) / 2 - 1.25);
        var track = new SolidColorBrush(color) { Opacity = 0.22 };
        var pen = new Pen(new SolidColorBrush(color), 1.5) { StartLineCap = PenLineCap.Round, EndLineCap = PenLineCap.Round };
        if (Remaining >= 99.999)
        {
            dc.DrawEllipse(null, pen, center, radius, radius);
            return;
        }
        dc.DrawEllipse(null, new Pen(track, 1.5), center, radius, radius);
        if (Remaining <= 0) return;
        var sweep = Math.Clamp(Remaining, 0, 100) / 100 * 2 * Math.PI;
        var start = -Math.PI / 2;
        var end = start + sweep;
        var startPoint = new Point(center.X + radius * Math.Cos(start), center.Y + radius * Math.Sin(start));
        var endPoint = new Point(center.X + radius * Math.Cos(end), center.Y + radius * Math.Sin(end));
        var geometry = new StreamGeometry();
        using (var context = geometry.Open())
        {
            context.BeginFigure(startPoint, false, false);
            context.ArcTo(endPoint, new Size(radius, radius), 0, sweep > Math.PI, SweepDirection.Clockwise, true, false);
        }
        geometry.Freeze();
        dc.DrawGeometry(null, pen, geometry);
    }
}
