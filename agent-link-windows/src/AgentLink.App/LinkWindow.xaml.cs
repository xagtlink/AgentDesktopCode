using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;

namespace AgentLink;

public partial class LinkWindow : UserControl
{
    private readonly DispatcherTimer refresh = new() { Interval = TimeSpan.FromSeconds(2) };
    private readonly Dictionary<string, (bool? Ok, DateTime At)> probeCache = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> expanded = new(StringComparer.OrdinalIgnoreCase);
    private bool working;
    private bool agentProbing;
    private bool quotaRefreshing;
    private int statusMisses;
    private Action<bool>? closePreference;


    public LinkWindow()
    {
        InitializeComponent();
        RegisterEngine.AddHandler(System.Windows.Controls.Primitives.TextBoxBase.TextChangedEvent,
            new TextChangedEventHandler((_, e) =>
            {
                if (e.OriginalSource is TextBox editor)
                    RegisterSkip.IsChecked = ManagedAgent.DefaultSkipPermissions(editor.Text);
            }));
        ApplyTheme();
        InitializeMembership();
        IsVisibleChanged += (_, _) =>
        {
            if (IsVisible)
            {
                nextPhoneRead = default;
                refresh.Start();
            }
            else refresh.Stop();
        };
        refresh.Tick += async (_, _) => await RefreshAsync();
        Autostart.Content = Ui.AutostartLabel;
        CloseToTray.Content = Ui.CloseToTrayLabel;
        PairingApproval.Content = Ui.AutoApproveLabel;
        PairingApproval.ToolTip = Ui.AutoApproveTip;
        SessionApprovalEnabled.Content = Ui.SessionApprovalLabel;
        SessionApprovalEnabled.ToolTip = Ui.SessionApprovalTip;
        SessionApprovalEnabled.IsChecked = true;
        SessionApprovalsButton.Content = Ui.SessionApprovalsButton;
        AutoUpdate.Content = Ui.AutoUpdateLabel;
        foreach (var minutes in new[] { 15, 30, 60, 120, 180, 300, 480, 720, 1440 })
            AwakeDuration.Items.Add(new ComboBoxItem { Tag = minutes, Content = minutes < 60 ? $"{minutes} 分钟" : $"{minutes / 60} 小时" });
        PauseMetered.Content = Ui.PauseMeteredLabel;
        UpdateAutostart();
    }

    internal void OpenSettings()
    {
        UpdateAutostart();
        UpdateSettings.Visibility = StartupEntry.ScheduledUpdatesAvailable ? Visibility.Visible : Visibility.Collapsed;
        if (StartupEntry.ScheduledUpdatesAvailable)
        {
            var preferences = new WindowsUpdateSchedule(LinkProtocol.Root).Preferences();
            AutoUpdate.IsChecked = preferences.Enabled;
            PauseMetered.IsChecked = preferences.PauseOnMetered;
            UpdateWindowStart.Text = preferences.WindowStart?.ToString("HH:mm", CultureInfo.InvariantCulture) ?? "";
            UpdateWindowEnd.Text = preferences.WindowEnd?.ToString("HH:mm", CultureInfo.InvariantCulture) ?? "";
            UpdateNotice.Text = "";
            RefreshUpdateStatus();
        }
        Tabs.SelectedItem = Settings;
    }

    internal void OpenAgentTab() => Tabs.SelectedIndex = 1;
    internal void OpenConnectionTab()
    {
        nextPhoneRead = default;
        Tabs.SelectedIndex = 0;
    }
    private string? focusGrant, focusPhoneEngine;
    internal void FocusPhone(string grant, string engine)
    {
        focusGrant = grant;
        focusPhoneEngine = engine;
        deviceListSig = null;
    }
    internal void OpenMemberTab() => Tabs.SelectedItem = Member;
    internal void SetCloseToTray(bool enabled, Action<bool> setter)
    {
        CloseToTray.IsChecked = enabled;
        closePreference = setter;
    }

    private void CloseToTray_Click(object sender, RoutedEventArgs e) => closePreference?.Invoke(CloseToTray.IsChecked == true);

    internal event Action? ConnectRequested;

    internal void BeginWorkerPick()
    {
        Tabs.SelectedIndex = 1;
        ConnectWorker_Click(this, new RoutedEventArgs());
    }

    /// <summary>Shows a one-off result line on the Agent tab (e.g. an engine test outcome).</summary>
    internal void ShowWorkerNotice(string text)
    {
        Tabs.SelectedIndex = 1;
        WorkerNotice.Text = text;
    }


    internal void ApplyTheme() => LinkTheme.Apply(Resources);

    private MemberPhones directory = new(null, []);
    private DateTimeOffset nextPhoneRead;

    private async Task ReadMemberPhonesAsync(LinkStatus state)
    {
        if (!state.MemberSignedIn || state.MemberId == null)
        {
            directory = new(null, []);
            nextPhoneRead = default;
            return;
        }
        if ((directory.Owner == state.MemberId || directory.Error != null) && nextPhoneRead > DateTimeOffset.UtcNow) return;
        directory = await MemberPhones.ReadAsync(state);
        nextPhoneRead = DateTimeOffset.UtcNow.AddSeconds(directory.Error == null ? 30 : 10);
    }

    internal static string? PlatformName(string? raw) => raw?.ToLowerInvariant() switch
    {
        "ios" or "iphone" or "ipad" or "ipados" => "iOS",
        "android" => "Android",
        _ => null,
    };

    internal static string PhoneDescription(JsonObject device, string? hint)
    {
        var label = Text(device, "label") ?? "";
        var platform = PlatformName(Text(device, "platform")) ??
            (label.Contains("Android", StringComparison.OrdinalIgnoreCase) ? "Android" :
            label.Contains("iPhone", StringComparison.OrdinalIgnoreCase) ||
            label.Contains("iPad", StringComparison.OrdinalIgnoreCase) ? "iOS" : PlatformName(label));
        return platform ?? hint ?? "系统未知";
    }

    internal async Task RefreshAsync()
    {
        if (working) return;
        if (Tabs.SelectedItem == Settings && StartupEntry.ScheduledUpdatesAvailable) RefreshUpdateStatus();
        working = true;
        try
        {
            var readingAwake = awakeVersion;
            var reply = await LinkProtocol.CallAsync(new("status"));
            var state = reply.Ok ? reply.Data?.Deserialize<LinkStatus>(LinkProtocol.Json) : null;
            if (state is null)
            {
                ShowStatusMiss();
                return;
            }
            statusMisses = 0;
            Summary.Text = state.Message == "后台已就绪" ? "手机连接已开启" : state.Message;
            if (directory.Owner != null && (!state.MemberSignedIn || directory.Owner != state.MemberId))
            {
                directory = new(null, []);
                nextPhoneRead = default;
                DeviceList.Children.Clear();
                deviceListSig = null;
            }
            ShowComputers(state);
            MachineAddress.Text = state.Ready ? AddressText(state.Origin) : "未连接";
            StatusDot.SetResourceReference(ShapeFill, state.Ready && state.Enabled ? "LinkReady" : "LinkSecondary");
            Address.Text = state.Ready ? "局域网连接" : "";
            Address.ToolTip = state.Origin;
            PhoneEnabled.IsEnabled = state.Ready;
            PhoneEnabled.IsChecked = state.Enabled;
            PairingApproval.IsEnabled = state.Ready;
            PairingApproval.IsChecked = !state.PairingApprovalRequired;
            Invite.IsEnabled = state.Ready && state.Enabled;
            DirectoryAccessRequests.Set(state.DirectoryRequests ?? []);
            UpdateMembership(state);
            if (readingAwake == awakeVersion && !savingAwake && !AwakeDuration.IsDropDownOpen) ShowAwake(state.Awake);
            AgentList.IsEnabled = state.Ready;
            DeviceList.IsEnabled = RevokeAllDevices.IsEnabled = state.Ready;
            if (Tabs.SelectedItem == Settings) await RefreshSessionApprovalAsync();
            if (!state.Ready) return;

            if (Tabs.SelectedIndex == 1) await BuildAgentListAsync();
            else if (Tabs.SelectedIndex == 0)
            {
                if (await ReadListAsync("devices") is { } devices)
                {
                    await ReadMemberPhonesAsync(state);
                    ShowComputers(state);
                    Invite.Visibility = state.MemberSignedIn ? Visibility.Collapsed : Visibility.Visible;
                    ShowDevices(devices, state.LocalSchedules);
                }
            }
        }
        catch (Exception error) when (IsUnavailable(error))
        {
            ShowStatusMiss();
        }
        finally { working = false; }
    }

    private void ShowStatusMiss()
    {
        // One missed poll can be caused by another caller using the same pipe.
        if (statusMisses < 3) statusMisses++;
        if (statusMisses < 3) return;
        Summary.Text = "正在重连后台";
        LocalPresence.Text = "本机 · 状态未知";
        LocalPresence.SetResourceReference(ForegroundProperty, "LinkSecondary");
        StatusDot.SetResourceReference(ShapeFill, "LinkSecondary");
        PhoneEnabled.IsEnabled = false;
        PairingApproval.IsEnabled = false;
        Invite.IsEnabled = false;
        RenderMembership();
        AgentList.IsEnabled = false;
        DeviceList.IsEnabled = RevokeAllDevices.IsEnabled = false;
        SessionApprovalEnabled.IsEnabled = false;
        SessionApprovalsButton.IsEnabled = false;
    }

    internal static async Task<JsonArray?> ReadListAsync(string operation, CancellationToken token = default)
    {
        try
        {
            var reply = await LinkProtocol.CallAsync(new(operation), token);
            return reply.Ok ? reply.Data as JsonArray : null;
        }
        catch (Exception error) when (IsUnavailable(error)) { return null; }
    }

    private static string AddressText(string? origin) =>
        Uri.TryCreate(origin, UriKind.Absolute, out var uri) ? $"{uri.Host}:{uri.Port}" : "局域网连接";

    private MemberComputer[]? renderedComputers;

    private void ShowComputers(LinkStatus state)
    {
        var local = directory.Computers.FirstOrDefault(pc => pc.Local);
        Computer.Text = local?.Name is { Length: > 0 } alias ? alias : state.Computer;
        Computer.ToolTip = state.Computer;
        LocalPresence.Text = state.Ready ? "本机 · 在线" : "本机 · 暂不可用";
        LocalPresence.SetResourceReference(ForegroundProperty, state.Ready ? "LinkReady" : "LinkSecondary");
        if (renderedComputers == directory.Computers) return;
        renderedComputers = directory.Computers;
        OtherComputers.Children.Clear();
        ComputerHeading.Text = $"我的电脑 · {1 + renderedComputers.Count(pc => !pc.Local)}";
        foreach (var pc in renderedComputers.Where(pc => !pc.Local))
        {
            var row = new DockPanel { Margin = new Thickness(12, 9, 12, 2) };
            var presence = new TextBlock { Text = pc.Presence, FontSize = 12,
                Foreground = (Brush)Resources[pc.Presence == "在线" ? "LinkReady" : "LinkSecondary"] };
            DockPanel.SetDock(presence, Dock.Right);
            row.Children.Add(presence);
            row.Children.Add(new System.Windows.Shapes.Path
            {
                Data = Geometry.Parse("M1,2 H17 V12 H1 Z M9,12 V16 M5,16 H13"),
                Stroke = (Brush)Resources["LinkSecondary"], StrokeThickness = 1.3,
                Margin = new Thickness(0, 0, 12, 0), VerticalAlignment = VerticalAlignment.Center,
            });
            var name = pc.Name.Length == 0 ? "电脑" : pc.Name;
            row.Children.Add(new TextBlock
            {
                Text = string.IsNullOrWhiteSpace(pc.Platform) ? name : $"{name} · {pc.Platform}",
                TextTrimming = TextTrimming.CharacterEllipsis, Margin = new Thickness(0, 0, 10, 0), ToolTip = name,
            });
            OtherComputers.Children.Add(row);
        }
    }

    private string? deviceListSig;
    private string? agentListSig;

    private static bool IsSystemGrant(JsonObject device) =>
        Text(device, "label") == "Sage Link 任务派发";

    /// grantActive absent means active — the field only marks an
    /// ACTIVE row whose grant has lapsed.
    private static bool GrantActive(JsonObject device) =>
        device["grantActive"] is not JsonValue value ||
        !value.TryGetValue<bool>(out var active) || active;

    private static IEnumerable<JsonObject> PairedDevices(JsonArray devices) =>
        devices.OfType<JsonObject>().Where(device => Text(device, "state") != "REVOKED");

    private StackPanel PhoneName(PhoneCaption caption)
    {
        var panel = new StackPanel { VerticalAlignment = VerticalAlignment.Center, ToolTip = caption.Title };
        panel.Children.Add(new TextBlock
        {
            Text = caption.Title, Foreground = (Brush)Resources["LinkText"],
            FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis,
        });
        if (caption.Detail.Length > 0)
        {
            panel.ToolTip += "\n" + caption.Detail;
            panel.Children.Add(new TextBlock
            {
                Text = caption.Detail, Style = (Style)Resources["SecondaryText"],
                TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 2, 0, 0),
            });
        }
        return panel;
    }

    private void ShowDevices(JsonArray devices, bool localSchedules)
    {
        var list = PairedDevices(devices).ToArray();
        var occupiedCount = list.Count(LinkProtocol.OccupiesPairingSlot);
        var slotsFull = occupiedCount >= LinkProtocol.DeviceSlotCap;
        RevokeAllDevices.Visibility = list.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        var now = DateTimeOffset.UtcNow;
        bool Connected(JsonObject d) => PhoneActivity.Connected(d, PhoneEnabled.IsChecked == true, now);
        var sig = JsonSerializer.Serialize(new
        {
            localSchedules, directory.Owner, directory.Items, directory.Error,
            devices = list.Select(d =>
                new { Id = Text(d, "deviceGrantId"), Label = Text(d, "label"), Platform = PhoneDescription(d, null), Key = Text(d, "memberPhoneKey"), State = Text(d, "state"),
                    Active = d["grantActive"], Occupied = LinkProtocol.OccupiesPairingSlot(d),
                    Online = Connected(d), Seen = PhoneActivity.LastSeen(d)?.ToUnixTimeSeconds() / 60,
                    Paired = d["pairedAt"], Scopes = d["launchEngineIds"] ?? d["launchScopes"], Disabled = d["controlDisabledEngines"],
                    BotSelection = d["botWorkspaceSelection"],
                    Requested = DirectoryAccessRequests.Contains(Text(d, "deviceGrantId") ?? "") }),
        }, LinkProtocol.Json);
        if (sig == deviceListSig) return;
        deviceListSig = sig;
        DeviceList.Children.Clear();
        DeviceList.Children.Add(new Border
        {
            Height = 1, Margin = new Thickness(0, 12, 0, 0),
            Background = (Brush)Resources["LinkLine"],
        });
        var hasDirectory = directory.Owner != null && directory.Error == null;
        var header = new DockPanel { Margin = new Thickness(2, 12, 0, 0) };
        var counter = new TextBlock
        {
            Text = $"本机配对名额 · {occupiedCount}/{LinkProtocol.DeviceSlotCap}", FontSize = 12,
            VerticalAlignment = VerticalAlignment.Center,
            Foreground = (Brush)Resources[slotsFull ? "LinkWarn" : "LinkSecondary"],
            ToolTip = "配对名额占用",
        };
        DockPanel.SetDock(counter, Dock.Right);
        header.Children.Add(counter);
        header.Children.Add(new TextBlock
        {
            Text = hasDirectory ? $"账号中的手机 · {directory.Items.Length}" : "本机配对的设备",
            FontWeight = FontWeights.SemiBold,
        });
        DeviceList.Children.Add(header);
        if (slotsFull)
        {
            DeviceList.Children.Add(new TextBlock
            {
                Text = "配对名额已满——解除一条授权释放名额，或一键解除全部后重新配对。",
                FontSize = 11, Foreground = (Brush)Resources["LinkWarn"],
                Margin = new Thickness(2, 4, 0, 0), TextWrapping = TextWrapping.Wrap,
            });
        }
        if (list.Length == 0 && directory.Items.Length == 0)
        {
            DeviceList.Children.Add(new TextBlock
            {
                Text = directory.Error ?? (directory.Owner == null ? "尚未配对手机" : "会员账号下暂无手机"), Style = (Style)Resources["SecondaryText"],
                Margin = new Thickness(0, 8, 0, 0),
            });
            return;
        }
        var suffixes = PhoneActivity.PairingSuffixes(list
            .Where(d => Text(d, "state") == "ACTIVE" && GrantActive(d) && !IsSystemGrant(d))
            .Select(d => (Text(d, "memberPhoneKey"), Text(d, "deviceGrantId"))));
        foreach (var device in list)
        {
            var system = IsSystemGrant(device);
            var active = Text(device, "state") == "ACTIVE" && GrantActive(device);
            var occupied = LinkProtocol.OccupiesPairingSlot(device);
            var grant = Text(device, "deviceGrantId");
            var label = Text(device, "label") ?? grant?[..Math.Min(8, grant.Length)] ?? "手机";
            var engineIds = device["launchEngineIds"]?.Deserialize<string[]>(LinkProtocol.Json) ??
                device["launchScopes"]?.Deserialize<LaunchScope[]>(LinkProtocol.Json)?.Select(s => s.EngineId).ToArray() ?? [];
            var disabled = device["controlDisabledEngines"]?.Deserialize<string[]>(LinkProtocol.Json) ?? [];
            var requested = DirectoryAccessRequests.Contains(grant ?? "");
            var canManage = active && !system && (bool?)device["botWorkspaceSelection"] != true;
            var grid = new Grid();
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var icon = new Viewbox
            {
                Width = 16, Height = 16, Margin = new Thickness(0, 0, 10, 0),
                VerticalAlignment = VerticalAlignment.Center,
                Child = new System.Windows.Shapes.Path
                {
                    Data = Geometry.Parse("M8,3 L16,3 L16,21 L8,21 Z M10.5,18.5 L13.5,18.5"),
                    Stroke = (Brush)Resources["LinkSecondary"], StrokeThickness = 1.5,
                    StrokeLineJoin = PenLineJoin.Round,
                    StrokeStartLineCap = PenLineCap.Round,
                    StrokeEndLineCap = PenLineCap.Round,
                },
            };
            var match = active && !system
                ? directory.Items.FirstOrDefault(p => p.Key == Text(device, "memberPhoneKey")) : null;
            var caption = system ? new PhoneCaption(label, "") :
                PhoneCaption.For(match, label, PhoneDescription(device, null), showShortId: true);
            var suffix = grant == null ? null : suffixes.GetValueOrDefault(grant);
            if (suffix != null)
            {
                var key = Text(device, "memberPhoneKey");
                var code = match == null && key is { Length: >= 6 } ? " · #" + key[..6] : "";
                caption = caption with { Detail = caption.Detail + code + suffix };
            }
            var name = PhoneName(caption);
            var accessibleName = caption.Detail.Length == 0 ? caption.Title : $"{caption.Title} · {caption.Detail}";
            if (DateTimeOffset.TryParse(Text(device, "pairedAt"), out var paired))
                name.ToolTip += $"\n配对于 {paired.ToLocalTime():yyyy-MM-dd HH:mm}";
            var nameCell = new DockPanel { Margin = new Thickness(0, 0, 8, 0) };
            if (system)
            {
                nameCell.Children.Add(new Border
                {
                    Padding = new Thickness(4, 0, 4, 0), Margin = new Thickness(6, 0, 0, 0),
                    CornerRadius = new CornerRadius(3), BorderThickness = new Thickness(1),
                    BorderBrush = (Brush)Resources["LinkSecondary"],
                    Child = new TextBlock
                    {
                        Text = "系统", FontSize = 9,
                        Foreground = (Brush)Resources["LinkSecondary"],
                    },
                });
            }
            if (requested)
            {
                nameCell.Children.Add(new TextBlock
                {
                    Text = Ui.DirectoryAccessRequest, FontSize = 10,
                    Foreground = (Brush)Resources["LinkWarn"],
                    VerticalAlignment = VerticalAlignment.Center,
                    Margin = new Thickness(6, 0, 0, 0),
                });
            }
            foreach (UIElement badge in nameCell.Children) DockPanel.SetDock(badge, Dock.Right);
            nameCell.Children.Add(name);
            var connected = !system && active && Connected(device);
            var state = new TextBlock
            {
                Text = active ? (system ? "占用名额" : connected ? "已连接" : "离线")
                    : occupied ? "已过期 · 占用名额" : "已过期", FontSize = 12,
                VerticalAlignment = VerticalAlignment.Center,
                Foreground = (Brush)Resources[connected ? "LinkReady" : "LinkSecondary"],
            };
            Grid.SetColumn(icon, 0); Grid.SetColumn(nameCell, 1); Grid.SetColumn(state, 2);
            grid.Children.Add(icon); grid.Children.Add(nameCell); grid.Children.Add(state);
            if (grant is { Length: > 0 })
            {
                if (canManage)
                {
                    var workspace = new Button
                    {
                        Content = Ui.PhoneDirectories, FontSize = 11, MinHeight = 24,
                        Padding = new Thickness(8, 1, 8, 1), Margin = new Thickness(8, 0, 0, 0),
                        VerticalAlignment = VerticalAlignment.Center,
                    };
                    AutomationProperties.SetName(workspace, $"{Ui.PhoneDirectories} {accessibleName}");
                    workspace.Click += (_, _) =>
                    {
                        if (Window.GetWindow(this) is MainWindow main)
                            main.OpenPhoneDirectories(grant);
                    };
                    Grid.SetColumn(workspace, 3);
                    grid.Children.Add(workspace);
                }
                if (active && localSchedules)
                {
                    var schedule = new Button
                    {
                        Content = "定时授权", FontSize = 11, MinHeight = 24,
                        Padding = new Thickness(8, 1, 8, 1), Margin = new Thickness(8, 0, 0, 0),
                        VerticalAlignment = VerticalAlignment.Center,
                    };
                    AutomationProperties.SetName(schedule, $"定时授权 {accessibleName}");
                    schedule.Click += (_, _) => OpenScheduleGrant(grant, label);
                    Grid.SetColumn(schedule, 4);
                    grid.Children.Add(schedule);
                }
                var unpair = new Button
                {
                    Content = "解除", FontSize = 11, MinHeight = 24,
                    Padding = new Thickness(8, 1, 8, 1), Margin = new Thickness(8, 0, 0, 0),
                    Background = Brushes.Transparent,
                    VerticalAlignment = VerticalAlignment.Center,
                };
                AutomationProperties.SetName(unpair, $"解除配对 {accessibleName}");
                var confirming = false;
                var reset = new System.Windows.Threading.DispatcherTimer
                {
                    Interval = TimeSpan.FromSeconds(3),
                };
                reset.Tick += (_, _) =>
                {
                    confirming = false;
                    unpair.Content = "解除";
                    unpair.ClearValue(ForegroundProperty);
                    reset.Stop();
                };
                unpair.Click += async (_, _) =>
                {
                    if (!confirming)
                    {
                        confirming = true;
                        unpair.Content = "确认解除？";
                        unpair.Foreground = new SolidColorBrush(Color.FromRgb(0xDC, 0x26, 0x26));
                        reset.Start();
                        return;
                    }
                    reset.Stop();
                    await ActAsync(new("revokeDevice", grant));
                };
                Grid.SetColumn(unpair, 5);
                grid.Children.Add(unpair);
            }
            var details = new StackPanel { Margin = new Thickness(21, 4, 0, 0) };
            var times = new List<string>();
            if (PhoneActivity.LastSeen(device) is { } last)
                times.Add($"上次连接 {last.ToLocalTime():MM-dd HH:mm}");
            var pairedTime = DateTimeOffset.TryParse(Text(device, "pairedAt"), out var pairedAt)
                ? $"配对时间 {pairedAt.ToLocalTime():yyyy-MM-dd HH:mm}" : null;
            if (pairedTime != null && suffix == null) times.Add(pairedTime);
            if (times.Count != 0)
                details.Children.Add(new TextBlock { Text = string.Join("　", times), Style = (Style)Resources["SecondaryText"] });
            var engines = engineIds.Distinct(StringComparer.Ordinal)
                .OrderByDescending(id => grant == focusGrant && id == focusPhoneEngine)
                .ThenBy(id => id, StringComparer.Ordinal).ToArray();
            details.Children.Add(new TextBlock
            {
                Text = engines.Length == 0 ? "暂无可用 Agent" : string.Join("、",
                    engines.Select(id => NativeSessions.Name(id) + (disabled.Contains(id) ? "（控制已关闭）" : ""))),
                Style = (Style)Resources["SecondaryText"], TextWrapping = TextWrapping.Wrap,
            });
            var row = new StackPanel();
            row.Children.Add(grid);
            if (suffix != null)
                row.Children.Add(new TextBlock { Text = pairedTime == null ? "同一手机有多条配对" : $"{pairedTime} · 同一手机有多条配对",
                    Style = (Style)Resources["SecondaryText"], Margin = new Thickness(26, 3, 0, 0) });
            var focus = focusGrant is not null && focusGrant == grant;
            var expandKey = "phone:" + grant;
            if (focus) expanded.Add(expandKey);
            var expander = new Expander { Header = $"连接详情 · 可用 Agent {engines.Count(id => !disabled.Contains(id))} 个",
                Content = details, IsExpanded = expanded.Contains(expandKey),
                Foreground = (Brush)Resources["LinkText"], Margin = new Thickness(0, 4, 0, 0) };
            expander.Expanded += (_, _) => expanded.Add(expandKey);
            expander.Collapsed += (_, _) => expanded.Remove(expandKey);
            row.Children.Add(expander);
            DeviceList.Children.Add(new Border
            {
                Padding = new Thickness(11, 8, 11, 8), Margin = new Thickness(0, 6, 0, 0),
                Background = (Brush)Resources["LinkSubtle"], CornerRadius = new CornerRadius(8),
                Child = row,
            });
            if (focus)
            {
                focusGrant = null;
                row.Dispatcher.InvokeAsync(() => row.BringIntoView(), DispatcherPriority.Loaded);
            }
        }
        var others = directory.Items.Where(phone => !list.Any(d => Text(d, "state") == "ACTIVE" &&
            GrantActive(d) && Text(d, "memberPhoneKey") == phone.Key)).ToArray();
        if (others.Length == 0 && directory.Error == null) return;
        DeviceList.Children.Add(new TextBlock
        {
            Text = directory.Error ?? $"未与本机配对 · {others.Length} 台",
            FontWeight = FontWeights.SemiBold, Margin = new Thickness(2, 14, 0, 5)
        });
        if (others.Length == 0) return;
        DeviceList.Children.Add(new TextBlock
        {
            Text = "在手机上使用同一会员账号连接本机，电脑会自动确认。",
            Style = (Style)Resources["SecondaryText"], TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(2, 0, 0, 6)
        });
        foreach (var phone in others)
        {
            var row = new DockPanel { Margin = new Thickness(10, 9, 10, 9) };
            var presence = new TextBlock { Text = phone.Presence, VerticalAlignment = VerticalAlignment.Center,
                Style = (Style)Resources["SecondaryText"] };
            DockPanel.SetDock(presence, Dock.Right);
            row.Children.Add(presence);
            row.Children.Add(PhoneName(PhoneCaption.For(phone, showShortId: true)));
            DeviceList.Children.Add(new Border { Child = row, BorderThickness = new Thickness(0, 0, 0, 1),
                BorderBrush = (Brush)Resources["LinkLine"] });
        }
    }

    private async void RevokeAllDevices_Click(object sender, RoutedEventArgs e)
    {
        if (working || MessageBox.Show(Window.GetWindow(this),
            "这台电脑上的所有手机配对和系统派发授权都会解除。手机需要重新配对后才能连接这台电脑。",
            "解除全部配对？", MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No)
            != MessageBoxResult.Yes) return;

        working = true;
        DeviceList.IsEnabled = RevokeAllDevices.IsEnabled = false;
        DeviceNotice.Text = "正在解除配对…";
        try
        {
            if (await ReadListAsync("devices") is not { } devices)
            {
                DeviceNotice.Text = "无法读取本机配对，请稍后重试。";
                return;
            }
            var failed = 0;
            foreach (var device in PairedDevices(devices))
            {
                if (Text(device, "deviceGrantId") is not { Length: > 0 } grant)
                {
                    failed++;
                    continue;
                }
                try
                {
                    if (!(await LinkProtocol.CallAsync(new("revokeDevice", grant))).Ok) failed++;
                }
                catch (Exception error) when (IsUnavailable(error)) { failed++; }
            }
            var remaining = await ReadListAsync("devices");
            DeviceNotice.Text = failed > 0 ? $"有 {failed} 项解除失败，请重试。"
                : remaining is null ? "无法确认解除结果，请刷新配对列表。"
                : PairedDevices(remaining).Any() ? "仍有配对记录，请重试。"
                : "已解除全部配对。手机可以重新配对。";
        }
        finally
        {
            working = false;
            DeviceList.IsEnabled = RevokeAllDevices.IsEnabled = true;
            await RefreshAsync();
        }
    }

    private void OpenScheduleGrant(string deviceId, string label)
    {
        new LocalScheduleGrantWindow(deviceId, label) { Owner = Window.GetWindow(this) }.ShowDialog();
    }

    private async Task BuildAgentListAsync()
    {
        var discovery = EngineCatalog.RefreshAsync();
        List<ManagedAgent>? managed;
        try
        {
            var reply = await LinkProtocol.CallAsync(new("managedAgents"));
            managed = reply.Ok && reply.Data is JsonArray rows
                ? rows.Deserialize<List<ManagedAgent>>(LinkProtocol.Json) : null;
        }
        catch (Exception error) when (IsUnavailable(error)) { return; }
        await discovery;
        if (managed is null) return;
        EngineCatalog.ObserveManaged(managed);
        PopulateRegisterEngines();

        var cards = WorkerCards.Enumerate();
        var current = WorkerCards.CurrentPaths();
        foreach (var path in current.Where(p => cards.All(c =>
            !string.Equals(c.Path, p, StringComparison.OrdinalIgnoreCase))))
            if (WorkerCards.TryRead(path) is { } attached) cards.Add(attached);

        RenderAgentList(managed, cards, current);
        if (!agentProbing && IsVisible && Tabs.SelectedIndex == 1 && !quotaRefreshing)
            _ = RefreshAgentQuotasAsync();
        if (agentProbing || !IsVisible || Tabs.SelectedIndex != 1) return;
        var stale = DateTime.UtcNow.AddSeconds(-30);
        var due = cards.FirstOrDefault(card =>
            !probeCache.TryGetValue(card.Path, out var cached) || cached.At <= stale);
        if (due is not null) _ = ProbeAgentAsync(due.Path);
    }

    private static string QuotaSnapshot() => string.Join("|", AgentQuotaStore.Quotas.OrderBy(pair => pair.Key)
        .Select(pair => $"{pair.Key}:{pair.Value.Remaining:0.###}:{pair.Value.Primary.Label}:{pair.Value.Primary.ResetsAt?.UtcTicks}"));

    private async Task RefreshAgentQuotasAsync()
    {
        quotaRefreshing = true;
        try
        {
            var before = QuotaSnapshot();
            await AgentQuotaStore.RefreshAsync();
            if (QuotaSnapshot() != before)
            {
                agentListSig = null;
                if (IsVisible && Tabs.SelectedIndex == 1) await BuildAgentListAsync();
            }
        }
        finally { quotaRefreshing = false; }
    }

    private void RenderAgentList(List<ManagedAgent> managed, List<TrayWorkerCard> cards, IReadOnlyList<string> current)
    {
        var sig = JsonSerializer.Serialize(new
        {
            Managed = managed,
            Quotas = QuotaSnapshot(),
            External = cards.Select(card => new
            {
                Card = card,
                Attached = current.Contains(card.Path, StringComparer.OrdinalIgnoreCase),
                Reachable = probeCache.TryGetValue(card.Path, out var result) ? result.Ok : null,
            }),
        }, LinkProtocol.Json);
        if (sig == agentListSig) return;
        agentListSig = sig;

        AgentList.Children.Clear();
        foreach (var agent in managed)
            AgentList.Children.Add(ManagedRow(agent));
        if (managed.Count == 0 && cards.Count == 0)
        {
            AgentList.Children.Add(new Border
            {
                Padding = new Thickness(11), Background = (Brush)Resources["LinkSubtle"],
                CornerRadius = new CornerRadius(8),
                Child = new TextBlock
                {
                    Text = "尚未接入 Agent。点「注册工作区」选择引擎和目录即可接入；运行中的外部 Worker 也会自动出现在这里。",
                    Style = (Style)Resources["SecondaryText"],
                },
            });
        }
        foreach (var card in cards)
            AgentList.Children.Add(AgentRow(card, current));
    }

    private static string ManagedTitle(ManagedAgent agent)
    {
        var name = Path.GetFileName(agent.Project.TrimEnd(Path.DirectorySeparatorChar));
        return EngineCatalog.Name(agent.Engine) + " · " + (name is { Length: > 0 } ? name : "workspace");
    }

    private FrameworkElement ManagedRow(ManagedAgent agent)
    {
        var tint = TintBrush(agent.Engine);
        var expandKey = "m:" + agent.Key;
        var stack = new StackPanel();
        var head = new Grid();
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var badge = EngineBadge.Tile(agent.Engine, tint);
        badge.Margin = new Thickness(0, 0, 10, 0);
        badge.VerticalAlignment = VerticalAlignment.Center;
        Grid.SetColumn(badge, 0);

        var texts = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        texts.Children.Add(new TextBlock { Text = ManagedTitle(agent), FontWeight = FontWeights.SemiBold });
        var sub = agent.Engine + (agent.SkipPermissions ? " · 免审批" : " · 需审批")
            + (agent.Running ? " · 运行中" : agent.Enabled ? " · 启动中" : " · 已停用");
        if (agent.Detail is { Length: > 0 }) sub += " · " + agent.Detail;
        texts.Children.Add(new TextBlock
        {
            Text = sub, FontSize = 11,
            Foreground = (Brush)Resources["LinkSecondary"],
            TextTrimming = TextTrimming.CharacterEllipsis,
        });
        Grid.SetColumn(texts, 1);

        var quota = AgentQuotaStore.Quota(agent.Engine);
        if (quota is not null)
        {
            var indicator = AgentQuotaStore.Indicator(quota, NativeSessions.Name(agent.Engine));
            Grid.SetColumn(indicator, 2);
            head.Children.Add(indicator);
        }

        var chevron = new TextBlock
        {
            Text = expanded.Contains(expandKey) ? "▾" : "▸", FontSize = 11,
            Foreground = (Brush)Resources["LinkSecondary"],
            VerticalAlignment = VerticalAlignment.Center,
        };
        Grid.SetColumn(chevron, 3);

        var toggle = new CheckBox
        {
            Style = (Style)Resources["Switch"], IsChecked = agent.Enabled,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(10, 0, 0, 0),
        };
        AutomationProperties.SetName(toggle, agent.Enabled ? $"停用 {ManagedTitle(agent)}" : $"启用 {ManagedTitle(agent)}");
        Grid.SetColumn(toggle, 4);
        toggle.Click += async (_, _) =>
        {
            toggle.IsEnabled = false;
            try
            {
                await ActAsync(new("agentSet", agent.Key,
                    new JsonObject { ["enabled"] = !agent.Enabled }));
            }
            finally { toggle.IsEnabled = true; }
        };

        head.Children.Add(badge);
        head.Children.Add(texts);
        head.Children.Add(chevron);
        head.Children.Add(toggle);

        var detail = ManagedDetail(agent);
        detail.Visibility = expanded.Contains(expandKey) ? Visibility.Visible : Visibility.Collapsed;
        head.MouseLeftButtonUp += (_, e) =>
        {
            if (Inside(e.OriginalSource as DependencyObject, toggle)) return;
            if (!expanded.Remove(expandKey)) expanded.Add(expandKey);
            detail.Visibility = expanded.Contains(expandKey) ? Visibility.Visible : Visibility.Collapsed;
            chevron.Text = expanded.Contains(expandKey) ? "▾" : "▸";
        };
        stack.Children.Add(head);
        stack.Children.Add(detail);
        return new Border
        {
            Padding = new Thickness(11), Margin = new Thickness(0, 0, 0, 8),
            Background = (Brush)Resources["LinkSubtle"], CornerRadius = new CornerRadius(8),
            Child = stack,
        };
    }

    private FrameworkElement ManagedDetail(ManagedAgent agent)
    {
        var panel = new StackPanel { Margin = new Thickness(0, 10, 0, 0) };
        panel.Children.Add(new Border
        {
            Height = 1, Margin = new Thickness(0, 0, 0, 10),
            Background = (Brush)Resources["LinkLine"],
        });

        var actions = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
        var test = new Button
        {
            Content = "测试引擎", Padding = new Thickness(12, 4, 12, 4),
            MinHeight = 30, HorizontalAlignment = HorizontalAlignment.Left,
            IsEnabled = agent.Running,
        };
        DockPanel.SetDock(test, Dock.Left);
        test.Click += async (_, _) =>
        {
            test.IsEnabled = false;
            try
            {
                var reply = await LinkProtocol.CallAsync(new("agentTest", agent.Key));
                WorkerNotice.Text = reply.Ok ? "✓ " + ManagedTitle(agent) + " · 引擎可用"
                    : "✗ " + ManagedTitle(agent) + " · " + (reply.Error ?? "测试失败");
            }
            catch (Exception error) when (IsUnavailable(error)) { WorkerNotice.Text = "后台暂不可用。"; }
            finally { test.IsEnabled = true; }
        };
        var remove = new Button
        {
            Content = "删除注册", Padding = new Thickness(12, 4, 12, 4),
            MinHeight = 30, HorizontalAlignment = HorizontalAlignment.Right,
        };
        DockPanel.SetDock(remove, Dock.Right);
        remove.Click += async (_, _) =>
        {
            if (MessageBox.Show("删除后此工作区注册将从列表中移除（目录文件不受影响）。", Ui.Name,
                MessageBoxButton.OKCancel, MessageBoxImage.Question) != MessageBoxResult.OK) return;
            await ActAsync(new("agentRemove", agent.Key));
        };
        actions.Children.Add(test);
        actions.Children.Add(remove);
        panel.Children.Add(actions);

        // Store engines are read-only (store listing + adopt + questions) —
        // no spawned CLI exists for skip-permissions or a route to act on.
        if (agent.Executable is not null)
        {
        var skip = new CheckBox
        {
            Content = "免审批执行（跳过工具确认；关闭后按各家 CLI 默认规则，可能被拒）",
            IsChecked = agent.SkipPermissions, Margin = new Thickness(0, 0, 0, 8),
        };
        skip.Click += async (_, _) =>
        {
            skip.IsEnabled = false;
            try
            {
                await ActAsync(new("agentSet", agent.Key,
                    new JsonObject { ["skipPermissions"] = skip.IsChecked == true }));
            }
            finally { skip.IsEnabled = true; }
        };
        panel.Children.Add(skip);
        }

        var row = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
        var pick = new Button
        {
            Content = "切换…", Padding = new Thickness(10, 2, 10, 2), MinHeight = 26,
            HorizontalAlignment = HorizontalAlignment.Right,
        };
        pick.Click += async (_, _) =>
        {
            var chooser = new Microsoft.Win32.OpenFolderDialog { Title = "选择工作区目录" };
            if (chooser.ShowDialog(Window.GetWindow(this)) != true) return;
            await ActAsync(new("agentSet", agent.Key,
                new JsonObject { ["project"] = chooser.FolderName }));
        };
        var open = new Button
        {
            Content = "打开", Padding = new Thickness(10, 2, 10, 2), MinHeight = 26,
            HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(6, 0, 0, 0),
        };
        open.Click += (_, _) => OpenDirectory(agent.Project);
        var pathText = new TextBlock
        {
            Text = agent.Project, FontSize = 11, VerticalAlignment = VerticalAlignment.Center,
            Foreground = (Brush)Resources["LinkSecondary"],
            TextTrimming = TextTrimming.CharacterEllipsis,
        };
        DockPanel.SetDock(open, Dock.Right);
        DockPanel.SetDock(pick, Dock.Right);
        row.Children.Add(open);
        row.Children.Add(pick);
        row.Children.Add(new TextBlock
        {
            Text = "工作区  ", FontWeight = FontWeights.SemiBold, FontSize = 11,
            VerticalAlignment = VerticalAlignment.Center,
        });
        row.Children.Add(pathText);
        panel.Children.Add(row);

        if (agent.Engine is "codex" or "claude")
        {
            var historyPanel = new StackPanel { Margin = new Thickness(0, 0, 0, 8) };
            var histRow = new DockPanel { Margin = new Thickness(0, 0, 0, 6) };
            var histButton = new Button
            {
                Content = "查看…", Padding = new Thickness(10, 2, 10, 2), MinHeight = 26,
                HorizontalAlignment = HorizontalAlignment.Right,
            };
            var sessButton = new Button
            {
                Content = "会话…", Padding = new Thickness(10, 2, 10, 2), MinHeight = 26,
                HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 0, 6, 0),
            };
            DockPanel.SetDock(histButton, Dock.Right);
            DockPanel.SetDock(sessButton, Dock.Right);
            histRow.Children.Add(histButton);
            histRow.Children.Add(sessButton);
            sessButton.Click += (_, _) => new SessionsWindow(Window.GetWindow(this), agent).Show();
            histRow.Children.Add(new TextBlock
            {
                Text = "历史会话  ", FontWeight = FontWeights.SemiBold, FontSize = 11,
                VerticalAlignment = VerticalAlignment.Center,
            });
            histButton.Click += async (_, _) =>
            {
                histButton.IsEnabled = false;
                try { await LoadHistoryAsync(agent, historyPanel); }
                finally { histButton.IsEnabled = true; }
            };
            panel.Children.Add(histRow);
            panel.Children.Add(historyPanel);
        }

        // Provider choice: official login vs cc-switch route — the same
        // decision the desktop model picker encodes, as a plain either/or.
        // Read-only store engines get no picker: nothing here could route.
        if (agent.Executable is not null)
        {
            var provRow = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 0, 0, 8) };
            provRow.Children.Add(new TextBlock
            {
                Text = "模型来源", FontSize = 11, VerticalAlignment = VerticalAlignment.Center,
                Foreground = (Brush)Resources["LinkSecondary"], Margin = new Thickness(0, 0, 8, 0),
            });
            var prov = new ComboBox { MinWidth = 220, FontSize = 12 };
            prov.Items.Add("自动");
            prov.Items.Add(agent.Engine == "codex" ? "OpenAI 官方" : agent.Engine == "claude" ? "Claude 官方" : "官方");
            prov.Items.Add(agent.CcRoute is { } r ? "CC 路由 · " + r : "CC 路由");
            prov.SelectedIndex = agent.Provider switch { "official" => 1, "cc" => 2, _ => 0 };
            var provApplying = false;
            prov.SelectionChanged += async (_, _) =>
            {
                if (provApplying) return;
                var value = prov.SelectedIndex switch { 1 => "official", 2 => "cc", _ => null };
                if (value == agent.Provider) return;
                prov.IsEnabled = false;
                try { await ActAsync(new("agentSet", agent.Key, new JsonObject { ["provider"] = value })); }
                finally { prov.IsEnabled = true; }
            };
            provRow.Children.Add(prov);
            panel.Children.Add(provRow);
        }

        if (agent.Provider != "official" && agent.Models is { Count: > 0 } models)
        {
            // cc-switch route model menu — same choice Claude Desktop's picker
            // makes, sent to the upstream verbatim.
            var modelRow = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 0, 0, 8) };
            modelRow.Children.Add(new TextBlock
            {
                Text = "模型", FontSize = 11, VerticalAlignment = VerticalAlignment.Center,
                Foreground = (Brush)Resources["LinkSecondary"], Margin = new Thickness(0, 0, 8, 0),
            });
            var picker = new ComboBox { MinWidth = 180, FontSize = 12 };
            foreach (var id in models) picker.Items.Add(id);
            picker.SelectedItem = agent.Model is { } m && models.Contains(m) ? m : models[0];
            var applying = false;
            picker.SelectionChanged += async (_, _) =>
            {
                if (applying || picker.SelectedItem is not string next || next == agent.Model) return;
                picker.IsEnabled = false;
                try { await ActAsync(new("agentSet", agent.Key, new JsonObject { ["model"] = next })); }
                finally { picker.IsEnabled = true; }
            };
            modelRow.Children.Add(picker);
            panel.Children.Add(modelRow);
        }

        var config = new List<string> { "引擎  " + agent.Engine };
        if (agent.Model is { } model) config.Add("模型  " + model);
        if (agent.CcRoute is { } route) config.Add("cc 路由  " + route);
        if (agent.Executable is { } exe) config.Add("可执行文件  " + exe);
        if (agent.ConnectionId is { } cid) config.Add("连接  " + cid);
        panel.Children.Add(new TextBlock
        {
            Text = string.Join("\n", config), FontSize = 11,
            Foreground = (Brush)Resources["LinkSecondary"],
            TextWrapping = TextWrapping.Wrap,
        });
        return panel;
    }

    /// <summary>Reads this engine's local vendor-CLI session files (read-only,
    /// via the Host's cli-bridge history subcommand) and lists them inline.</summary>
    private async Task LoadHistoryAsync(ManagedAgent agent, StackPanel target)
    {
        target.Children.Clear();
        target.Children.Add(new TextBlock { Text = "读取中…", Style = (Style)Resources["SecondaryText"] });
        try
        {
            var reply = await LinkProtocol.CallAsync(new("agentHistory",
                Args: new JsonObject { ["engine"] = agent.Engine }));
            var sessions = (reply.Data?["sessions"] as JsonArray)?.OfType<JsonObject>().ToArray() ?? [];
            target.Children.Clear();
            if (sessions.Length == 0)
            {
                target.Children.Add(new TextBlock
                {
                    Text = "本机没有此引擎的会话记录",
                    Style = (Style)Resources["SecondaryText"],
                });
            }
            foreach (var session in sessions)
            {
                var at = DateTimeOffset.TryParse(Text(session, "at"), out var t)
                    ? t.ToLocalTime().ToString("MM-dd HH:mm") : "";
                var title = Text(session, "title") is { Length: > 0 } tt
                    ? tt : Text(session, "id")?[..Math.Min(8, Text(session, "id")!.Length)] ?? "会话";
                var file = Text(session, "file");
                var rowPanel = new DockPanel { Margin = new Thickness(0, 0, 0, 3) };
                var adopt = new Button
                {
                    Content = "接管", FontSize = 10, Padding = new Thickness(8, 1, 8, 1),
                    MinHeight = 24, HorizontalAlignment = HorizontalAlignment.Right,
                    IsEnabled = agent.Enabled,
                    ToolTip = agent.Enabled
                        ? "把此会话接入此工作区：历史导入账本，下一条消息续跑原会话"
                        : "先启用此工作区",
                };
                adopt.Click += async (_, _) =>
                {
                    adopt.IsEnabled = false;
                    try
                    {
                        var reply = await LinkProtocol.CallAsync(new("agentAdopt", agent.Key,
                            new JsonObject { ["file"] = file, ["title"] = title }));
                        WorkerNotice.Text = reply.Ok
                            ? "已接管——手机端此工作区下出现对应任务，继续对话会续跑原会话"
                            : reply.Error;
                    }
                    catch (Exception error) when (IsUnavailable(error)) { WorkerNotice.Text = "后台暂不可用。"; }
                    finally { adopt.IsEnabled = true; }
                };
                var row = new Button
                {
                    Content = $"{at}  {title}", FontSize = 11, MinHeight = 26,
                    HorizontalContentAlignment = HorizontalAlignment.Left,
                    Padding = new Thickness(8, 2, 8, 2),
                };
                row.Click += async (_, _) => await ShowHistoryAsync(agent, file!, title);
                DockPanel.SetDock(adopt, Dock.Right);
                rowPanel.Children.Add(adopt);
                rowPanel.Children.Add(row);
                target.Children.Add(rowPanel);
            }
        }
        catch (Exception error) when (IsUnavailable(error))
        {
            target.Children.Clear();
            target.Children.Add(new TextBlock
            {
                Text = "后台暂不可用", Style = (Style)Resources["SecondaryText"],
            });
        }
    }

    /// <summary>Fetches one session file's messages and shows them in a
    /// read-only window (last 60, vendor-injected context rows filtered).</summary>
    private async Task ShowHistoryAsync(ManagedAgent agent, string file, string title)
    {
        try
        {
            var reply = await LinkProtocol.CallAsync(new("agentHistoryRead",
                Args: new JsonObject { ["engine"] = agent.Engine, ["file"] = file }));
            var messages = (reply.Data?["messages"] as JsonArray)?.OfType<JsonObject>().ToArray() ?? [];
            var view = new Window
            {
                Owner = Window.GetWindow(this), Title = title, Width = 560, Height = 640,
                WindowStartupLocation = WindowStartupLocation.CenterOwner,
            };
            LinkTheme.Apply(view.Resources);
            var list = new StackPanel { Margin = new Thickness(16) };
            if (reply.Data?["truncated"]?.GetValue<bool>() == true)
                list.Children.Add(new TextBlock
                {
                    Text = "仅显示最近 60 条", Margin = new Thickness(0, 0, 0, 10),
                    Style = (Style)view.Resources["SecondaryText"],
                });
            foreach (var m in messages)
            {
                var role = Text(m, "role");
                list.Children.Add(new TextBlock
                {
                    Text = role == "user" ? "你" : role == "assistant" ? "助手" : role ?? "?",
                    FontWeight = FontWeights.SemiBold, FontSize = 11,
                    Margin = new Thickness(0, 10, 0, 2),
                });
                list.Children.Add(new TextBlock
                {
                    Text = Text(m, "text"), TextWrapping = TextWrapping.Wrap, FontSize = 12,
                });
            }
            if (messages.Length == 0)
                list.Children.Add(new TextBlock { Text = "此会话没有可显示的消息。" });
            view.Content = new ScrollViewer
            {
                Content = list,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            };
            view.Show();
        }
        catch (Exception error) when (IsUnavailable(error)) { WorkerNotice.Text = "后台暂不可用。"; }
    }

    internal void BeginAgentRegister()
    {
        Tabs.SelectedIndex = 1;
        RegisterForm.Visibility = Visibility.Visible;
        RegisterProject.Focus();
    }

    private void PopulateRegisterEngines()
    {
        var current = RegisterEngine.Text?.Trim();
        RegisterEngine.ItemsSource = EngineCatalog.RegistrationEngines().ToArray();
        if (string.IsNullOrWhiteSpace(current)) RegisterEngine.SelectedIndex = 0;
    }

    private void RegisterAgent_Click(object sender, RoutedEventArgs e)
    {
        if (RegisterForm.Visibility != Visibility.Visible)
        {
            PopulateRegisterEngines();
            RegisterForm.Visibility = Visibility.Visible;
        }
        else RegisterForm.Visibility = Visibility.Collapsed;
    }

    private void RegisterCancel_Click(object sender, RoutedEventArgs e) =>
        RegisterForm.Visibility = Visibility.Collapsed;

    private void RegisterProjectPick_Click(object sender, RoutedEventArgs e)
    {
        var chooser = new Microsoft.Win32.OpenFolderDialog { Title = "选择工作区目录" };
        if (chooser.ShowDialog(Window.GetWindow(this)) == true) RegisterProject.Text = chooser.FolderName;
    }

    private void RegisterExePick_Click(object sender, RoutedEventArgs e)
    {
        var chooser = new Microsoft.Win32.OpenFileDialog
        {
            Title = "选择引擎可执行文件", Filter = "可执行文件 (*.exe;*.cmd;*.bat)|*.exe;*.cmd;*.bat|全部 (*.*)|*.*",
            CheckFileExists = true,
        };
        if (chooser.ShowDialog(Window.GetWindow(this)) == true) RegisterExe.Text = chooser.FileName;
    }

    private async void RegisterSubmit_Click(object sender, RoutedEventArgs e)
    {
        var project = RegisterProject.Text.Trim();
        if (project.Length == 0 || !Directory.Exists(project))
        {
            WorkerNotice.Text = "请选择存在的工作区目录。";
            return;
        }
        var engine = RegisterEngine.Text?.Trim() is { Length: > 0 } typed
            ? typed : "claude";
        var args = new JsonObject
        {
            ["engine"] = engine,
            ["project"] = project,
            ["skipPermissions"] = RegisterSkip.IsChecked == true,
        };
        if (RegisterExe.Text.Trim() is { Length: > 0 } exe) args["executable"] = exe;
        if (RegisterModel.Text.Trim() is { Length: > 0 } model) args["model"] = model;
        RegisterSubmit.IsEnabled = false;
        try
        {
            var reply = await LinkProtocol.CallAsync(new("agentAdd", Args: args));
            WorkerNotice.Text = reply.Ok ? "已注册，正在启动引擎…" : reply.Error;
            if (reply.Ok) RegisterForm.Visibility = Visibility.Collapsed;
        }
        catch (Exception error) when (IsUnavailable(error)) { WorkerNotice.Text = "后台暂不可用。"; }
        finally { RegisterSubmit.IsEnabled = true; }
        await RefreshAsync();
    }

    private FrameworkElement AgentRow(TrayWorkerCard card, IReadOnlyList<string> current)
    {
        var attached = current.Contains(card.Path, StringComparer.OrdinalIgnoreCase);
        var tint = TintBrush(card.Engine);
        var stack = new StackPanel();
        var head = new Grid();
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var badge = EngineBadge.Tile(card.Engine, tint);
        badge.Margin = new Thickness(0, 0, 10, 0);
        badge.VerticalAlignment = VerticalAlignment.Center;
        Grid.SetColumn(badge, 0);

        var texts = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        texts.Children.Add(new TextBlock { Text = card.Name, FontWeight = FontWeights.SemiBold });
        var sub = card.Engine ?? "Worker";
        if (card.ProjectId is { Length: > 0 } project) sub += " · " + project;
        if (attached) sub += " · 接入中";
        else if (probeCache.TryGetValue(card.Path, out var probe) && probe.Ok is { } reachable)
            sub += reachable ? " · 可达" : " · 不可达";
        texts.Children.Add(new TextBlock
        {
            Text = sub, FontSize = 11,
            Foreground = (Brush)Resources["LinkSecondary"],
            TextTrimming = TextTrimming.CharacterEllipsis,
        });
        Grid.SetColumn(texts, 1);

        var chevron = new TextBlock
        {
            Text = expanded.Contains(card.Path) ? "▾" : "▸", FontSize = 11,
            Foreground = (Brush)Resources["LinkSecondary"],
            VerticalAlignment = VerticalAlignment.Center,
        };
        Grid.SetColumn(chevron, 2);

        var toggle = new CheckBox
        {
            Style = (Style)Resources["Switch"], IsChecked = attached,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(10, 0, 0, 0),
        };
        AutomationProperties.SetName(toggle, attached ? $"断开 {card.Name}" : $"接入 {card.Name}");
        Grid.SetColumn(toggle, 3);
        toggle.Click += async (_, _) =>
        {
            toggle.IsEnabled = false;
            try { await ActAsync(new(attached ? "detachWorker" : "worker", card.Path)); }
            finally { toggle.IsEnabled = true; }
        };

        head.Children.Add(badge);
        head.Children.Add(texts);
        head.Children.Add(chevron);
        head.Children.Add(toggle);

        var detail = AgentDetail(card);
        detail.Visibility = expanded.Contains(card.Path) ? Visibility.Visible : Visibility.Collapsed;
        head.MouseLeftButtonUp += (_, e) =>
        {
            if (Inside(e.OriginalSource as DependencyObject, toggle)) return;
            if (!expanded.Remove(card.Path)) expanded.Add(card.Path);
            detail.Visibility = expanded.Contains(card.Path) ? Visibility.Visible : Visibility.Collapsed;
            chevron.Text = expanded.Contains(card.Path) ? "▾" : "▸";
        };
        stack.Children.Add(head);
        stack.Children.Add(detail);
        return new Border
        {
            Padding = new Thickness(11), Margin = new Thickness(0, 0, 0, 8),
            Background = (Brush)Resources["LinkSubtle"], CornerRadius = new CornerRadius(8),
            Child = stack,
        };
    }

    private FrameworkElement AgentDetail(TrayWorkerCard card)
    {
        var panel = new StackPanel { Margin = new Thickness(0, 10, 0, 0) };
        panel.Children.Add(new Border
        {
            Height = 1, Margin = new Thickness(0, 0, 0, 10),
            Background = (Brush)Resources["LinkLine"],
        });
        var actions = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
        var test = new Button
        {
            Content = "测试引擎", Padding = new Thickness(12, 4, 12, 4),
            MinHeight = 30, HorizontalAlignment = HorizontalAlignment.Left,
        };
        DockPanel.SetDock(test, Dock.Left);
        test.Click += async (_, _) =>
        {
            test.IsEnabled = false;
            try
            {
                await ProbeWorkerAsync(card.Path);
            }
            catch (Exception error) when (IsUnavailable(error))
            {
                WorkerNotice.Text = "后台暂不可用。";
            }
            finally { test.IsEnabled = true; }
            await RefreshAsync();
        };
        var probeText = new TextBlock
        {
            Style = (Style)Resources["SecondaryText"], FontSize = 11,
            VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(10, 0, 0, 0),
            TextTrimming = TextTrimming.CharacterEllipsis,
        };
        if (probeCache.TryGetValue(card.Path, out var probe) && probe.Ok is { } reachable)
            probeText.Text = reachable ? "引擎可达" : "引擎不可达";
        else probeText.Text = "等待探测";
        actions.Children.Add(test);
        actions.Children.Add(probeText);
        panel.Children.Add(actions);

        if (card.ProjectDir is { Length: > 0 } dir)
        {
            var row = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
            var open = new Button
            {
                Content = "打开", Padding = new Thickness(10, 2, 10, 2), MinHeight = 26,
                HorizontalAlignment = HorizontalAlignment.Right,
            };
            open.Click += (_, _) => OpenDirectory(dir);
            var pathText = new TextBlock
            {
                Text = dir, FontSize = 11, VerticalAlignment = VerticalAlignment.Center,
                Foreground = (Brush)Resources["LinkSecondary"],
                TextTrimming = TextTrimming.CharacterEllipsis,
            };
            DockPanel.SetDock(open, Dock.Right);
            row.Children.Add(open);
            row.Children.Add(new TextBlock
            {
                Text = "工作区  ", FontWeight = FontWeights.SemiBold, FontSize = 11,
                VerticalAlignment = VerticalAlignment.Center,
            });
            row.Children.Add(pathText);
            panel.Children.Add(row);
        }

        var config = new List<string>();
        if (card.Engine is { } engine) config.Add("引擎  " + engine);
        if (card.ProjectId is { } pid) config.Add("项目  " + pid);
        if (card.ConnectionId is { } cid) config.Add("连接  " + cid);
        config.Add("注册卡  " + card.Path);
        panel.Children.Add(new TextBlock
        {
            Text = string.Join("\n", config), FontSize = 11,
            Foreground = (Brush)Resources["LinkSecondary"],
            TextWrapping = TextWrapping.Wrap,
        });
        return panel;
    }

    private async Task ProbeAgentAsync(string path)
    {
        agentProbing = true;
        try { await ProbeWorkerAsync(path); }
        catch (Exception error) when (IsUnavailable(error)) { }
        finally { agentProbing = false; }
    }

    private async Task ProbeWorkerAsync(string path)
    {
        probeCache[path] = (probeCache.GetValueOrDefault(path).Ok, DateTime.UtcNow);
        var reply = await LinkProtocol.CallAsync(new("testWorker", path));
        if (reply.Error != "后台网关暂未就绪") probeCache[path] = (reply.Ok, DateTime.UtcNow);
    }

    private static bool Inside(DependencyObject? node, DependencyObject root)
    {
        while (node is not null)
        {
            if (ReferenceEquals(node, root)) return true;
            node = node is FrameworkElement element ? element.Parent : null;
        }
        return false;
    }

    private Brush TintBrush(string? engine)
    {
        if (EngineCatalog.Tint(engine ?? "") is { } hex)
        {
            try { return new SolidColorBrush((Color)ColorConverter.ConvertFromString(hex)); }
            catch (FormatException) { }
        }
        return (Brush)Resources["LinkSecondary"];
    }

    private static void OpenDirectory(string dir)
    {
        try
        {
            if (Path.IsPathFullyQualified(dir) && Directory.Exists(dir))
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(
                    "explorer.exe", $"\"{dir}\"") { UseShellExecute = true });
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException
            or System.ComponentModel.Win32Exception) { }
    }


    private void Invite_Click(object sender, RoutedEventArgs e) => ConnectRequested?.Invoke();

    private async void ConnectionSwitch_Click(object sender, RoutedEventArgs e)
    {
        if (working) return;
        await ActAsync(new(PhoneEnabled.IsChecked == true ? "enable" : "disable"));
    }

    private async void PairingApproval_Click(object sender, RoutedEventArgs e)
    {
        if (working) return;
        await ActAsync(new("pairingApproval",
            Args: new JsonObject { ["required"] = PairingApproval.IsChecked != true }));
    }

    private async Task RefreshSessionApprovalAsync()
    {
        try
        {
            var reply = await LinkProtocol.CallAsync(new("sessionApprovals"));
            if (!reply.Ok || reply.Data is not JsonObject view) return;
            SessionApprovalEnabled.IsChecked = view["enabled"]?.GetValue<bool>() ?? true;
            SessionApprovalEnabled.IsEnabled = true;
            SessionApprovalsButton.IsEnabled = true;
        }
        catch (Exception error) when (IsUnavailable(error)) { }
    }

    private async void SessionApprovalEnabled_Click(object sender, RoutedEventArgs e)
    {
        if (working) return;
        working = true;
        SessionApprovalEnabled.IsEnabled = false;
        try
        {
            var reply = await LinkProtocol.CallAsync(new("setSessionApprovalEnabled",
                Args: new JsonObject { ["enabled"] = SessionApprovalEnabled.IsChecked == true }));
            if (!reply.Ok) SessionApprovalEnabled.IsChecked = SessionApprovalEnabled.IsChecked != true;
        }
        catch (Exception error) when (IsUnavailable(error))
        {
            SessionApprovalEnabled.IsChecked = SessionApprovalEnabled.IsChecked != true;
        }
        finally
        {
            working = false;
            SessionApprovalEnabled.IsEnabled = true;
        }
        await RefreshSessionApprovalAsync();
    }

    private async void SessionApprovals_Click(object sender, RoutedEventArgs e)
    {
        new SessionApprovalsWindow(request => LinkProtocol.CallAsync(request))
            { Owner = Window.GetWindow(this) }.ShowDialog();
        await RefreshSessionApprovalAsync();
    }

    private async Task ActAsync(LinkRequest request)
    {
        if (working) return;
        working = true;
        try
        {
            var reply = await LinkProtocol.CallAsync(request);
            if (!reply.Ok) InviteHelp.Text = reply.Error;
        }
        catch (Exception error) when (IsUnavailable(error)) { InviteHelp.Text = "后台暂不可用。"; }
        finally { working = false; }
        await RefreshAsync();
    }

    private static DependencyProperty ShapeFill => System.Windows.Shapes.Shape.FillProperty;

    private void Settings_Click(object sender, RoutedEventArgs e) => OpenSettings();

    private async void Tabs_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!ReferenceEquals(e.Source, Tabs) || PageHeading is null) return;
        PageHeading.Text = Tabs.SelectedIndex switch { 0 => Ui.TabPhones, 1 => Ui.TabAgents, 2 => Ui.PageLabel("启动与后台"), _ => Ui.TabMember };
        PhoneEnabled.Visibility = ConnectionStatus.Visibility = Tabs.SelectedIndex == 0 ? Visibility.Visible : Visibility.Collapsed;
        Address.Visibility = Tabs.SelectedItem == Member ? Visibility.Collapsed : Visibility.Visible;
        if (IsVisible) await RefreshAsync();
    }

    private async void ConnectWorker_Click(object sender, RoutedEventArgs e)
    {
        var chooser = new Microsoft.Win32.OpenFileDialog
        {
            Title = "选择 Worker 注册卡", Filter = "Worker 注册卡 (*.json)|*.json",
            CheckFileExists = true,
        };
        var cards = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".agent-gateway", "workers.d");
        if (Directory.Exists(cards)) chooser.InitialDirectory = cards;
        bool selected;
        selected = chooser.ShowDialog(Window.GetWindow(this)) == true;
        if (!selected) return;
        try
        {
            var reply = await LinkProtocol.CallAsync(new("worker", chooser.FileName));
            WorkerNotice.Text = reply.Ok ? "Worker 已接入。" : reply.Error;
        }
        catch (Exception error) when (IsUnavailable(error)) { WorkerNotice.Text = "后台暂不可用。"; }
        await RefreshAsync();
    }

    private bool changingAwake, savingAwake;
    private int awakeVersion;
    private AwakeState? lastAwake;

    private void ShowAwake(AwakeState? state)
    {
        changingAwake = true;
        lastAwake = state;
        KeepAwake.IsEnabled = AwakeDuration.IsEnabled = state != null;
        KeepAwake.IsChecked = state?.Until != null;
        if (AwakeDuration.SelectedItem == null || state?.Until != null)
        {
            var minutes = state?.Minutes ?? 30;
            var item = AwakeDuration.Items.OfType<ComboBoxItem>().FirstOrDefault(i => (int)i.Tag == minutes);
            if (item == null)
            {
                item = new ComboBoxItem { Tag = minutes, Content = $"{minutes} 分钟" };
                AwakeDuration.Items.Add(item);
            }
            AwakeDuration.SelectedItem = item;
        }
        AwakeNotice.Text = state == null ? "请更新或重启 Link 后台。" : state.Until is { } until
            ? $"防休眠至 {until.ToLocalTime():MM月dd日 HH:mm}，锁屏后自动结束。"
            : "重启 Link 后保留剩余时间。锁屏或到期后自动结束。";
        changingAwake = false;
    }

    private async void KeepAwake_Click(object sender, RoutedEventArgs e) => await SaveAwakeAsync();

    private async void AwakeDuration_Changed(object sender, SelectionChangedEventArgs e)
    {
        if (!changingAwake && KeepAwake.IsChecked == true) await SaveAwakeAsync();
    }

    private async Task SaveAwakeAsync()
    {
        if (savingAwake || AwakeDuration.SelectedItem is not ComboBoxItem { Tag: int minutes }) return;
        savingAwake = true;
        awakeVersion++;
        KeepAwake.IsEnabled = AwakeDuration.IsEnabled = false;
        try
        {
            var id = KeepAwake.IsChecked == true ? minutes.ToString(CultureInfo.InvariantCulture) : "0";
            var reply = await LinkProtocol.CallAsync(new("setAwake", id));
            ShowAwake(reply.Data?.Deserialize<AwakeState>(LinkProtocol.Json) ?? lastAwake);
            if (!reply.Ok) AwakeNotice.Text = "未能更改防休眠，请确认桌面已解锁。";
        }
        catch (Exception error) when (IsUnavailable(error))
        {
            ShowAwake(lastAwake);
            AwakeNotice.Text = "后台暂不可用，请稍后重试。";
        }
        finally { savingAwake = false; }
    }

    private void Autostart_Click(object sender, RoutedEventArgs e)
    {
        try { StartupEntry.Set(Autostart.IsChecked == true); UpdateAutostart(); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            StartupNotice.Text = error.Message;
        }
    }

    private void UpdateAutostart()
    {
        Autostart.IsChecked = StartupEntry.Registered();
        StartupNotice.Text = StartupEntry.DisabledByWindows()
            ? Ui.StartupDisabledNote
            : Ui.StartupNote;
    }

    private void SaveUpdateSettings_Click(object sender, RoutedEventArgs e)
    {
        var startText = UpdateWindowStart.Text.Trim();
        var endText = UpdateWindowEnd.Text.Trim();
        TimeOnly? start = null, end = null;
        if (startText.Length != 0 || endText.Length != 0)
        {
            if (!TimeOnly.TryParseExact(startText, "HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.None, out var from) ||
                !TimeOnly.TryParseExact(endText, "HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.None, out var to) ||
                from == to)
            {
                UpdateNotice.Text = "请填写不同的开始和结束时间（HH:mm），或同时留空。";
                return;
            }
            (start, end) = (from, to);
        }
        try
        {
            new WindowsUpdateSchedule(LinkProtocol.Root).Save(new(AutoUpdate.IsChecked == true,
                PauseMetered.IsChecked == true, start, end));
            UpdateNotice.Text = "设置已保存";
            RefreshUpdateStatus();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidDataException)
        {
            UpdateNotice.Text = "无法保存更新设置";
        }
    }

    private void RefreshUpdateStatus()
    {
        var schedule = new WindowsUpdateSchedule(LinkProtocol.Root);
        if (!schedule.Preferences().Enabled)
        {
            UpdateStatus.Text = "自动更新已关闭，仍可从托盘手动检查。";
            return;
        }
        var state = schedule.State();
        var outcome = state?.Outcome switch
        {
            "waiting-window" => "更新已下载，等待安装时段。",
            "waiting-network" => "等待不限流量的网络。",
            "busy" => "等待当前任务完成。",
            "checking" => "正在检查更新。若检查中断，将自动重试。",
            "committed" => "已更新。",
            "rejected" => "新版本未通过健康检查。",
            "repair-required" => "已安装版本需要签名修复。",
            "download-deferred" or "recovered" => "更新暂未完成，将自动重试。",
            _ => "",
        };
        UpdateStatus.Text = state?.LastCheckUtc is { } last
            ? $"最近检查 {last.ToLocalTime():MM-dd HH:mm} {outcome}".TrimEnd()
            : outcome;
    }

    private static string? Text(JsonNode? node, string name) => node?[name]?.GetValue<string>();

    private static bool IsUnavailable(Exception error) =>
        error is TimeoutException or IOException or OperationCanceledException or JsonException;
}
