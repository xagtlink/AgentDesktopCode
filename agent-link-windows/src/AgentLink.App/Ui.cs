using System.Globalization;

namespace AgentLink;

/// <summary>
/// UI text lookup. Follows the OS display language: English outside zh-* locales.
/// Settings page keys stay in Chinese — they are stable identifiers used by
/// tray entries and <see cref="MainWindow.Open"/>; labels resolve via <see cref="PageLabel"/>.
/// </summary>
internal static class Ui
{
    internal static readonly bool En = !CultureInfo.CurrentUICulture.Name.StartsWith("zh", StringComparison.OrdinalIgnoreCase);

    internal static string T(string zh, string en) => En ? en : zh;

    internal const string Name = "xagt link";

    internal static string PageLabel(string key) => En ? key switch
    {
        "可查询目录" => "Searchable folders",
        "手机列表" => "Phones",
        "Agent 接入" => "Agent access",
        "设备列表" => "Devices",
        "会员信息" => "Membership",
        "用量" => "Usage",
        "MCP 连接" => "MCP connections",
        "启动与后台" => "Startup & background",
        "高级配置" => "Advanced",
        "连接手机" => "Connect phone",
        "最近会话" => "Recent sessions",
        _ => key,
    } : key;

    // Shell chrome
    internal static string SettingsConnections => T("配置与连接", "Settings & connections");
    internal static string SectionSettings => T("配置", "Settings");
    internal static string BackToSessions => T("‹  返回会话", "‹  Sessions");
    internal static string SearchHint => T("搜索会话或工作区", "Search sessions or workspaces");
    internal static string ClearSearch => T("清除搜索", "Clear search");
    internal static string ConnectPhone => T("连接手机", "Connect phone");
    internal static string ReadingData => T("正在读取本机数据…", "Reading local data…");
    internal static string ReadFailed => T("暂时无法读取，请刷新后重试。", "Can't read right now. Refresh and try again.");

    // Tray menu
    internal static string RecentSessions => T("最近会话", "Recent sessions");
    internal static string MoreSessions => T("更多会话", "More sessions");
    internal static string AllRecentSessions => T("查看全部最近会话", "View all recent sessions");
    internal static string PairComputer => T("配对这台电脑", "Pair this computer");
    internal static string DownloadControlApp => T("下载 Control App", "Download Control App");
    internal static string PendingRequests => T("待批准的请求", "Pending requests");
    internal static string DirectoryAccessRequest => T("申请查询目录", "Directory access requested");
    internal static string PhoneDirectories => T("可查询目录", "Searchable folders");
    internal static string PendingSummary(int pairings, int directories) => (pairings, directories) switch
    {
        (> 0, > 0) => T($"{pairings} 个待批准请求，{directories} 个目录查询申请",
            $"{pairings} pending requests, {directories} directory access requests"),
        (> 0, _) => T($"{pairings} 个待批准请求", $"{pairings} pending requests"),
        (_, > 0) => T($"{directories} 个目录查询申请", $"{directories} directory access requests"),
        _ => "",
    };
    internal static string PendingCount(int count) => T($"{count} 待批准", $"{count} pending");
    internal static string NewSession => T("新建会话", "New session");
    internal static string OpenMainWindow => T("打开主窗口", "Open main window");
    internal static string ExitApp => T("退出 xagt link", "Exit xagt link");
    internal static string CheckUpdates => T("检查 xagt link 更新", "Check for xagt link updates");
    internal static string ExitConfirm => T("退出后，手机将暂时无法连接这台电脑。",
        "After you quit, phones won't be able to connect to this computer.");
    internal static string SessionGone => T("该会话已不在本机索引中，请刷新后重试。",
        "This session is no longer in the local index. Refresh and try again.");
    internal static string UpdateCheckFailed => T("更新检查暂未完成。", "The update check didn't finish.");
    internal static string UpdateLaunchFailed => T("无法启动更新检查。", "Couldn't start the update check.");

    // LinkWindow settings tab (启动与后台 page)
    internal static string TabPhones => T("手机列表", "Phones");
    internal static string TabAgents => T("本机 Agent", "Local agents");
    internal static string TabMember => T("会员信息", "Membership");
    internal static string AutostartLabel => T("登录 Windows 后自动启动", "Start automatically when I sign in to Windows");
    internal static string CloseToTrayLabel => T("关闭主窗口时收起到托盘", "Minimize to tray when the main window closes");
    internal static string AutoApproveLabel => T("自动批准配对", "Approve pairing automatically");
    internal static string AutoApproveTip => T("扫码和同账号始终直接配对，关闭后可在电脑上批准附近手机发来的请求",
        "QR and same-account pairing always connect directly; turn off to approve requests from nearby phones here");
    internal static string SessionApprovalLabel => T("手机审批通知", "Phone approval notifications");
    internal static string SessionApprovalTip => T("关闭后，本机和手机发起的会话都不会向手机发送审批请求。",
        "When off, sessions launched here or from the phone won't send approval requests to the phone.");
    internal static string SessionApprovalsButton => T("会话审批…", "Session approvals…");
    internal static string StartupDisabledNote => T("请在 Windows 的「启动应用」设置中启用 xagt link。",
        "Enable xagt link in Windows “Startup apps” settings.");
    internal static string StartupNote => T("登录后在托盘运行，关闭面板时后台继续连接。",
        "Runs in the tray after sign-in and stays connected when the panel is closed.");
    internal static string AutoUpdateLabel => T("自动更新 xagt link", "Update xagt link automatically");
    internal static string PauseMeteredLabel => T("按流量计费时暂停更新", "Pause updates on metered connections");
}
