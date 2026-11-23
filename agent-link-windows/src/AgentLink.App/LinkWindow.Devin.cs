using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;

namespace AgentLink;

public partial class LinkWindow
{
    private sealed record DevinSession(string Id, string Label);

    private void ShowDevinLocal(ManagedAgent agent)
    {
        var dialog = new Window
        {
            Owner = this, Title = "Devin Local", Width = 540, MinWidth = 410,
            SizeToContent = SizeToContent.Height, MaxHeight = 680,
            WindowStartupLocation = WindowStartupLocation.CenterOwner,
        };
        LinkTheme.Apply(dialog.Resources);
        var panel = new StackPanel { Margin = new Thickness(18) };
        var login = new Button { Content = "连接 Devin", Padding = new Thickness(10, 3, 10, 3) };
        var reload = new Button { Content = "刷新会话", Padding = new Thickness(10, 3, 10, 3), Margin = new Thickness(8, 0, 0, 0) };
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 0, 0, 10) };
        actions.Children.Add(login);
        actions.Children.Add(reload);
        panel.Children.Add(actions);

        var sessions = new ComboBox { DisplayMemberPath = nameof(DevinSession.Label), Margin = new Thickness(0, 0, 0, 10) };
        AutomationProperties.SetName(sessions, "选择 Devin Local 会话");
        panel.Children.Add(new TextBlock { Text = "原会话", Margin = new Thickness(0, 0, 0, 4) });
        panel.Children.Add(sessions);
        var input = new TextBox
        {
            AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MaxLength = 12000, MinHeight = 90,
            MaxHeight = 170, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        };
        AutomationProperties.SetName(input, "要发送到原会话的消息");
        panel.Children.Add(new TextBlock { Text = "消息", Margin = new Thickness(0, 0, 0, 4) });
        panel.Children.Add(input);
        var send = new Button
        {
            Content = "发送到原会话", IsEnabled = false, HorizontalAlignment = HorizontalAlignment.Right,
            Margin = new Thickness(0, 8, 0, 0), Padding = new Thickness(12, 4, 12, 4),
        };
        panel.Children.Add(send);
        var status = new TextBlock
        {
            TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 8, 0, 0),
            Style = (Style)dialog.Resources["SecondaryText"],
        };
        AutomationProperties.SetLiveSetting(status, AutomationLiveSetting.Polite);
        panel.Children.Add(status);
        var response = new TextBox
        {
            IsReadOnly = true, TextWrapping = TextWrapping.Wrap, MaxHeight = 210,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            Visibility = Visibility.Collapsed, Margin = new Thickness(0, 8, 0, 0),
        };
        AutomationProperties.SetName(response, "Devin 回复");
        panel.Children.Add(response);
        dialog.Content = new ScrollViewer { Content = panel, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };

        using var closed = new CancellationTokenSource();
        var active = false;
        void UpdateButtons()
        {
            login.IsEnabled = reload.IsEnabled = sessions.IsEnabled = input.IsEnabled = !active;
            send.IsEnabled = !active && sessions.SelectedItem is DevinSession && !string.IsNullOrWhiteSpace(input.Text);
        }
        input.TextChanged += (_, _) => UpdateButtons();
        sessions.SelectionChanged += (_, _) => UpdateButtons();

        async Task LoadAsync()
        {
            reload.IsEnabled = false;
            try
            {
                var selected = (sessions.SelectedItem as DevinSession)?.Id;
                var list = await LinkProtocol.CallAsync(new("devinSessions", agent.Key), closed.Token);
                if (!list.Ok) { status.Text = list.Error; return; }
                var items = (list.Data as JsonArray)?.OfType<JsonObject>().Where(row => Text(row, "engine") == "devin")
                    .Select(row => new DevinSession(Text(row, "id") ?? "", Label(row)))
                    .Where(item => item.Id != "").ToArray() ?? [];
                sessions.ItemsSource = items;
                sessions.SelectedItem = items.FirstOrDefault(item => item.Id == selected);
                if (items.Length == 0) status.Text = "此来源没有 Devin Local 会话。";
            }
            catch (Exception error) when (IsUnavailable(error)) { status.Text = "后台暂不可用。"; }
            finally { UpdateButtons(); }
        }

        async Task WaitAsync(LinkReply result, bool clearMessage)
        {
            if (!result.Ok) { status.Text = result.Error; return; }
            if (result.Data is not JsonObject item || Text(item, "id") is not { } id) return;
            while (Text(item, "state") == "RUNNING")
            {
                await Task.Delay(1000, closed.Token);
                var check = await LinkProtocol.CallAsync(new("devinStatus"), closed.Token);
                if (!check.Ok || check.Data is not JsonObject next || Text(next, "id") != id)
                {
                    status.Text = "操作状态暂不可用。发送后请先检查原会话。";
                    return;
                }
                item = next;
            }
            status.Text = Text(item, "message");
            response.Text = Text(item, "reply") ?? "";
            response.Visibility = response.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
            if (clearMessage && Text(item, "state") == "COMPLETED") input.Clear();
        }

        async Task RunAsync(LinkRequest request, string busy, bool clearMessage = false)
        {
            if (active) return;
            active = true;
            UpdateButtons();
            status.Text = busy;
            try { await WaitAsync(await LinkProtocol.CallAsync(request, closed.Token), clearMessage); }
            catch (Exception error) when (IsUnavailable(error)) { status.Text = "操作状态暂不可用。发送后请先检查原会话。"; }
            finally { active = false; UpdateButtons(); }
        }

        login.Click += async (_, _) => await RunAsync(new("devinAuthorize"), "请在 Devin 浏览器页面完成授权…");
        reload.Click += async (_, _) => await LoadAsync();
        send.Click += async (_, _) =>
        {
            if (sessions.SelectedItem is DevinSession session)
                await RunAsync(new("devinSend", agent.Key,
                    new JsonObject { ["sessionId"] = session.Id, ["content"] = input.Text }), "正在接续 Devin 原会话…", true);
        };
        dialog.Loaded += async (_, _) =>
        {
            await LoadAsync();
            if (!active) await RunAsync(new("devinStatus"), status.Text);
        };
        dialog.Closed += (_, _) => closed.Cancel();
        choosingWorker = true;
        try { dialog.ShowDialog(); }
        finally { choosingWorker = false; }
    }

    private static string Label(JsonObject row)
    {
        var title = Text(row, "title");
        var id = Text(row, "id");
        var at = DateTimeOffset.TryParse(Text(row, "at"), out var stamp) ? stamp.ToLocalTime().ToString("MM-dd HH:mm") : "";
        return $"{at}  {(string.IsNullOrWhiteSpace(title) ? id : title)}  ·  {id}".Trim();
    }
}
