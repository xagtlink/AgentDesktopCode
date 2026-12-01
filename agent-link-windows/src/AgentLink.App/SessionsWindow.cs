using System.Diagnostics;
using System.IO;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace AgentLink;

/// <summary>A workspace's shared sessions — the same rows the phone sees
/// (bridge GET /local/v1/history?engine&projectId): sessions whose cwd sits
/// inside the registered project, with live/paused badges. Opening a row
/// shows the transcript window where the desktop acts as a second client of
/// the session.</summary>
internal sealed class SessionsWindow : Window
{
    private readonly ManagedAgent agent;
    private readonly StackPanel list;
    private readonly TextBlock status;

    internal SessionsWindow(Window owner, ManagedAgent agent)
    {
        this.agent = agent;
        var engineName = agent.Engine switch { "claude" => "Claude Code", "codex" => "Codex", var e => e };
        Title = $"{engineName} 会话 — {agent.Project}";
        Owner = owner;
        Width = 560; Height = 520;
        MinWidth = 380; MinHeight = 280;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        LinkTheme.Apply(Resources);
        Background = (Brush)Resources["LinkSurface"];

        var root = new Grid { Margin = new Thickness(12) };
        root.RowDefinitions.Add(new() { Height = GridLength.Auto });
        root.RowDefinitions.Add(new() { Height = new GridLength(1, GridUnitType.Star) });
        root.RowDefinitions.Add(new() { Height = GridLength.Auto });

        var head = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
        var refresh = new Button { Content = "刷新", MinHeight = 26, Padding = new Thickness(10, 2, 10, 2) };
        DockPanel.SetDock(refresh, Dock.Right);
        refresh.Click += async (_, _) => await LoadAsync();
        head.Children.Add(refresh);
        head.Children.Add(new TextBlock
        {
            Text = "此工作区的会话", FontSize = 13, FontWeight = FontWeights.SemiBold,
            VerticalAlignment = VerticalAlignment.Center,
        });
        root.Children.Add(head);

        var scroll = new ScrollViewer
        {
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            BorderBrush = (Brush)Resources["LinkLine"], BorderThickness = new Thickness(1),
        };
        list = new StackPanel { Margin = new Thickness(6, 4, 6, 4) };
        scroll.Content = list;
        Grid.SetRow(scroll, 1);
        root.Children.Add(scroll);

        status = new TextBlock
        {
            FontSize = 11, Foreground = (Brush)Resources["LinkSecondary"],
            Margin = new Thickness(0, 6, 0, 0), TextTrimming = TextTrimming.CharacterEllipsis,
        };
        Grid.SetRow(status, 2);
        root.Children.Add(status);

        Content = root;
        Loaded += async (_, _) => await LoadAsync();
    }

    private async Task LoadAsync()
    {
        list.Children.Clear();
        status.Foreground = (Brush)Resources["LinkSecondary"];
        status.Text = "加载中…";
        try
        {
            var reply = await LinkProtocol.CallAsync(new("agentSessionList", agent.Key));
            if (!reply.Ok) throw new IOException(reply.Error ?? "读取失败");
            var items = (reply.Data as JsonObject)?["items"] as JsonArray;
            list.Children.Clear();
            if (items is null || items.Count == 0)
            {
                status.Text = "此工作区还没有会话——手机或 CLI 里开一个就会出现";
                return;
            }
            status.Text = "";
            foreach (var node in items)
            {
                if (node is not JsonObject item) continue;
                var id = item["id"]?.GetValue<string>() ?? "";
                var title = item["title"]?.GetValue<string>();
                if (title is not { Length: > 0 }) title = "(无标题)";
                var at = item["at"]?.GetValue<string>() ?? "";
                var live = item["live"]?.GetValue<bool>() == true;
                var paused = item["paused"]?.GetValue<bool>() == true;
                list.Children.Add(Row(id, title, at, live, paused));
            }
        }
        catch (Exception error)
        {
            status.Text = error.Message;
            status.Foreground = (Brush)Resources["LinkWarn"];
        }
    }

    private Button Row(string sessionId, string title, string at, bool live, bool paused)
    {
        var grid = new Grid();
        grid.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new() { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new() { Width = GridLength.Auto });

        var dot = new TextBlock
        {
            Text = "●", FontSize = 9,
            Foreground = (Brush)Resources[paused ? "LinkWarn" : "LinkReady"],
            VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(4, 0, 6, 0),
            Visibility = live || paused ? Visibility.Visible : Visibility.Collapsed,
        };
        grid.Children.Add(dot);

        var label = new TextBlock
        {
            Text = title, FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis,
            VerticalAlignment = VerticalAlignment.Center,
        };
        Grid.SetColumn(label, 1);
        grid.Children.Add(label);

        var when = new TextBlock
        {
            Text = FormatAt(at), FontSize = 10.5,
            Foreground = (Brush)Resources["LinkSecondary"],
            VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(8, 0, 0, 0),
        };
        Grid.SetColumn(when, 2);
        grid.Children.Add(when);

        var button = new Button
        {
            Content = grid, HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Padding = new Thickness(8, 6, 8, 6), Margin = new Thickness(0, 1, 0, 1),
        };
        button.Click += (_, _) => LaunchTui(sessionId);
        return button;
    }

    /// The transcript surface is a terminal, not a window — AgentLink.Tui.exe
    /// sits beside the tray app and renders the shared-session feed itself.
    /// Windows Terminal gets the prettier host when present; otherwise the
    /// plain console window works fine.
    private void LaunchTui(string sessionId)
    {
        var tui = Path.Combine(AppContext.BaseDirectory, "AgentLink.Tui.exe");
        try
        {
            if (File.Exists(tui))
                Process.Start(new ProcessStartInfo(tui) { UseShellExecute = true,
                    ArgumentList = { "--agent", agent.Key, "--engine", agent.Engine, "--session", sessionId } });
            else
                status.Text = "缺少 AgentLink.Tui.exe（与 AgentLink.exe 同目录）";
        }
        catch (Exception error)
        {
            status.Text = "打开会话终端失败：" + error.Message;
            status.Foreground = (Brush)Resources["LinkWarn"];
        }
    }

    private static string FormatAt(string at) =>
        DateTimeOffset.TryParse(at, out var t)
            ? t.LocalDateTime.ToString(t.LocalDateTime.Date == DateTime.Today ? "HH:mm" : "MM-dd HH:mm")
            : "";
}
