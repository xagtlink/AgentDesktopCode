using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;

namespace AgentLink;

internal sealed class SessionApprovalsWindow : Window
{
    private sealed record AgentChoice(string Id, string Name, string Status)
    {
        public override string ToString() => $"{Name} · {Status}";
    }

    private sealed record ModeChoice(string Id, string Label, string Detail)
    {
        public override string ToString() => Label;
    }

    private readonly Func<LinkRequest, Task<LinkReply>> call;
    private readonly ListBox agentList = new() { Margin = new Thickness(0, 0, 14, 0), BorderThickness = new Thickness(0) };
    private readonly StackPanel detail = new();
    private readonly TextBlock notice = new() { TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 8, 0, 0), Visibility = Visibility.Collapsed };
    private readonly TextBlock pointerInfo = new() { FontSize = 11, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 4, 0, 0) };
    private readonly CheckBox master = new() { Content = "手机审批通知", VerticalAlignment = VerticalAlignment.Center };
    private readonly TextBlock masterStatus = new() { VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(10, 0, 0, 0), FontSize = 12 };
    private readonly Dictionary<string, (string Status, DateTime At)> codexCache = new(StringComparer.Ordinal);
    private readonly DispatcherTimer codexTimer = new() { Interval = TimeSpan.FromSeconds(60) };
    private JsonObject? view;
    private string? selected;
    private string codexTrust = "unknown";
    private bool codexChecking;
    private bool busy;
    private bool building;

    internal SessionApprovalsWindow(Func<LinkRequest, Task<LinkReply>> call)
    {
        this.call = call;
        Title = "会话审批";
        Width = 780;
        Height = 640;
        MinWidth = 640;
        MinHeight = 480;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        LinkTheme.Apply(Resources);
        var secondary = new Style(typeof(TextBlock));
        secondary.Setters.Add(new Setter(TextBlock.ForegroundProperty, Brush("LinkSecondary")));
        secondary.Setters.Add(new Setter(TextBlock.TextWrappingProperty, TextWrapping.Wrap));
        Resources["SecondaryText"] = secondary;
        Background = Brush("LinkSurface");
        Foreground = Brush("LinkText");

        var layout = new DockPanel { Margin = new Thickness(18) };

        var header = new StackPanel { Margin = new Thickness(0, 0, 0, 14) };
        header.Children.Add(new TextBlock { Text = "会话审批", FontSize = 18, FontWeight = FontWeights.SemiBold });
        header.Children.Add(new TextBlock
        {
            Text = "管理本机独立 CLI 会话的审批钩子和手机审批方式，并查看 Codex 钩子的信任状态。",
            Style = Secondary, Margin = new Thickness(0, 4, 0, 0),
        });
        DockPanel.SetDock(header, Dock.Top);
        layout.Children.Add(header);

        var footer = new StackPanel { Margin = new Thickness(0, 12, 0, 0) };
        var masterRow = new StackPanel { Orientation = Orientation.Horizontal };
        master.Click += async (_, _) => await ToggleMasterAsync();
        masterRow.Children.Add(master);
        masterRow.Children.Add(masterStatus);
        footer.Children.Add(masterRow);
        pointerInfo.SetResourceReference(TextBlock.ForegroundProperty, "LinkSecondary");
        footer.Children.Add(pointerInfo);
        notice.SetResourceReference(TextBlock.ForegroundProperty, "LinkWarn");
        footer.Children.Add(notice);
        DockPanel.SetDock(footer, Dock.Bottom);
        layout.Children.Add(footer);

        var center = new Grid();
        center.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(210) });
        center.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        agentList.Background = Brushes.Transparent;
        agentList.SelectionChanged += async (_, _) => await SelectionChangedAsync();
        Grid.SetColumn(agentList, 0);
        var scroll = new ScrollViewer { VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Content = detail };
        Grid.SetColumn(scroll, 1);
        center.Children.Add(agentList);
        center.Children.Add(scroll);
        layout.Children.Add(center);

        Content = layout;

        Loaded += async (_, _) =>
        {
            codexTimer.Start();
            await LoadAsync();
        };
        Closed += (_, _) => codexTimer.Stop();
        codexTimer.Tick += async (_, _) =>
        {
            if (IsVisible && selected is "codex" or "codex-desktop") await CheckCodexAsync(true);
        };
    }

    private Style Secondary => (Style)Resources["SecondaryText"];

    private Brush Brush(string key) => (Brush)Resources[key];

    private Border Card(UIElement child) => new()
    {
        Padding = new Thickness(11),
        Background = Brush("LinkSubtle"),
        CornerRadius = new CornerRadius(8),
        Child = child,
    };

    private TextBlock SecondaryBlock(string text, Thickness margin) => new()
    {
        Text = text,
        Style = Secondary,
        Margin = margin,
    };

    private void AddSection(string title) => detail.Children.Add(new TextBlock
    {
        Text = title,
        FontWeight = FontWeights.SemiBold,
        FontSize = 13,
        Margin = new Thickness(0, 12, 0, 6),
    });

    private void ClearNotice()
    {
        notice.Text = "";
        notice.Visibility = Visibility.Collapsed;
    }

    private void ShowNotice(string text)
    {
        notice.Text = text;
        notice.Visibility = Visibility.Visible;
    }

    private async Task LoadAsync()
    {
        if (busy) return;
        busy = true;
        try
        {
            var reply = await call(new("sessionApprovals"));
            if (reply.Ok && reply.Data is JsonObject data) ApplyView(data);
            else ShowNotice(reply.Error ?? "无法读取会话审批设置。");
        }
        catch (Exception error) when (Unavailable(error))
        {
            ShowNotice("后台暂不可用。");
        }
        finally { busy = false; }
        if (selected is "codex" or "codex-desktop") await CheckCodexAsync(false);
    }

    private void ApplyView(JsonObject data)
    {
        view = data;
        var enabled = Bool(data, "enabled") ?? true;
        var port = Int(data, "hooksPort");
        var available = Bool(data, "hooksAvailable") == true;
        var token = Text(data, "tokenName") ?? "hooks.token";
        var pointer = data["pointer"] as JsonObject;
        var pointerState = Text(pointer, "state");
        var pointerPort = Int(pointer, "port");
        pointerInfo.Text = pointerState switch
        {
            "active" => $"审批端口 {port ?? 0} · 令牌 {token} · 指针生效中",
            "stale" => $"审批端口 {port ?? 0} · 指针端口 {pointerPort ?? 0}（需要修复）",
            _ when port is not null => $"审批端口 {port} · 尚未安装指针",
            _ => "审批端口未就绪 · 尚未安装指针",
        };

        var rows = (data["agents"] as JsonArray)?.OfType<JsonObject>().ToArray() ?? [];
        var choices = rows.Select(row => new AgentChoice(
            Text(row, "id") ?? "",
            Text(row, "name") ?? "",
            StatusText(row))).ToArray();
        AgentChoice? pick = choices.FirstOrDefault(c => c.Id == selected);
        pick ??= choices.FirstOrDefault(c =>
        {
            var row = rows.FirstOrDefault(r => Text(r, "id") == c.Id);
            return row is not null && IsHookedHookable(row);
        });
        pick ??= choices.FirstOrDefault(c => c.Id == "claude");
        pick ??= choices.FirstOrDefault();

        building = true;
        try
        {
            master.IsChecked = enabled;
            master.IsEnabled = true;
            masterStatus.Text = enabled ? "手机审批通知已开启" : "手机审批通知已关闭";
            masterStatus.SetResourceReference(TextBlock.ForegroundProperty, enabled ? "LinkReady" : "LinkSecondary");

            agentList.ItemsSource = choices;
            selected = pick?.Id;
            agentList.SelectedItem = pick;
            if (selected is "codex" or "codex-desktop")
                codexTrust = codexCache.TryGetValue(selected, out var cached) ? cached.Status : "unknown";
        }
        finally { building = false; }
        RebuildDetail();
    }

    private static bool IsHookedHookable(JsonObject agent) =>
        Bool(agent, "hookable") == true && Bool(agent, "hooked") == true && Bool(agent, "hookStale") != true;

    private static bool CodexCandidate(JsonObject agent) =>
        Bool(agent, "installed") == true &&
        (Bool(agent, "hooked") == true || Text(agent, "hookOwner") is not null) &&
        Bool(agent, "hookStale") != true;

    private static string StatusText(JsonObject agent)
    {
        if (Text(agent, "hookOwner") is not null) return Text(agent, "hookOwnerLabel") ?? "Beta 管理";
        if (Bool(agent, "hookable") != true)
            return Text(agent, "id") == "codex-desktop" && CodexCandidate(agent)
                ? "Codex 桌面审批"
                : Text(agent, "id") == "codex-desktop" ? "未检测到审批钩子" : "桌面版";
        if (Bool(agent, "hookStale") == true) return "需要修复";
        if (Bool(agent, "hooked") == true) return "已接管";
        return Bool(agent, "installed") == true ? "未接管" : "未安装";
    }

    private static string StatusLine(JsonObject agent)
    {
        if (Text(agent, "hookOwner") is not null) return "由另一版本管理审批钩子";
        if (Bool(agent, "hookable") != true)
            return Text(agent, "id") == "codex-desktop" ? "Codex 桌面应用" : "桌面应用";
        if (Bool(agent, "hookStale") == true) return "审批钩子需要修复";
        if (Bool(agent, "hooked") == true) return "已接管本机 CLI 会话";
        return Bool(agent, "installed") == true ? "尚未接管" : "尚未安装本机 CLI";
    }

    private async Task SelectionChangedAsync()
    {
        if (building || busy) return;
        if (agentList.SelectedItem is not AgentChoice choice) return;
        if (choice.Id == selected) return;
        selected = choice.Id;
        codexTrust = codexCache.TryGetValue(choice.Id, out var cached) ? cached.Status : "unknown";
        codexChecking = false;
        RebuildDetail();
        if (choice.Id is "codex" or "codex-desktop") await CheckCodexAsync(false);
    }

    private void RebuildDetail()
    {
        detail.Children.Clear();
        var data = view;
        var agent = data?["agents"] is JsonArray agents
            ? agents.OfType<JsonObject>().FirstOrDefault(item => Text(item, "id") == selected)
            : null;
        if (agent is null)
        {
            detail.Children.Add(new TextBlock { Text = "正在读取会话审批设置…", Style = Secondary });
            return;
        }
        building = true;
        try
        {
            var id = Text(agent, "id") ?? "";
            detail.Children.Add(new TextBlock
            {
                Text = Text(agent, "name") ?? id,
                FontSize = 16,
                FontWeight = FontWeights.SemiBold,
            });
            detail.Children.Add(new TextBlock
            {
                Text = StatusLine(agent),
                Style = Secondary,
                Margin = new Thickness(0, 3, 0, 12),
            });

            if (Text(agent, "hookOwner") is not null)
            {
                AddSection("全局审批钩子");
                detail.Children.Add(Card(new TextBlock
                {
                    Text = $"{Text(agent, "hookOwnerLabel") ?? "Beta 管理"}\n请在管理该钩子的版本中调整会话权限。",
                }));
                detail.Children.Add(SecondaryBlock("xagt link 不会覆盖由另一版本管理的审批钩子。", new Thickness(0, 8, 0, 0)));
                return;
            }

            if (id is "codex" or "codex-desktop")
            {
                AddCodexTrust(agent);
            }
            else if (id == "claude-desktop")
            {
                AddSection("手机发起的会话");
                detail.Children.Add(Card(new TextBlock { Text = "手机发起的 Claude 桌面会话沿用本机 CLI 的会话权限设置。" }));
                return;
            }

            if (Bool(agent, "hookable") != true)
            {
                if (id == "codex-desktop")
                {
                    AddSection("Codex 手机审批");
                    detail.Children.Add(Card(new TextBlock { Text = "未检测到可用的 Codex 审批钩子。" }));
                }
                return;
            }

            if (id == "claude")
            {
                AddSection("手机发起的会话");
                if (Text(agent, "hookChannel") == "hook")
                {
                    detail.Children.Add(Card(new TextBlock { Text = "当前沿用本机 CLI 的审批钩子。" }));
                }
                else
                {
                    var protocol = new CheckBox
                    {
                        Content = "通过协议请求审批",
                        IsChecked = Text(agent, "managedChannel") == "protocol",
                    };
                    protocol.Click += async (_, _) => await ChangeChannelAsync(id, protocol.IsChecked == true ? "protocol" : "off");
                    detail.Children.Add(Card(new StackPanel
                    {
                        Children =
                        {
                            protocol,
                            SecondaryBlock("关闭后，手机发起的 Claude 会话不向手机请求审批；本机 CLI 会话不受影响。", new Thickness(0, 6, 0, 0)),
                        },
                    }));
                }
            }

            AddSection("本机 CLI 会话");
            var modes = (data?["modes"] as JsonArray)?.OfType<JsonObject>().ToArray() ?? [];
            var choices = modes.Select(m => new ModeChoice(
                Text(m, "id") ?? "", Text(m, "label") ?? "", Text(m, "detail") ?? "")).ToArray();
            var currentMode = Text(agent, "mode") ?? "unmanaged";
            var combo = new ComboBox
            {
                ItemsSource = choices,
                DisplayMemberPath = "Label",
                SelectedItem = choices.FirstOrDefault(c => c.Id == currentMode) ?? choices.FirstOrDefault(),
                MinWidth = 240,
                HorizontalAlignment = HorizontalAlignment.Left,
            };
            var modeDetail = new TextBlock
            {
                Text = (combo.SelectedItem as ModeChoice)?.Detail ?? "",
                Style = Secondary,
                Margin = new Thickness(0, 8, 0, 0),
            };
            combo.SelectionChanged += async (_, _) =>
            {
                if (building || busy) return;
                if (combo.SelectedItem is not ModeChoice mode) return;
                modeDetail.Text = mode.Detail;
                await ChangeModeAsync(id, mode.Id);
            };
            var modeRow = new StackPanel { Orientation = Orientation.Horizontal };
            modeRow.Children.Add(new TextBlock
            {
                Text = "会话权限",
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 10, 0),
                FontWeight = FontWeights.SemiBold,
                FontSize = 12,
            });
            modeRow.Children.Add(combo);
            detail.Children.Add(Card(new StackPanel { Children = { modeRow, modeDetail } }));

            if (Bool(agent, "installed") != true)
                detail.Children.Add(SecondaryBlock("未检测到本机 CLI；设置会在安装后生效。", new Thickness(0, 8, 0, 0)));
            if (Bool(agent, "hookStale") == true)
                detail.Children.Add(new TextBlock
                {
                    Text = "审批钩子指向的命令已失效，将自动修复。",
                    Foreground = Brush("LinkWarn"),
                    TextWrapping = TextWrapping.Wrap,
                    Margin = new Thickness(0, 8, 0, 0),
                });

            if (Text(agent, "configPath") is { } configPath)
                detail.Children.Add(SecondaryBlock($"配置文件  {configPath}", new Thickness(0, 10, 0, 0)));

            var events = (agent["events"] as JsonArray)?.OfType<JsonObject>().ToArray() ?? [];
            if (events.Length > 0)
            {
                AddSection("审批事件");
                var panel = new StackPanel();
                foreach (var item in events)
                {
                    var state = Text(item, "state");
                    var row = new DockPanel { Margin = new Thickness(0, 2, 0, 2) };
                    var badge = new TextBlock
                    {
                        Text = state switch { "active" => "生效", "stale" => "已失效", _ => "未接入" },
                        FontSize = 11,
                        Foreground = Brush(state == "active" ? "LinkReady" : state == "stale" ? "LinkWarn" : "LinkSecondary"),
                    };
                    DockPanel.SetDock(badge, Dock.Right);
                    row.Children.Add(badge);
                    row.Children.Add(new TextBlock { Text = Text(item, "event") ?? "", FontSize = 12 });
                    panel.Children.Add(row);
                    panel.Children.Add(new TextBlock { Text = Text(item, "detail") ?? "", Style = Secondary, FontSize = 11 });
                }
                detail.Children.Add(Card(panel));
            }
        }
        finally { building = false; }
    }

    private void AddCodexTrust(JsonObject agent)
    {
        AddSection("Codex 手机审批");
        var id = Text(agent, "id") ?? "codex";
        if (id == "codex-desktop" && !CodexCandidate(agent))
        {
            detail.Children.Add(Card(new TextBlock { Text = "未检测到可用的 Codex 审批钩子。" }));
            return;
        }
        var status = codexChecking ? "checking" : codexTrust;
        var (title, subtitle) = status switch
        {
            "trusted" => ("审批钩子已信任", "Codex 会按本机 CLI 会话权限响应手机审批。"),
            "review" => ("请在 Codex 中确认", "只看会话可跳过"),
            "disabled" => ("审批钩子已停用", "请在 Codex 中重新启用该钩子。"),
            "checking" => ("正在检查审批", "正在读取 Codex 的钩子信任状态…"),
            _ => ("审批状态未知", "无法确认 Codex 是否信任 xagt link 钩子。"),
        };
        var panel = new StackPanel();
        panel.Children.Add(new TextBlock { Text = title, FontWeight = FontWeights.SemiBold, FontSize = 13 });
        panel.Children.Add(SecondaryBlock(subtitle, new Thickness(0, 3, 0, 0)));
        if (status is "review" or "disabled" or "unknown")
        {
            panel.Children.Add(SecondaryBlock(id == "codex-desktop"
                ? "在 Codex 应用中查看「用户配置」，核对并信任 xagt link 命令。"
                : "在终端启动 codex，输入 /hooks，核对并信任你认可的 xagt link 命令。", new Thickness(0, 8, 0, 0)));
        }
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 10, 0, 0) };
        var recheck = new Button
        {
            Content = "重新检查",
            Padding = new Thickness(10, 2, 10, 2),
            MinHeight = 26,
            IsEnabled = !codexChecking,
        };
        recheck.Click += async (_, _) => await CheckCodexAsync(true);
        actions.Children.Add(recheck);
        var help = new Button
        {
            Content = "更多帮助",
            Padding = new Thickness(10, 2, 10, 2),
            MinHeight = 26,
            Margin = new Thickness(6, 0, 0, 0),
        };
        actions.Children.Add(help);
        panel.Children.Add(actions);
        var helpText = SecondaryBlock(
            "Codex 会在 ~/.codex/hooks.json 中登记 PreToolUse 与 PermissionRequest 钩子。\n" +
            "信任只在 Codex 内生效：在终端运行 codex 后输入 /hooks，或在 Codex 桌面应用的「用户配置」中确认。\n" +
            "信任后 xagt link 才能把这些会话的工具审批请求发送到手机。", new Thickness(0, 8, 0, 0));
        helpText.Visibility = Visibility.Collapsed;
        help.Click += (_, _) => helpText.Visibility = helpText.Visibility == Visibility.Visible
            ? Visibility.Collapsed : Visibility.Visible;
        panel.Children.Add(helpText);
        detail.Children.Add(Card(panel));
    }

    private async Task CheckCodexAsync(bool force)
    {
        if (busy || codexChecking || selected is not ("codex" or "codex-desktop")) return;
        var id = selected;
        if (view?["agents"] is not JsonArray agents) return;
        var agent = agents.OfType<JsonObject>().FirstOrDefault(item => Text(item, "id") == id);
        if (agent is null || !CodexCandidate(agent)) return;
        if (!force && codexCache.TryGetValue(id, out var cached) && DateTime.UtcNow - cached.At < TimeSpan.FromSeconds(60))
        {
            codexTrust = cached.Status;
            return;
        }
        codexChecking = true;
        codexTrust = "checking";
        if (selected == id) RebuildDetail();
        try
        {
            var reply = await call(new("codexHookStatus", Args: new JsonObject { ["engine"] = id }));
            var status = reply.Ok ? reply.Data?.GetValue<string>() ?? "unknown" : "unknown";
            if (status is not ("trusted" or "review" or "disabled")) status = "unknown";
            codexCache[id] = (status, DateTime.UtcNow);
            if (selected == id) codexTrust = status;
        }
        catch (Exception error) when (Unavailable(error))
        {
            if (selected == id) codexTrust = "unknown";
        }
        finally
        {
            codexChecking = false;
            if (selected == id) RebuildDetail();
        }
    }

    private async Task ToggleMasterAsync()
    {
        if (busy) return;
        var wanted = master.IsChecked == true;
        busy = true;
        master.IsEnabled = false;
        ClearNotice();
        try
        {
            var reply = await call(new("setSessionApprovalEnabled", Args: new JsonObject { ["enabled"] = wanted }));
            if (!reply.Ok)
            {
                master.IsChecked = !wanted;
                ShowNotice(reply.Error ?? "无法保存手机审批通知设置。");
            }
        }
        catch (Exception error) when (Unavailable(error))
        {
            master.IsChecked = !wanted;
            ShowNotice("后台暂不可用。");
        }
        finally { busy = false; }
        await LoadAsync();
    }

    private async Task ChangeModeAsync(string id, string mode)
    {
        busy = true;
        ClearNotice();
        var ok = false;
        try
        {
            var reply = await call(new("setSessionApprovalMode",
                Args: new JsonObject { ["agent"] = id, ["mode"] = mode }));
            if (reply.Ok && reply.Data is JsonObject updated)
            {
                ApplyView(updated);
                ok = true;
            }
            else ShowNotice(reply.Error ?? "无法保存会话权限。");
        }
        catch (Exception error) when (Unavailable(error))
        {
            ShowNotice("后台暂不可用。");
        }
        finally { busy = false; }
        if (ok) RebuildDetail();
        else await LoadAsync();
    }

    private async Task ChangeChannelAsync(string id, string channel)
    {
        busy = true;
        ClearNotice();
        var ok = false;
        try
        {
            var reply = await call(new("setSessionApprovalChannel",
                Args: new JsonObject { ["agent"] = id, ["channel"] = channel }));
            if (reply.Ok && reply.Data is JsonObject updated)
            {
                ApplyView(updated);
                ok = true;
            }
            else ShowNotice(reply.Error ?? "无法保存审批方式。");
        }
        catch (Exception error) when (Unavailable(error))
        {
            ShowNotice("后台暂不可用。");
        }
        finally { busy = false; }
        if (ok) RebuildDetail();
        else await LoadAsync();
    }

    private static string? Text(JsonNode? node, string name) =>
        node?[name] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    private static bool? Bool(JsonNode? node, string name) =>
        node?[name] is JsonValue value && value.TryGetValue<bool>(out var flag) ? flag : null;

    private static int? Int(JsonNode? node, string name) =>
        node?[name] is JsonValue value && value.TryGetValue<int>(out var number) ? number : null;

    private static bool Unavailable(Exception error) =>
        error is IOException or JsonException or TimeoutException or OperationCanceledException;
}
