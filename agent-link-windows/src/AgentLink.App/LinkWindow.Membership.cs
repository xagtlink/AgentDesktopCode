using System.Globalization;
using System.Net.Http;
using System.Net.Http.Json;
using System.Net.Mail;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using static AgentLink.Ui;

namespace AgentLink;

public partial class LinkWindow
{
    private LinkStatus? memberStatus;
    private string? memberAction;
    private string? memberActionError;
    private string? shownMemberQr;
    private string? memberIdentity;
    private string? memberEmailAddress;
    private bool passwordFlow;
    private bool passwordPosting;
    private static readonly HttpClient MemberPasswordHttp = new(new HttpClientHandler
    {
        AllowAutoRedirect = false, UseCookies = false
    }) { Timeout = TimeSpan.FromSeconds(15) };
    private bool memberProfileRequested;
    private bool memberProfileLoading;
    private int memberProfileVersion;
    private int? memberRelayLatency;
    private DateTimeOffset nextRelayRefresh;

    private bool MemberIsSignedIn => memberStatus is { MemberSignedIn: true } or { MemberState: "LINKED" };
    private bool MemberHostReady => statusMisses < 3 && memberStatus is { Ready: true };
    private bool MemberCanAct => MemberHostReady && memberStatus?.MemberAvailable != false
        && memberStatus?.MemberWorking != true && memberAction is null;

    private void InitializeMembership()
    {
        MemberEmailLabel.Content = T("会员邮箱", "Member email");
        MemberCodeLabel.Content = T("6 位验证码", "6-digit code");
        MemberEmailSend.Content = T("发送验证码", "Send code");
        MemberCodeConfirm.Content = T("确认登录", "Sign in");
        MemberChangeEmail.Content = T("更换邮箱", "Change email");
        MemberEmailStart.Content = T("邮箱验证码", "Email code");
        MemberPasswordStart.Content = T("密码登录", "Password");
        MemberSignedLabel.Text = T("已登录", "Signed in");
        MemberPlanLabel.Text = T("会员套餐", "Plan");
        PasswordIdentityLabel.Content = T("邮箱或用户名", "Email or username");
        MemberPasswordLabel.Content = T("密码", "Password");
        MemberPasswordSubmit.Content = T("登录", "Sign in");
        MemberForgot.Content = T("忘记密码？", "Forgot password?");
        MemberSecurity.Content = T("登录与安全", "Login and security");
        MemberQrStart.Content = T("扫码登录", "Scan QR");
        MemberLogout.Content = T("退出登录…", "Sign out…");
        MemberNetwork.Content = ConnectionTestWindow.Label;
        // Beta routes are managed by domain in Connection Test, not by static IP.
        if (Ui.Name.EndsWith(" Beta", StringComparison.Ordinal)) RelayDirect.Visibility = Visibility.Collapsed;
        MemberRefreshProfile.Content = T("刷新资料", "Refresh profile");
        MemberToolsHeading.Text = T("跨设备连接", "Cross-device connections");
        MemberFiles.Content = T("跨设备文件", "Cross-device files");
        RelayNodes.Content = T("中继节点与测速", "Relay nodes & latency");
        SwitchRelay.Content = RelayNodesWindow.Label;
        RelayDirect.Content = T("优化远程直连", "Optimize relay routing");
        RelayDirect.ToolTip = T("为当前中继节点写入直连路由", "Add direct routes for the current relay nodes.");
        AutomationProperties.SetName(MemberQrImage, T("会员登录二维码", "Member sign-in QR code"));
        RenderMembership();
    }

    private void UpdateMembership(LinkStatus status)
    {
        var wasSignedIn = MemberIsSignedIn;
        var oldId = memberStatus?.MemberId;
        var focusCode = status.MemberEmailPending && memberStatus?.MemberEmailPending != true;
        memberStatus = status;
        if (MemberIsSignedIn != wasSignedIn || status.MemberId != oldId)
        {
            memberProfileVersion++;
            memberProfileRequested = memberProfileLoading = false;
            MemberProfile.Visibility = MemberRefreshProfile.Visibility = Visibility.Collapsed;
            memberIdentity = memberEmailAddress = null;
            MemberPlan.Text = MemberExpiry.Text = "";
            SetMemberMessage(MemberProfileFeedback, null);
            SetMemberMessage(MemberRelayFeedback, null);
            MemberRelayInfo.Tag = null;
            memberRelayLatency = null;
            nextRelayRefresh = default;
            if (MemberIsSignedIn || wasSignedIn)
            {
                passwordFlow = false;
                memberActionError = null;
                MemberEmail.Clear();
                MemberCode.Clear();
            }
        }
        if (Tabs.SelectedItem != Member || !IsVisible) return;
        RenderMembership();
        if (focusCode)
            Dispatcher.BeginInvoke(() => { if (MemberCode.IsVisible && MemberCode.IsEnabled) MemberCode.Focus(); });
        if (MemberIsSignedIn && MemberHostReady && !memberProfileRequested && !memberProfileLoading && memberAction is null)
            _ = RefreshMemberProfileAsync();
        else if (MemberCanAct && !memberProfileLoading && status.MemberState == "LINKED" && DateTimeOffset.UtcNow >= nextRelayRefresh)
        {
            nextRelayRefresh = DateTimeOffset.UtcNow.AddSeconds(15);
            _ = RefreshMemberRelayAsync(status.MemberId);
        }
    }

    private void RenderMembership()
    {
        var signedIn = MemberIsSignedIn;
        var phase = memberStatus?.MemberState;
        var emailPending = !signedIn && memberStatus?.MemberEmailPending == true;
        var qrPending = !signedIn && phase == "LINKING" && !emailPending;
        var canAct = MemberCanAct;
        var memberAvailable = memberStatus?.MemberAvailable != false;
        var backendBusy = memberAction is not null || memberStatus?.MemberWorking == true;
        var qr = qrPending ? memberStatus?.MemberQr : null;
        var password = qrPending && passwordFlow && PasswordEndpoint(qr) is not null;
        var requesting = memberAction == "memberLogin";
        MemberHeading.Text = signedIn ? memberIdentity ?? T("会员账号", "Member account")
            : emailPending ? T("验证邮箱", "Verify your email")
            : T("登录会员账号", "Sign in to your account");
        var email = MemberEmail.Text.Trim();
        MemberInfo.Text = !MemberHostReady ? T("正在连接本机后台…", "Connecting to the local service…")
            : signedIn ? memberEmailAddress ?? ""
            : !memberAvailable ? T("此安装不包含会员连接组件。", "This installation does not include member connectivity.")
            : backendBusy ? memberAction switch
            {
                "memberEmailCode" => T("正在发送验证码…", "Sending the code…"),
                "memberEmailConfirm" => T("正在验证…", "Verifying…"),
                "memberLogin" => T("正在准备登录…", "Preparing sign-in…"),
                _ => T("正在处理登录请求…", "Processing the sign-in request…"),
            }
            : emailPending && email.Length > 0 ? T($"验证码已发送至 {email}。", $"A code was sent to {email}.")
            : emailPending ? T("请输入发到会员邮箱的验证码。", "Enter the code sent to your member email.")
            : password ? T("登录后，这台电脑将添加到你的账号。", "Signing in adds this PC to your account.")
            : qrPending && qr is not null
                ? T("用手机上的 Control 扫码，也可以在 Control 的账号页输入下方代码。",
                    "Scan with Control on your phone, or enter the code in Control’s account page.")
            : qrPending ? T("在手机 Control 的账号页输入下方代码。", "Enter the code below in Control’s account page.")
            : T("在 Control 中查看这台电脑，在同一账号的设备间传输文件。",
                "Access this PC from Control and transfer files between your devices.");
        MemberInfo.Visibility = VisibilityOf(MemberInfo.Text.Length > 0);
        MemberBadge.Visibility = MemberAccountActions.Visibility = VisibilityOf(signedIn);
        MemberMethods.Visibility = VisibilityOf(!signedIn && memberAvailable && !emailPending);
        MemberMethods.IsEnabled = canAct && !passwordPosting;
        MemberEmailStart.IsChecked = !qrPending && !requesting;
        MemberPasswordStart.IsChecked = requesting ? passwordFlow : password;
        MemberQrStart.IsChecked = requesting ? !passwordFlow : qrPending && !password;

        MemberEmailRow.Visibility = VisibilityOf(!signedIn && memberAvailable && !emailPending && !qrPending);
        MemberCodeRow.Visibility = VisibilityOf(emailPending);
        MemberQrRow.Visibility = VisibilityOf(qrPending);
        MemberResend.Visibility = VisibilityOf(email.Length > 0);
        var resendWait = Math.Ceiling((memberStatus?.MemberResendAt - DateTimeOffset.UtcNow)?.TotalSeconds ?? 0);
        MemberResend.IsEnabled = resendWait <= 0;
        MemberResend.Content = resendWait > 0 ? T($"重新发送（{resendWait} 秒）", $"Resend in {resendWait}s")
            : T("重新发送", "Resend code");
        MemberLogout.Visibility = MemberTools.Visibility = VisibilityOf(signedIn);
        MemberEmailRow.IsEnabled = MemberCodeRow.IsEnabled = MemberQrRow.IsEnabled = MemberLogout.IsEnabled = canAct;
        MemberRefreshProfile.IsEnabled = canAct;
        MemberFiles.IsEnabled = MemberHostReady && phase == "LINKED" && !backendBusy;
        // Keep one test entry per account state. The public test does not
        // depend on the member relay catalog or the ability to change nodes.
        MemberNetwork.Visibility = VisibilityOf(!signedIn);
        SwitchRelay.IsEnabled = RelayDirect.IsEnabled = canAct;
        if (phase != "LINKED" || !MemberHostReady)
        {
            MemberRelayInfo.Text = !MemberHostReady ? T("本机后台暂不可用。", "The local service is unavailable.")
                : phase == "ERROR" ? T("远程中继暂不可用。", "The remote relay is unavailable.")
                : T("正在连接远程中继…", "Connecting to the remote relay…");
        }
        else if (nextRelayRefresh == default)
            MemberRelayInfo.Text = T("远程中继已连接。", "Remote relay connected.");
        else
        {
            var node = MemberRelayInfo.Tag as string;
            var latency = memberRelayLatency is int ms ? $" ·  {ms} ms" : "";
            MemberRelayInfo.Text = node is null
                ? T($"远程中继已连接{latency}", $"Remote relay connected{latency}")
                : T($"远程中继已连接 · {node}{latency}", $"Remote relay connected · {node}{latency}");
        }
        if (!signedIn || phase != "LINKED")
        {
            MemberRelayInfo.Tag = null;
            memberRelayLatency = null;
        }

        if (qr != shownMemberQr)
        {
            shownMemberQr = qr;
            MemberQrImage.SetContent(qr);
        }
        MemberPasswordPanel.Visibility = VisibilityOf(password);
        MemberPasswordPanel.IsEnabled = !passwordPosting;
        MemberSecurity.Visibility = VisibilityOf(signedIn && TrustedCenter() is not null);
        if (!password) MemberPassword.Clear();
        if (signedIn) PasswordIdentity.Clear();
        MemberQrFrame.Visibility = VisibilityOf(!password && qr is not null);
        MemberUserCode.Text = qrPending && !password ? memberStatus?.MemberInfo ?? "" : "";
        MemberUserCode.Visibility = VisibilityOf(MemberUserCode.Text.Length > 0);
        var hostError = !signedIn && memberAvailable && !backendBusy && !qrPending ? memberStatus?.MemberInfo : null;
        SetMemberMessage(MemberFeedback, memberActionError ?? (hostError is null ? null : MemberError(hostError)));
    }

    private async Task RefreshMemberProfileAsync()
    {
        if (memberProfileLoading) return;
        memberProfileRequested = memberProfileLoading = true;
        var version = ++memberProfileVersion;
        var id = memberStatus?.MemberId;
        MemberRefreshProfile.Visibility = Visibility.Collapsed;
        SetMemberMessage(MemberProfileFeedback, T("正在读取账号资料…", "Loading account details…"));
        try
        {
            var reply = await LinkProtocol.CallAsync(new("memberAccount"));
            if (version != memberProfileVersion) return;
            if (!reply.Ok || id is null || Text(reply.Data, "memberId") != id)
            {
                ShowMemberProfileUnavailable();
                return;
            }
            ShowMemberProfile(reply.Data);
            SetMemberMessage(MemberProfileFeedback, null);
        }
        catch (Exception error) when (IsUnavailable(error) || error is InvalidOperationException)
        {
            if (version == memberProfileVersion) ShowMemberProfileUnavailable();
        }
        finally
        {
            if (version == memberProfileVersion)
            {
                memberProfileLoading = false;
                MemberRefreshProfile.Visibility = VisibilityOf(MemberIsSignedIn);
                RenderMembership();
            }
        }
    }

    private void ShowMemberProfile(JsonNode? data)
    {
        var email = Text(data, "email")?.Trim();
        var username = Text(data, "username")?.Trim();
        memberIdentity = !string.IsNullOrEmpty(username) ? username : !string.IsNullOrEmpty(email) ? email : null;
        memberEmailAddress = string.Equals(memberIdentity, email, StringComparison.OrdinalIgnoreCase) ? null : email;
        MemberPlan.Text = Text(data, "planTitle")?.Trim() ?? "";
        MemberPlanCell.Visibility = VisibilityOf(MemberPlan.Text.Length > 0);
        var hasEnd = DateTimeOffset.TryParse(Text(data, "periodEnd"), CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal, out var end);
        MemberExpiry.Text = hasEnd ? end.ToLocalTime().ToString("D", CultureInfo.CurrentCulture) : "";
        var expired = hasEnd && end <= DateTimeOffset.UtcNow;
        MemberExpiryLabel.Text = expired ? T("已到期", "Expired") : T("有效期至", "Valid until");
        MemberExpiryLabel.SetResourceReference(ForegroundProperty, expired ? "LinkWarn" : "LinkSecondary");
        MemberExpiryCell.Visibility = VisibilityOf(hasEnd);
        MemberProfile.Visibility = VisibilityOf(MemberPlan.Text.Length > 0 || hasEnd);
    }

    private void ShowMemberProfileUnavailable() => SetMemberMessage(MemberProfileFeedback,
        T("暂时无法读取账号资料，请刷新后重试。", "Account details are temporarily unavailable. Refresh to try again."));

    private async void MemberRefreshProfile_Click(object sender, RoutedEventArgs e) => await RefreshMemberProfileAsync();

    private async void MemberEmailSend_Click(object sender, RoutedEventArgs e) => await SendMemberEmailAsync();
    private async void MemberCodeConfirm_Click(object sender, RoutedEventArgs e) => await ConfirmMemberEmailAsync();
    private async void MemberMethod_Click(object sender, RoutedEventArgs e)
    {
        if (!MemberCanAct || passwordPosting || MemberIsSignedIn) return;
        var linking = memberStatus?.MemberState == "LINKING";
        if (sender == MemberEmailStart)
        {
            if (linking) await RunMemberActionAsync(new("memberCancel"));
            else MemberEmail.Focus();
            return;
        }

        var usePassword = sender == MemberPasswordStart;
        if (linking && !usePassword && !passwordFlow) return;
        passwordFlow = usePassword;
        memberActionError = null;
        if (usePassword && PasswordIdentity.Text.Length == 0)
            PasswordIdentity.Text = MemberEmail.Text.Trim();
        // Both methods use the same device challenge. Switching views must
        // not start a second request or invalidate an already scanned code.
        if (linking) RenderMembership();
        else await RunMemberActionAsync(new("memberLogin"));
        if (usePassword && MemberQrRow.IsVisible && !MemberPasswordPanel.IsVisible)
        {
            passwordFlow = false;
            SetMemberActionError(T("当前服务暂不支持密码登录，请使用扫码或邮箱验证码。",
                "Password sign-in is unavailable. Scan the code or use an email code."));
        }
        else if (usePassword && MemberPasswordPanel.IsVisible)
        {
            if (PasswordIdentity.Text.Length > 0) MemberPassword.Focus();
            else PasswordIdentity.Focus();
        }
    }

    private void PasswordIdentity_KeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key != Key.Enter) return;
        e.Handled = true;
        MemberPassword.Focus();
    }

    private void MemberPassword_KeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key != Key.Enter) return;
        e.Handled = true;
        MemberPasswordSubmit_Click(sender, e);
    }

    private Uri? TrustedCenter()
    {
        if (Uri.TryCreate(memberStatus?.MemberServiceOrigin, UriKind.Absolute, out var center)
            && center.Scheme == "https" && center.IsDefaultPort && center.UserInfo.Length == 0
            && center.AbsolutePath == "/" && center.Query.Length == 0 && center.Fragment.Length == 0
            && center.Host is "api.steercrew.com" or "stg-api.steercrew.com" or "dev-api.steercrew.com")
            return center;
        return null;
    }

    private Uri? PasswordEndpoint(string? qr)
    {
        var center = TrustedCenter();
        if (center == null || !Uri.TryCreate(qr, UriKind.Absolute, out var target)
            || target.GetLeftPart(UriPartial.Authority) != center.GetLeftPart(UriPartial.Authority)
            || target.AbsolutePath != "/member/device" || !target.Query.StartsWith("?qrToken=", StringComparison.Ordinal)
            || target.Query.Length < 25 || target.Query.Contains('&')) return null;
        return new Uri(center, "/api/daily/v1/member/link/password-confirm");
    }

    private void MemberSecurity_Click(object sender, RoutedEventArgs e)
    {
        if (TrustedCenter() is not { } center) return;
        MemberPassword.Clear();
        var page = new Uri(center, sender == MemberForgot ? "/member/login?reset=1" : "/member/account");
        System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(page.AbsoluteUri) { UseShellExecute = true });
    }

    private async void MemberPasswordSubmit_Click(object sender, RoutedEventArgs e)
    {
        var qr = shownMemberQr;
        if (!MemberCanAct || !passwordFlow || passwordPosting || qr == null || PasswordEndpoint(qr) is not { } endpoint) return;
        using var password = MemberPassword.SecurePassword;
        if (string.IsNullOrWhiteSpace(PasswordIdentity.Text) || password.Length == 0)
        {
            SetMemberActionError(T("请输入账号和密码。", "Enter your account and password."));
            if (string.IsNullOrWhiteSpace(PasswordIdentity.Text)) PasswordIdentity.Focus();
            else MemberPassword.Focus();
            return;
        }
        passwordPosting = true;
        memberActionError = null;
        RenderMembership();
        var body = new { username = PasswordIdentity.Text.Trim(), password = MemberPassword.Password,
            qrToken = Uri.UnescapeDataString(new Uri(qr).Query["?qrToken=".Length..]) };
        MemberPassword.Clear();
        try
        {
            using var response = await MemberPasswordHttp.PostAsJsonAsync(endpoint, body);
            response.EnsureSuccessStatusCode();
            memberActionError = null;
        }
        catch (Exception error) when (error is HttpRequestException or OperationCanceledException)
        {
            if (qr == shownMemberQr)
                memberActionError = T("请检查账号、密码和电脑授权。", "Check your credentials and device access.");
        }
        finally
        {
            passwordPosting = false;
            RenderMembership();
        }
    }
    private async void MemberCancel_Click(object sender, RoutedEventArgs e) => await RunMemberActionAsync(new("memberCancel"));

    private async void MemberEmail_KeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key != Key.Enter) return;
        e.Handled = true;
        await SendMemberEmailAsync();
    }

    private async void MemberCode_KeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key != Key.Enter) return;
        e.Handled = true;
        await ConfirmMemberEmailAsync();
    }

    private async Task SendMemberEmailAsync()
    {
        var email = MemberEmail.Text.Trim();
        if (!MailAddress.TryCreate(email, out var address) || email != address.Address || !address.Host.Contains('.'))
        {
            SetMemberActionError(T("请输入正确的会员邮箱。", "Enter a valid member email address."));
            MemberEmail.Focus();
            return;
        }
        MemberCode.Clear();
        await RunMemberActionAsync(new("memberEmailCode", Args: new JsonObject { ["email"] = email }));
    }

    private async Task ConfirmMemberEmailAsync()
    {
        var code = MemberCode.Text.Trim();
        if (code.Length != 6 || code.Any(c => c is < '0' or > '9'))
        {
            SetMemberActionError(T("请输入 6 位数字验证码。", "Enter the 6-digit code."));
            MemberCode.Focus();
            return;
        }
        await RunMemberActionAsync(new("memberEmailConfirm", Args: new JsonObject { ["code"] = code }));
    }

    private async void MemberLogout_Click(object sender, RoutedEventArgs e)
    {
        if (MessageBox.Show(Window.GetWindow(this), T("确定要在这台电脑退出会员账号吗？", "Sign out of the member account on this PC?"),
            T("退出登录", "Sign out"), MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes)
            await RunMemberActionAsync(new("memberLogout"));
    }

    private async Task RunMemberActionAsync(LinkRequest request)
    {
        if (!MemberCanAct) return;
        memberAction = request.Operation;
        memberActionError = null;
        var relay = request.Operation == "relayDirectFix";
        if (relay) SetMemberMessage(MemberRelayFeedback, T("正在写入直连路由…", "Applying direct routes…"));
        RenderMembership();
        try
        {
            var reply = await LinkProtocol.CallAsync(request);
            if (relay)
            {
                SetMemberMessage(MemberRelayFeedback, reply.Ok ? T("直连路由已生效。", "Direct routes applied.")
                    : MemberError(reply.Error));
                nextRelayRefresh = default;
            }
            else if (!reply.Ok) memberActionError = MemberError(reply.Error);
            await RefreshAsync();
        }
        catch (Exception error) when (IsUnavailable(error))
        {
            var message = T("后台暂不可用，请稍后重试。", "The local service is unavailable. Try again shortly.");
            if (relay) SetMemberMessage(MemberRelayFeedback, message);
            else memberActionError = message;
        }
        finally
        {
            memberAction = null;
            RenderMembership();
            if (MemberCode.IsVisible && MemberCode.IsEnabled) MemberCode.Focus();
            else if (request.Operation == "memberCancel" && MemberEmail.IsVisible && MemberEmail.IsEnabled) MemberEmail.Focus();
        }
    }

    private void SetMemberActionError(string message)
    {
        memberActionError = message;
        SetMemberMessage(MemberFeedback, message);
    }

    private static string MemberError(string? message) => message switch
    {
        "会员登录暂不可用" => T(message, "Member sign-in is temporarily unavailable."),
        "会员授权未完成或已过期" => T(message, "Authorization expired or was not approved. Sign in again."),
        "会员登录已过期，请重新登录" => T(message, "Your sign-in has expired. Sign in again."),
        "该邮箱未注册会员" => T(message, "This email is not registered to a member account."),
        "账号已被停用" => T(message, "This account has been disabled."),
        "需开通会员后才能连接" => T(message, "An active membership is required."),
        "设备数量已达上限" => T(message, "The account has reached its device limit."),
        "操作太频繁，请稍后再试" => T(message, "Too many attempts. Try again shortly."),
        "验证码已过期，请重新发送" => T(message, "This code has expired. Request a new one."),
        "验证码错误或已过期" => T(message, "This code is incorrect or has expired."),
        "验证码发送失败，请稍后重试" => T(message, "The code could not be sent. Try again shortly."),
        "验证未完成，请重试" => T(message, "Verification did not finish. Try again."),
        _ => !En && !string.IsNullOrWhiteSpace(message) ? message : T("操作未完成，请重试。", "The request did not finish. Try again."),
    };

    private void MemberFiles_Click(object sender, RoutedEventArgs e) =>
        new LinkFilesWindow { Owner = Window.GetWindow(this) }.ShowDialog();

    private void MemberNetwork_Click(object sender, RoutedEventArgs e) =>
        new ConnectionTestWindow { Owner = Window.GetWindow(this) }.ShowDialog();

    private void SwitchRelay_Click(object sender, RoutedEventArgs e)
    {
        if (!MemberCanAct || !MemberIsSignedIn) return;
        new RelayNodesWindow { Owner = Window.GetWindow(this) }.ShowDialog();
        nextRelayRefresh = default;
    }

    private async void RelayDirect_Click(object sender, RoutedEventArgs e) => await RunMemberActionAsync(new("relayDirectFix"));

    private async Task RefreshMemberRelayAsync(string? id)
    {
        try
        {
            var reply = await LinkProtocol.CallAsync(new("relayNodes"));
            if (Tabs.SelectedItem == Member && MemberIsSignedIn && memberStatus?.MemberId == id &&
                memberStatus?.MemberState == "LINKED" && reply.Ok)
            {
                var route = RelayNodesWindow.Connected(reply.Data);
                var connectedIds = RelayNodesWindow.ConnectedIds(reply.Data);
                MemberRelayInfo.Tag = route is null ? null : RelayNodesWindow.NodeLabel(route);
                if (connectedIds.Length > 0)
                {
                    await RelayMeasurements.LoadAsync();
                    if (Tabs.SelectedItem != Member || !MemberIsSignedIn || memberStatus?.MemberId != id ||
                        memberStatus?.MemberState != "LINKED") return;
                    memberRelayLatency = RelayMeasurements.BestConnected(connectedIds);
                }
                else memberRelayLatency = null;
                RenderMembership();
            }
        }
        catch (Exception error) when (IsUnavailable(error)) { }
    }

    private static Visibility VisibilityOf(bool visible) => visible ? Visibility.Visible : Visibility.Collapsed;

    private static void SetMemberMessage(TextBlock target, string? message)
    {
        target.Text = message ?? "";
        target.Visibility = VisibilityOf(target.Text.Length > 0);
    }
}
