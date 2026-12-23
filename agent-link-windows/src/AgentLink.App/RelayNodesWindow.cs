using System.IO;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using static AgentLink.Ui;

namespace AgentLink;

// Only explicit member node selection opens this dialog. All connection
// test entry points go straight to ConnectionTestWindow.
internal sealed class RelayNodesWindow : Window
{
    internal static string Label => T("切换中继", "Switch relay");
    private readonly StackPanel rows = new();
    private readonly TextBlock current = new() { FontWeight = FontWeights.SemiBold, FontSize = 16 };
    private readonly TextBlock feedback = new() { TextWrapping = TextWrapping.Wrap };
    private readonly Button retry = new() { Content = T("重试", "Retry"), Padding = new Thickness(12, 5, 12, 5) };
    private readonly Button measure = new() { Content = T("测速", "Measure"), Padding = new Thickness(12, 5, 12, 5) };
    private JsonNode? catalog;
    private string? pending;
    private bool loading;
    private bool busy;
    private bool unavailable;
    private bool unconfirmed;

    internal RelayNodesWindow()
    {
        Title = Label;
        Width = 380;
        SizeToContent = SizeToContent.Height;
        MaxHeight = SystemParameters.WorkArea.Height - 24;
        ResizeMode = ResizeMode.NoResize;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        LinkTheme.Apply(Resources);
        SetResourceReference(BackgroundProperty, "LinkSurface");
        SetResourceReference(ForegroundProperty, "LinkText");
        FontFamily = new System.Windows.Media.FontFamily("Segoe UI Variable, Segoe UI, Microsoft YaHei UI");
        FontSize = 14;
        var panel = new StackPanel { Margin = new Thickness(20) };
        current.Margin = new Thickness(0, 0, 0, 12);
        feedback.SetResourceReference(ForegroundProperty, "LinkWarn");
        measure.HorizontalAlignment = HorizontalAlignment.Left;
        measure.Margin = new Thickness(0, 0, 8, 0);
        measure.Click += async (_, _) => { unconfirmed = false; await Load(forceMeasure: true); };
        retry.HorizontalAlignment = HorizontalAlignment.Left;
        retry.Click += async (_, _) => { unconfirmed = false; await Load(); };
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 8, 0, 0) };
        actions.Children.Add(measure);
        actions.Children.Add(retry);
        panel.Children.Add(current);
        panel.Children.Add(rows);
        panel.Children.Add(feedback);
        panel.Children.Add(actions);
        Content = new ScrollViewer { Content = panel, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        Loaded += async (_, _) => await Load();
        Render();
    }

    internal static string NodeLabel(JsonNode node) => (string?)node["code"] ?? "—";

    private static List<JsonNode> Nodes(JsonNode? data) =>
        (data?["nodes"] as JsonArray)?.OfType<JsonNode>().ToList() ?? new();

    internal static string[] ConnectedIds(JsonNode? data)
    {
        var ids = new List<string>();
        if ((string?)data?["connectedNodeId"] is { Length: > 0 } main) ids.Add(main);
        if (data?["connectedNodeIds"] is JsonArray list)
            foreach (var item in list)
                if ((string?)item is { Length: > 0 } id && !ids.Contains(id, StringComparer.Ordinal)) ids.Add(id);
        return ids.ToArray();
    }

    internal static JsonNode? Connected(JsonNode? data)
    {
        var active = data?["activeNode"];
        foreach (var id in ConnectedIds(data))
        {
            var node = Nodes(data).FirstOrDefault(item => (string?)item["nodeId"] == id)
                ?? (id == (string?)active?["nodeId"] ? active : null);
            if (node != null) return node;
        }
        return null;
    }

    private void Render()
    {
        var nodes = Nodes(catalog);
        var connectedIds = ConnectedIds(catalog);
        var connected = Connected(catalog);
        var best = RelayMeasurements.BestConnected(connectedIds);
        current.Text = catalog == null ? T("中继节点", "Relay nodes") :
            connected == null ? T("等待主机连接", "Waiting for the host") :
            T("当前连接", "Current connection") + " · " + NodeLabel(connected)
                + (best is int ms ? $" ·  {ms} ms" : "");
        var targetId = pending ?? (string?)catalog?["assignment"]?["pendingNodeId"];
        retry.Visibility = !busy && (unavailable || targetId != null) ? Visibility.Visible : Visibility.Collapsed;
        retry.IsEnabled = !loading;
        retry.Content = unavailable ? T("重试", "Retry") : T("刷新", "Refresh");
        measure.Content = RelayMeasurements.MeasuredAt is null ? T("测速", "Measure") : T("重新测速", "Measure again");
        measure.IsEnabled = !loading && !busy && !unavailable && nodes.Count > 0;
        rows.Children.Clear();
        if (nodes.Count == 0 && catalog != null)
            rows.Children.Add(new TextBlock { Text = T("暂无可用中继节点", "No eligible relay nodes") });
        foreach (var node in nodes)
        {
            if ((string?)node["nodeId"] is not string id) continue;
            var label = NodeLabel(node);
            if (id == targetId) label += " · " + T("等待主机连接", "Waiting for the host");
            var latency = RelayMeasurements.For(id);
            if (latency is int value) label += $" ·  {value} ms";
            else if (RelayMeasurements.MeasuredAt is null) label += " · " + T("待测速", "Not measured");
            else label += " · " + T("未测到", "No sample");
            var button = new Button
            {
                Content = label, Margin = new Thickness(0, 0, 0, 6), MinHeight = 38,
                IsEnabled = !busy && !unavailable && targetId == null && (bool?)node["selectable"] == true && catalog?["assignment"] != null && id != (string?)catalog?["connectedNodeId"],
            };
            button.SetResourceReference(BackgroundProperty, "LinkCard");
            button.SetResourceReference(ForegroundProperty, "LinkText");
            button.SetResourceReference(BorderBrushProperty, "LinkLine");
            button.Click += async (_, _) => await Select(id);
            rows.Children.Add(button);
        }
        var notice = RelayMeasurements.Notice;
        feedback.Text = unconfirmed
            ? T("未确认主机已连接新节点。", "The host’s new relay connection could not be verified.")
            : notice ?? (unavailable ? T("暂时无法读取中继节点，请重试。", "Couldn’t load relay nodes. Try again.") : "");
    }

    private async Task Load(bool measure = true, bool forceMeasure = false)
    {
        if (loading) return;
        loading = true;
        Render();
        try
        {
            var reply = await LinkProtocol.CallAsync(new LinkRequest("relayNodes"));
            if (!reply.Ok)
            {
                unavailable = true;
                RelayMeasurements.Clear(RelayMeasurements.UnavailableNotice);
                return;
            }
            catalog = reply.Data;
            unavailable = false;
            if (Nodes(catalog).Count == 0)
            {
                RelayMeasurements.Clear();
                return;
            }
            if (!measure) return;
            if (!await RelayMeasurements.LoadAsync(forceMeasure))
                RelayMeasurements.Clear(RelayMeasurements.UnavailableNotice);
        }
        catch (Exception error) when (error is IOException or OperationCanceledException or TimeoutException)
        {
            unavailable = true;
            RelayMeasurements.Clear(RelayMeasurements.UnavailableNotice);
        }
        finally { loading = false; Render(); }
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
                await Load(measure: false);
                if (!unavailable && (string?)catalog?["connectedNodeId"] == nodeId) return;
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
