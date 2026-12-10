using System.Globalization;
using System.IO;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;

namespace AgentLink;

internal sealed class RelayNodesWindow : Window
{
    internal static bool DefaultEnglish => CultureInfo.CurrentUICulture.TwoLetterISOLanguageName != "zh";
    private readonly StackPanel rows = new();
    private readonly TextBlock current = new();
    private readonly TextBlock details = new();
    private readonly TextBlock feedback = new() { TextWrapping = TextWrapping.Wrap };
    private readonly Button measure = new() { MinHeight = 30 };
    private readonly ComboBox language = new() { ItemsSource = new[] { "简体中文", "English" } };
    private readonly Dictionary<string, int?> measurements = new();
    private JsonNode? catalog;
    private DateTimeOffset? measuredAt;
    private string? pending;
    private bool busy;
    private bool unavailable;
    private bool unconfirmed;

    internal RelayNodesWindow()
    {
        Width = 480;
        Height = 440;
        MinWidth = 370;
        MinHeight = 280;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        language.SelectedIndex = DefaultEnglish ? 1 : 0;
        language.SelectionChanged += (_, _) => Render();
        measure.Click += async (_, _) => await Measure();
        var panel = new StackPanel { Margin = new Thickness(18) };
        language.HorizontalAlignment = HorizontalAlignment.Right;
        current.Margin = new Thickness(0, 8, 0, 12);
        details.Margin = new Thickness(0, 4, 0, 8);
        measure.HorizontalAlignment = HorizontalAlignment.Left;
        feedback.Margin = new Thickness(0, 8, 0, 0);
        panel.Children.Add(language);
        panel.Children.Add(current);
        panel.Children.Add(details);
        panel.Children.Add(rows);
        panel.Children.Add(measure);
        panel.Children.Add(feedback);
        Content = new ScrollViewer { Content = panel, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        Loaded += async (_, _) => await Load();
        Render();
    }

    private string T(string zh, string en) => language.SelectedIndex == 1 ? en : zh;

    internal static string NodeLabel(JsonNode node, bool english)
    {
        var code = (string?)node["code"] ?? "";
        var region = (string?)node["regionNames"]?[english ? "en" : "zh-Hans"];
        return string.IsNullOrEmpty(region) ? code : $"{code} · {region}";
    }

    private static List<JsonNode> Nodes(JsonNode? data) =>
        (data?["nodes"] as JsonArray)?.OfType<JsonNode>().ToList() ?? new();

    internal static JsonNode? Connected(JsonNode? data)
    {
        if ((string?)data?["connectedNodeId"] is not string id) return null;
        var active = data?["activeNode"];
        return Nodes(data).FirstOrDefault(node => (string?)node["nodeId"] == id)
            ?? (id == (string?)active?["nodeId"] ? active : null);
    }

    private void Render()
    {
        Title = T("中继节点与测速", "Relay nodes & latency");
        measure.Content = T("重新测速", "Measure again");
        measure.IsEnabled = !busy;
        var nodes = Nodes(catalog);
        var connectedId = (string?)catalog?["connectedNodeId"];
        var connected = Connected(catalog);
        current.Text = T("当前连接", "Current connection") + " · " +
            (connected == null ? T("等待电脑连接", "Waiting for the computer") : NodeLabel(connected, language.SelectedIndex == 1));
        details.Text = T("电脑到节点的 WebSocket 往返时间", "WebSocket round-trip time from this computer");
        if (measuredAt is DateTimeOffset date)
            details.Text += " · " + date.ToLocalTime().ToString("g", CultureInfo.GetCultureInfo(T("zh-CN", "en-US")));
        var targetId = pending ?? (string?)catalog?["assignment"]?["pendingNodeId"];
        rows.Children.Clear();
        if (nodes.Count == 0 && catalog != null)
            rows.Children.Add(new TextBlock { Text = T("暂无可用中继节点", "No eligible relay nodes") });
        foreach (var node in nodes)
        {
            if ((string?)node["nodeId"] is not string id) continue;
            var value = measurements.TryGetValue(id, out var latency)
                ? latency is int ms ? $"{ms} ms" : T("未测到", "Unreachable")
                : T("待测速", "Not measured");
            var label = NodeLabel(node, language.SelectedIndex == 1) + " · " + value;
            if (id == targetId) label += " · " + T("等待电脑连接", "Waiting for the computer");
            var button = new Button
            {
                Content = label, Margin = new Thickness(0, 0, 0, 6), MinHeight = 32,
                IsEnabled = !busy && (bool?)node["selectable"] == true && catalog?["assignment"] != null && id != connectedId,
            };
            button.Click += async (_, _) => await Select(id);
            rows.Children.Add(button);
        }
        feedback.Text = unconfirmed
            ? T("未确认电脑已接上新节点。", "The computer’s new relay connection could not be verified.")
            : unavailable ? T("暂时无法读取中继节点，请重试。", "Couldn’t load relay nodes. Try again.") : "";
    }

    private async Task Load()
    {
        try
        {
            var reply = await LinkProtocol.CallAsync(new LinkRequest("relayNodes"));
            if (!reply.Ok) { unavailable = true; return; }
            catalog = reply.Data;
            unavailable = false;
        }
        catch (Exception error) when (error is IOException or OperationCanceledException or TimeoutException)
        {
            unavailable = true;
        }
        finally { Render(); }
    }

    private async Task Measure()
    {
        busy = true;
        Render();
        try
        {
            if (catalog == null) await Load();
            var reply = await LinkProtocol.CallAsync(new LinkRequest("relayMeasure"));
            if (!reply.Ok || reply.Data?["nodes"] is not JsonArray nodes) { unavailable = true; return; }
            measurements.Clear();
            foreach (var node in nodes)
                if ((string?)node?["nodeId"] is string id) measurements[id] = (int?)node?["latencyMs"];
            if (DateTimeOffset.TryParse((string?)reply.Data?["measuredAt"], out var stamp)) measuredAt = stamp;
            unavailable = false;
        }
        catch (Exception error) when (error is IOException or OperationCanceledException or TimeoutException)
        {
            unavailable = true;
        }
        finally { busy = false; Render(); }
    }

    private async Task Select(string nodeId)
    {
        busy = true;
        pending = nodeId;
        unconfirmed = false;
        Render();
        try
        {
            var reply = await LinkProtocol.CallAsync(new LinkRequest("relaySelect",
                Args: new JsonObject { ["nodeId"] = nodeId }));
            if (!reply.Ok) { unconfirmed = true; return; }
            for (var attempt = 0; attempt < 25 && IsVisible; attempt++)
            {
                await Load();
                if ((string?)catalog?["connectedNodeId"] == nodeId) return;
                await Task.Delay(1500);
            }
            unconfirmed = true;
        }
        catch (Exception error) when (error is IOException or OperationCanceledException or TimeoutException)
        {
            unconfirmed = true;
        }
        finally { busy = false; pending = null; Render(); }
    }
}
