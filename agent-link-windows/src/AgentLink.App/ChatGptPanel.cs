using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;

namespace AgentLink;

internal sealed class ChatGptFailure(string message) : Exception(message);

internal static class ChatGptIpc
{
    internal static async Task<JsonNode?> CallAsync(LinkRequest request)
    {
        var reply = await LinkProtocol.CallAsync(request);
        if (!reply.Ok) throw new ChatGptFailure(reply.Error switch
        {
            "GATEWAY_UNAVAILABLE" => "Link 网关暂不可用，请确认电脑连接后重试。",
            null => "操作失败，请检查 Link 版本、连接状态与授权。若撤销失败，请恢复本机服务后重试。",
            _ => reply.Error,
        });
        return reply.Data;
    }

    internal static bool TryCopy(string value)
    {
        try
        {
            Clipboard.SetText(value);
            return true;
        }
        catch (ExternalException) { return false; }
    }
}

internal sealed class ChatGptPanel : StackPanel
{
    private sealed record Choice(JsonObject Row, string Title);

    private readonly TextBox query = new() { MaxLength = 160 };
    private readonly ComboBox sources = new() { DisplayMemberPath = "Title" };
    private readonly CheckBox preview = new() { Content = "分享最近一条消息或任务的目标和输出摘要" };
    private readonly CheckBox history = new() { Content = "允许读取和搜索此会话的完整历史" };
    private readonly CheckBox remoteFiles = new() { Content = "允许读取来源端选定的文本材料" };
    private readonly StackPanel localFile = new() { Orientation = Orientation.Horizontal, Margin = new(0, 4, 0, 4) };
    private readonly Button chooseFile;
    private readonly Button removeFile;
    private readonly TextBlock fileName;
    private readonly ComboBox days = new()
    {
        ItemsSource = Enumerable.Range(1, 30).ToArray(), SelectedIndex = 0, Width = 72, Margin = new(6, 0, 6, 0),
    };
    private readonly Button issue;
    private readonly StackPanel grantRows = new();
    private readonly TextBlock notice = MainWindow.Text("", 13, "LinkSecondary");
    private string? selectedFile;
    private bool busy;

    internal ChatGptPanel()
    {
        Orientation = Orientation.Vertical;
        Margin = new Thickness(0, 18, 0, 0);
        Children.Add(new Separator { Margin = new Thickness(0, 0, 0, 16) });
        var header = new DockPanel { Margin = new Thickness(0, 0, 0, 6) };
        var pair = MainWindow.Action("跨机配对…", OpenPairing);
        DockPanel.SetDock(pair, Dock.Right);
        header.Children.Add(pair);
        var title = MainWindow.Text("接入 ChatGPT · 只读", 18);
        title.FontWeight = FontWeights.SemiBold;
        header.Children.Add(title);
        Children.Add(header);
        AddWrapped("每次只分享一个本机或已配对的远端会话。同一宿主的其他对话也可能使用授权。建议只在受信的个人项目中安装。", 13, "LinkSecondary");

        var searchLabel = MainWindow.Text("搜索最近的会话或任务 ID", 13);
        searchLabel.Margin = new Thickness(0, 10, 0, 4);
        Children.Add(searchLabel);
        var searchRow = new DockPanel();
        var search = MainWindow.Action("查询", () => _ = RunAsync(RefreshAsync));
        search.Margin = new Thickness(6, 0, 0, 0);
        DockPanel.SetDock(search, Dock.Right);
        searchRow.Children.Add(search);
        query.MinHeight = 30;
        AutomationProperties.SetLabeledBy(query, searchLabel);
        AutomationProperties.SetName(search, "查询 ChatGPT 来源");
        searchRow.Children.Add(query);
        Children.Add(searchRow);

        var sourceLabel = MainWindow.Text("来源", 13);
        sourceLabel.Margin = new Thickness(0, 10, 0, 4);
        Children.Add(sourceLabel);
        sources.MinHeight = 30;
        AutomationProperties.SetLabeledBy(sources, sourceLabel);
        Children.Add(sources);
        sources.SelectionChanged += (_, _) => OnChoiceChanged();

        preview.Margin = new Thickness(0, 8, 0, 0);
        history.Margin = new Thickness(0, 4, 0, 0);
        remoteFiles.Margin = new Thickness(0, 4, 0, 0);
        Children.Add(preview);
        Children.Add(history);
        Children.Add(remoteFiles);

        chooseFile = MainWindow.Action("选择文本材料…", ChooseFile);
        fileName = MainWindow.Text("", 12, "LinkSecondary");
        fileName.Margin = new Thickness(8, 0, 6, 0);
        removeFile = MainWindow.Action("移除", ClearFile);
        localFile.Children.Add(chooseFile);
        localFile.Children.Add(fileName);
        localFile.Children.Add(removeFile);
        Children.Add(localFile);

        var daysRow = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 10, 0, 0) };
        daysRow.Children.Add(MainWindow.Text("有效期", 13));
        daysRow.Children.Add(days);
        daysRow.Children.Add(MainWindow.Text("天（1–30）", 13, "LinkSecondary"));
        Children.Add(daysRow);

        var hint = AddWrapped("默认只分享进度。勾选的正文和材料可能发送给模型。凭据保存在本机中央 env.properties。", 12, "LinkSecondary");
        hint.Margin = new Thickness(0, 6, 0, 8);

        issue = MainWindow.Action("授权并复制无密钥配置", () => _ = RunAsync(IssueAsync));
        issue.HorizontalAlignment = HorizontalAlignment.Left;
        issue.IsEnabled = false;
        Children.Add(issue);

        var configHint = AddWrapped("粘贴到受信项目的 .codex/config.toml，避免重复同名配置。重新打开本地会话后检查 /mcp。撤销后请移除相应配置。", 12, "LinkSecondary");
        configHint.Margin = new Thickness(0, 10, 0, 6);

        var grantHeader = MainWindow.Text("已授权配置", 13);
        grantHeader.FontWeight = FontWeights.Medium;
        grantHeader.Margin = new Thickness(0, 4, 0, 2);
        Children.Add(grantHeader);
        Children.Add(grantRows);

        notice.TextWrapping = TextWrapping.Wrap;
        notice.Margin = new Thickness(0, 10, 0, 0);
        Children.Add(notice);

        UpdateChoiceState();
        Loaded += async (_, _) => await RunAsync(RefreshAsync);
    }

    private TextBlock AddWrapped(string text, double size, string brush)
    {
        var block = MainWindow.Text(text, size, brush);
        block.TextWrapping = TextWrapping.Wrap;
        Children.Add(block);
        return block;
    }

    private async Task RunAsync(Func<Task> action)
    {
        if (busy) return;
        busy = true;
        IsEnabled = false;
        try { await action(); }
        catch (ChatGptFailure error) { notice.Text = error.Message; }
        catch (Exception error) when (MainWindow.IsUnavailable(error) || error is Win32Exception or UnauthorizedAccessException)
        {
            notice.Text = "操作失败，请检查 Link 版本、连接状态与授权。若撤销失败，请恢复本机服务后重试。";
        }
        finally
        {
            busy = false;
            IsEnabled = true;
            UpdateChoiceState();
        }
    }

    private void OnChoiceChanged()
    {
        preview.IsChecked = false;
        history.IsChecked = false;
        remoteFiles.IsChecked = false;
        selectedFile = null;
        UpdateFileUi();
        UpdateChoiceState();
    }

    private void UpdateChoiceState()
    {
        var choice = sources.SelectedItem as Choice;
        var remote = choice?.Row["peerId"] is not null;
        preview.Visibility = remote ? Visibility.Collapsed : Visibility.Visible;
        remoteFiles.Visibility = remote ? Visibility.Visible : Visibility.Collapsed;
        localFile.Visibility = remote ? Visibility.Collapsed : Visibility.Visible;
        issue.IsEnabled = !busy && choice is not null;
    }

    private void UpdateFileUi()
    {
        fileName.Text = selectedFile is null ? "" : Path.GetFileName(selectedFile);
        fileName.Visibility = selectedFile is null ? Visibility.Collapsed : Visibility.Visible;
        removeFile.Visibility = selectedFile is null ? Visibility.Collapsed : Visibility.Visible;
        chooseFile.Content = selectedFile is null ? "选择文本材料…" : "更换文本材料…";
    }

    private void ChooseFile()
    {
        var picker = new Microsoft.Win32.OpenFileDialog
        {
            Title = "选择文本材料",
            CheckFileExists = true,
            Filter = "文本文件 (*.txt;*.md;*.json;*.log;*.csv)|*.txt;*.md;*.json;*.log;*.csv|全部 (*.*)|*.*",
        };
        if (picker.ShowDialog(Window.GetWindow(this)) != true) return;
        selectedFile = picker.FileName;
        UpdateFileUi();
    }

    private void ClearFile()
    {
        selectedFile = null;
        UpdateFileUi();
    }

    private void OpenPairing()
    {
        if (busy) return;
        var window = new ChatGptPairWindow { Owner = Window.GetWindow(this) };
        window.ShowDialog();
        _ = RunAsync(RefreshAsync);
    }

    private async Task RefreshAsync()
    {
        await LoadGrantsAsync();
        var data = await ChatGptIpc.CallAsync(new("chatGptChoices", Args: new JsonObject { ["query"] = query.Text.Trim() }));
        var items = data?["items"] as JsonArray ?? [];
        var choices = items.OfType<JsonObject>().Select(row => new Choice(row, ChoiceTitle(row))).ToArray();
        sources.ItemsSource = choices;
        sources.SelectedIndex = -1;
        OnChoiceChanged();
        notice.Text = MainWindow.ToText(data?["notice"]) ?? $"共 {choices.Length} 个选项";
    }

    private async Task LoadGrantsAsync()
    {
        var data = await ChatGptIpc.CallAsync(new("chatGptReaders"));
        RenderGrants(data?["items"] as JsonArray ?? []);
    }

    private static string ChoiceTitle(JsonObject row)
    {
        var peer = MainWindow.ToText(row["peerId"]);
        if (!string.IsNullOrWhiteSpace(peer))
            return "远端 · " + (MainWindow.ToText(row["name"]) ?? "") + " · " + Suffix(peer, 8);
        var suffix = Suffix(MainWindow.ToText(row["taskId"]) ?? MainWindow.ToText(row["sessionId"]) ?? "", 8);
        var parts = new[] { MainWindow.ToText(row["engine"]), MainWindow.ToText(row["title"]), suffix }
            .Where(part => !string.IsNullOrEmpty(part));
        var title = string.Join(" · ", parts);
        return title.Length == 0 ? "未命名来源" : title;
    }

    private static string Suffix(string value, int length) =>
        value.Length <= length ? value : value[^length..];

    private static string GrantKey(JsonObject row)
    {
        var key = MainWindow.ToText(row["key"]);
        if (!string.IsNullOrWhiteSpace(key)) return key;
        var name = MainWindow.ToText(row["name"]) ?? "";
        return name.StartsWith("ChatGPT-", StringComparison.Ordinal) ? name[8..] : "";
    }

    private void RenderGrants(JsonArray items)
    {
        grantRows.Children.Clear();
        if (items.Count == 0)
        {
            grantRows.Children.Add(MainWindow.Text("暂无已授权的 ChatGPT 配置。", 13, "LinkSecondary"));
            return;
        }
        foreach (var row in items.OfType<JsonObject>())
        {
            var name = MainWindow.ToText(row["name"]) ?? "ChatGPT";
            var displays = name.Length > 17 ? name[..17] : name;
            var expires = MainWindow.ToText(row["expiresAt"]) ?? "";
            var detail = new List<string>();
            if (expires.Length >= 10) detail.Add(expires[..10]);
            if ((row["vendorSessions"] as JsonArray)?.OfType<JsonObject>().FirstOrDefault() is { } vendor &&
                MainWindow.ToText(vendor["sessionId"]) is { Length: > 0 } session)
                detail.Add(Suffix(session, 8));
            else if ((row["tasks"] as JsonArray)?.FirstOrDefault() is JsonValue taskNode &&
                     taskNode.TryGetValue<string>(out var task))
                detail.Add(Suffix(task, 8));
            if ((row["peers"] as JsonArray)?.FirstOrDefault() is JsonValue peerNode &&
                peerNode.TryGetValue<string>(out var peerId))
                detail.Add("远端 " + Suffix(peerId, 8));

            var line = new DockPanel { Margin = new Thickness(0, 4, 0, 0) };
            var actions = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            DockPanel.SetDock(actions, Dock.Right);
            actions.Children.Add(RowAction("复制", row, CopyAsync));
            actions.Children.Add(RowAction("测试", row, TestAsync));
            actions.Children.Add(RowAction("撤销", row, RevokeAsync));
            line.Children.Add(actions);
            var labels = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 8, 0) };
            labels.Children.Add(MainWindow.Text(displays, 13));
            labels.Children.Add(MainWindow.Text(detail.Count == 0 ? "只读授权" : string.Join(" · ", detail), 12, "LinkSecondary"));
            line.Children.Add(labels);
            grantRows.Children.Add(line);
        }
    }

    private Button RowAction(string label, JsonObject row, Func<JsonObject, Task> action)
    {
        var button = MainWindow.Action(label, () => _ = RunAsync(() => action(row)));
        button.MinHeight = 26;
        button.Padding = new Thickness(8, 2, 8, 2);
        button.Margin = new Thickness(4, 0, 0, 0);
        return button;
    }

    private async Task IssueAsync()
    {
        if (sources.SelectedItem is not Choice choice) throw new ChatGptFailure("请先选择会话来源。");
        var row = choice.Row;
        var remote = row["peerId"] is not null && !string.IsNullOrWhiteSpace(MainWindow.ToText(row["peerId"]));
        var id = Guid.NewGuid().ToString("N").ToUpperInvariant();
        var day = days.SelectedItem is int selected ? Math.Clamp(selected, 1, 30) : 1;
        var sharePreview = preview.IsChecked == true;
        var shareHistory = history.IsChecked == true;
        var shareRemoteFiles = remoteFiles.IsChecked == true;
        if (remote && (sharePreview || selectedFile is not null))
            throw new ChatGptFailure("远端来源只支持默认进度或选定的文本材料。");
        if (!remote && sharePreview && selectedFile is not null)
            throw new ChatGptFailure("分享材料时不能再分享最近消息正文。");
        var args = new JsonObject
        {
            ["row"] = row.DeepClone(),
            ["id"] = id,
            ["days"] = day,
            ["history"] = shareHistory,
            ["preview"] = sharePreview,
            ["remoteFiles"] = shareRemoteFiles,
        };
        if (selectedFile is not null) args["files"] = new JsonArray(selectedFile);
        var data = await ChatGptIpc.CallAsync(new("chatGptIssue", id, args));
        await LoadGrantsAsync();
        var snippet = MainWindow.ToText(data?["snippet"]);
        if (snippet is null)
        {
            notice.Text = "授权已生成，但未取得配置文本。请在已授权配置中点击“复制”。";
            return;
        }
        notice.Text = ChatGptIpc.TryCopy(snippet)
            ? "已复制配置。请选择测试，核对只读访问。"
            : "授权已生成，但暂时无法复制配置，请在已授权配置中点击“复制”。";
    }

    private async Task CopyAsync(JsonObject row)
    {
        var key = GrantKey(row);
        var data = await ChatGptIpc.CallAsync(new("chatGptSnippet", key, new JsonObject { ["key"] = key }));
        var snippet = MainWindow.ToText(data?["snippet"]);
        if (snippet is null) throw new ChatGptFailure("未取得配置文本，请重试。");
        if (!ChatGptIpc.TryCopy(snippet)) throw new ChatGptFailure("暂时无法访问剪贴板，请重试。");
        notice.Text = "已复制配置。";
    }

    private async Task TestAsync(JsonObject row)
    {
        var data = await ChatGptIpc.CallAsync(new("chatGptTest", GrantKey(row)));
        notice.Text = data?["ok"]?.GetValue<bool>() == true
            ? "本机已验证目标、会话及进度。客户端请在 ChatGPT 内确认。"
            : "测试失败，请核对授权、服务端口和来源。";
    }

    private async Task RevokeAsync(JsonObject row)
    {
        var data = await ChatGptIpc.CallAsync(new("chatGptRevoke", GrantKey(row), new JsonObject
        {
            ["readerId"] = MainWindow.ToText(row["readerId"]),
        }));
        var revoked = data?["revoked"]?.GetValue<bool>() == true;
        if (revoked)
        {
            if (data?["readers"] is JsonArray readers) RenderGrants(readers);
            else await LoadGrantsAsync();
        }
        notice.Text = MainWindow.ToText(data?["notice"]) ?? (revoked
            ? "授权已撤销，请移除对应的客户端配置。"
            : "已禁用本地配置。服务端撤销未确认，请恢复 Link 后重试，已有进程仍可能访问。");
    }
}
