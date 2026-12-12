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
    private JsonNode? catalog;
    private string? pending;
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
        retry.HorizontalAlignment = HorizontalAlignment.Left;
        retry.Margin = new Thickness(0, 8, 0, 0);
        retry.Click += async (_, _) => { unconfirmed = false; await Load(); };
        panel.Children.Add(current);
        panel.Children.Add(rows);
        panel.Children.Add(feedback);
        panel.Children.Add(retry);
        Content = new ScrollViewer { Content = panel, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        Loaded += async (_, _) => await Load();
        Render();
    }

    internal static string NodeLabel(JsonNode node) => (string?)node["code"] ?? "—";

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
        var nodes = Nodes(catalog);
        var connectedId = (string?)catalog?["connectedNodeId"];
        var connected = Connected(catalog);
        current.Text = catalog == null ? T("中继节点", "Relay nodes") :
            connected == null ? T("等待主机连接", "Waiting for the host") :
            T("当前连接", "Current connection") + " · " + NodeLabel(connected);
        var targetId = pending ?? (string?)catalog?["assignment"]?["pendingNodeId"];
        retry.Visibility = !busy && (unavailable || targetId != null) ? Visibility.Visible : Visibility.Collapsed;
        retry.Content = unavailable ? T("重试", "Retry") : T("刷新", "Refresh");
        rows.Children.Clear();
        if (nodes.Count == 0 && catalog != null)
            rows.Children.Add(new TextBlock { Text = T("暂无可用中继节点", "No eligible relay nodes") });
        foreach (var node in nodes)
        {
            if ((string?)node["nodeId"] is not string id) continue;
            var label = NodeLabel(node);
            if (id == targetId) label += " · " + T("等待主机连接", "Waiting for the host");
            var button = new Button
            {
                Content = label, Margin = new Thickness(0, 0, 0, 6), MinHeight = 38,
                IsEnabled = !busy && !unavailable && targetId == null && (bool?)node["selectable"] == true && catalog?["assignment"] != null && id != connectedId,
            };
            button.SetResourceReference(BackgroundProperty, "LinkCard");
            button.SetResourceReference(ForegroundProperty, "LinkText");
            button.SetResourceReference(BorderBrushProperty, "LinkLine");
            button.Click += async (_, _) => await Select(id);
            rows.Children.Add(button);
        }
        feedback.Text = unconfirmed
            ? T("未确认主机已连接新节点。", "The host’s new relay connection could not be verified.")
            : unavailable ? T("暂时无法读取中继节点，请重试。", "Couldn’t load relay nodes. Try again.") : "";
    }

    private async Task Load()
    {
        retry.IsEnabled = false;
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
        finally { retry.IsEnabled = true; Render(); }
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
