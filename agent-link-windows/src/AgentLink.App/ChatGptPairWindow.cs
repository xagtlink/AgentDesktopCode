using System.ComponentModel;
using System.IO;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;

namespace AgentLink;

internal sealed class ChatGptPairWindow : Window
{
    private readonly StackPanel content = new() { Margin = new Thickness(20) };
    private readonly PasswordBox invitation = new() { MaxLength = 1024, MinHeight = 30, Padding = new Thickness(5, 4, 5, 4) };
    private readonly TextBox check = new() { MaxLength = 16, MinHeight = 30, FontFamily = new FontFamily("Consolas") };
    private readonly TextBlock mark = new() { FontFamily = new FontFamily("Consolas"), VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(10, 0, 0, 0) };
    private readonly TextBox ticketCode = new()
    {
        IsReadOnly = true, TextWrapping = TextWrapping.Wrap, FontFamily = new FontFamily("Consolas"), FontSize = 11,
        MaxHeight = 90, Visibility = Visibility.Collapsed, Margin = new Thickness(0, 8, 0, 0),
    };
    private readonly StackPanel inputPanel = new();
    private readonly StackPanel previewPanel = new() { Visibility = Visibility.Collapsed };
    private readonly TextBlock previewOrigin = new() { FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap };
    private readonly TextBlock previewCert = new() { FontFamily = new FontFamily("Consolas"), FontSize = 12, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 4, 0, 0) };
    private readonly TextBox alias = new() { Text = "Linux", MaxLength = 60, MinHeight = 30, Margin = new Thickness(0, 4, 0, 8) };
    private readonly StackPanel peersPanel = new();
    private readonly TextBlock message = new() { TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 10, 0, 0) };
    private readonly Button generate;
    private readonly Button open;
    private readonly Button confirm;
    private JsonArray peers = [];
    private string? ticketMark;
    private string? pairId;
    private string? removing;
    private bool busy;

    internal ChatGptPairWindow()
    {
        Title = "配对 Linux 来源";
        Width = 610;
        Height = 650;
        MinWidth = 520;
        MinHeight = 420;
        ShowInTaskbar = false;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        LinkTheme.Apply(Resources);
        SetResourceReference(BackgroundProperty, "LinkSurface");
        SetResourceReference(ForegroundProperty, "LinkText");
        message.SetResourceReference(TextBlock.ForegroundProperty, "LinkSecondary");

        var header = new DockPanel { Margin = new Thickness(0, 0, 0, 6) };
        var close = MainWindow.Action("关闭", Close);
        DockPanel.SetDock(close, Dock.Right);
        header.Children.Add(close);
        var title = MainWindow.Text("配对 Linux 来源", 20);
        title.FontWeight = FontWeights.SemiBold;
        header.Children.Add(title);
        content.Children.Add(header);

        AddWrapped("1  在 Linux Link 容器运行 node /app/pair-chatgpt.mjs，选择新配对。", 13);
        var ticketRow = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 8, 0, 0) };
        generate = MainWindow.Action("生成并复制临时公钥", () => _ = RunAsync(GenerateAsync));
        ticketRow.Children.Add(generate);
        ticketRow.Children.Add(mark);
        content.Children.Add(ticketRow);
        content.Children.Add(ticketCode);

        AddWrapped("2  在 Linux 选择会话和权限。粘贴加密邀请，输入 Linux 显示的核对码。", 13).Margin = new Thickness(0, 10, 0, 4);
        var inviteLabel = MainWindow.Text("加密邀请", 13);
        inviteLabel.Margin = new Thickness(0, 6, 0, 4);
        inputPanel.Children.Add(inviteLabel);
        AutomationProperties.SetLabeledBy(invitation, inviteLabel);
        inputPanel.Children.Add(invitation);
        var checkLabel = MainWindow.Text("16 位邀请码", 13);
        checkLabel.Margin = new Thickness(0, 8, 0, 4);
        inputPanel.Children.Add(checkLabel);
        AutomationProperties.SetLabeledBy(check, checkLabel);
        inputPanel.Children.Add(check);
        open = MainWindow.Action("核对并预览", () => _ = RunAsync(OpenAsync));
        open.HorizontalAlignment = HorizontalAlignment.Left;
        open.Margin = new Thickness(0, 8, 0, 0);
        inputPanel.Children.Add(open);
        content.Children.Add(inputPanel);

        previewPanel.Children.Add(previewOrigin);
        var certLabel = MainWindow.Text("证书 SHA-256", 12, "LinkSecondary");
        certLabel.Margin = new Thickness(0, 6, 0, 0);
        previewPanel.Children.Add(certLabel);
        previewPanel.Children.Add(previewCert);
        var aliasLabel = MainWindow.Text("设备别名", 13);
        aliasLabel.Margin = new Thickness(0, 8, 0, 0);
        previewPanel.Children.Add(aliasLabel);
        AutomationProperties.SetLabeledBy(alias, aliasLabel);
        previewPanel.Children.Add(alias);
        confirm = MainWindow.Action("确认登记此来源", () => _ = RunAsync(ConfirmAsync));
        confirm.HorizontalAlignment = HorizontalAlignment.Left;
        previewPanel.Children.Add(confirm);
        content.Children.Add(previewPanel);

        content.Children.Add(message);
        content.Children.Add(new Separator { Margin = new Thickness(0, 12, 0, 8) });
        var peersTitle = MainWindow.Text("已登记的来源", 13);
        peersTitle.FontWeight = FontWeights.Medium;
        content.Children.Add(peersTitle);
        content.Children.Add(peersPanel);

        Content = new ScrollViewer { Content = content, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        Closing += (_, e) => { if (busy) e.Cancel = true; };
        Loaded += async (_, _) => await RunAsync(LoadPeersAsync);
        UpdateButtons();
    }

    private TextBlock AddWrapped(string text, double size)
    {
        var block = new TextBlock { Text = text, FontSize = size, TextWrapping = TextWrapping.Wrap };
        content.Children.Add(block);
        return block;
    }

    private async Task RunAsync(Func<Task> action)
    {
        if (busy) return;
        busy = true;
        content.IsEnabled = false;
        try { await action(); }
        catch (ChatGptFailure error) { message.Text = error.Message; }
        catch (Exception error) when (MainWindow.IsUnavailable(error) || error is Win32Exception or UnauthorizedAccessException)
        {
            message.Text = "请检查 Link 连接及已登记列表。";
        }
        finally
        {
            busy = false;
            content.IsEnabled = true;
            UpdateButtons();
        }
    }

    private void UpdateButtons()
    {
        generate.IsEnabled = !busy && previewPanel.Visibility != Visibility.Visible;
        open.IsEnabled = !busy && ticketMark is not null && previewPanel.Visibility != Visibility.Visible;
        confirm.IsEnabled = !busy && previewPanel.Visibility == Visibility.Visible && pairId is not null;
    }

    private async Task LoadPeersAsync()
    {
        var data = await ChatGptIpc.CallAsync(new("chatGptPeers"));
        peers = data?["items"] as JsonArray ?? [];
        RenderPeers();
    }

    private void RenderPeers()
    {
        peersPanel.Children.Clear();
        if (peers.Count == 0)
        {
            peersPanel.Children.Add(MainWindow.Text("暂无已登记的来源。", 13, "LinkSecondary"));
            return;
        }
        foreach (var peer in peers.OfType<JsonObject>())
        {
            var id = MainWindow.ToText(peer["peerId"]);
            if (string.IsNullOrEmpty(id)) continue;
            var line = new DockPanel { Margin = new Thickness(0, 4, 0, 0) };
            var remove = MainWindow.Action(removing == id ? "确认解除" : "解除配对", () => _ = RunAsync(() => RemoveAsync(id)));
            remove.MinHeight = 26;
            remove.Padding = new Thickness(8, 2, 8, 2);
            DockPanel.SetDock(remove, Dock.Right);
            line.Children.Add(remove);
            var label = MainWindow.Text($"{MainWindow.ToText(peer["name"]) ?? ""} · {MainWindow.ToText(peer["origin"]) ?? ""} · {Suffix(id, 8)}", 13);
            label.TextWrapping = TextWrapping.Wrap;
            label.VerticalAlignment = VerticalAlignment.Center;
            label.Margin = new Thickness(0, 0, 8, 0);
            line.Children.Add(label);
            peersPanel.Children.Add(line);
        }
    }

    private async Task GenerateAsync()
    {
        var data = await ChatGptIpc.CallAsync(new("chatGptPairTicket"));
        var code = MainWindow.ToText(data?["code"]);
        var newMark = MainWindow.ToText(data?["mark"]);
        if (string.IsNullOrEmpty(code) || string.IsNullOrEmpty(newMark)) throw new ChatGptFailure("生成公钥失败。");
        ticketMark = newMark;
        mark.Text = newMark;
        ticketCode.Text = code;
        if (ChatGptIpc.TryCopy(code))
        {
            ticketCode.Visibility = Visibility.Collapsed;
            message.Text = "公钥有效十分钟。请在 Linux 端核对公钥码。";
        }
        else
        {
            ticketCode.Visibility = Visibility.Visible;
            message.Text = "公钥已生成，但暂时无法写入剪贴板。请手动复制上方公钥。";
        }
    }

    private async Task OpenAsync()
    {
        var code = invitation.Password.Trim();
        var checkText = check.Text.Trim();
        var data = await ChatGptIpc.CallAsync(new("chatGptPairOpen", Args: new JsonObject
        {
            ["code"] = code,
            ["check"] = checkText,
        }));
        var newPairId = MainWindow.ToText(data?["pairId"]);
        var origin = MainWindow.ToText(data?["origin"]);
        var cert = MainWindow.ToText(data?["certSha256"]);
        if (string.IsNullOrEmpty(newPairId) || string.IsNullOrEmpty(origin) || string.IsNullOrEmpty(cert))
            throw new ChatGptFailure("邀请过期、已使用或核对码不匹配。");
        pairId = newPairId;
        previewOrigin.Text = origin;
        previewCert.Text = cert;
        previewPanel.Visibility = Visibility.Visible;
        inputPanel.Visibility = Visibility.Collapsed;
        invitation.Clear();
        check.Clear();
        ticketMark = null;
        mark.Text = "";
        ticketCode.Text = "";
        ticketCode.Visibility = Visibility.Collapsed;
        message.Text = "";
    }

    private async Task ConfirmAsync()
    {
        var deviceName = alias.Text.Trim();
        if (deviceName.Length is < 1 or > 60) throw new ChatGptFailure("请输入 1 至 60 个字符的设备别名。");
        if (pairId is null) throw new ChatGptFailure("邀请已失效，请重新生成临时公钥。");
        var data = await ChatGptIpc.CallAsync(new("chatGptPairConfirm", Args: new JsonObject
        {
            ["pairId"] = pairId,
            ["name"] = deviceName,
        }));
        pairId = null;
        previewPanel.Visibility = Visibility.Collapsed;
        inputPanel.Visibility = Visibility.Visible;
        message.Text = MainWindow.ToText(data?["notice"]) ?? "已登记。返回选择此来源，另行授权 ChatGPT。";
        if (data?["peers"] is JsonArray listed)
        {
            peers = listed;
            RenderPeers();
        }
        else await LoadPeersAsync();
    }

    private async Task RemoveAsync(string id)
    {
        if (removing != id)
        {
            removing = id;
            message.Text = "解除后相关读取失效。来源端授权需在 Linux 单独撤销。";
            RenderPeers();
            return;
        }
        await ChatGptIpc.CallAsync(new("chatGptPeerRemove", id));
        removing = null;
        message.Text = "已解除";
        await LoadPeersAsync();
    }

    private static string Suffix(string value, int length) =>
        value.Length <= length ? value : value[^length..];
}
