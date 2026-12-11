using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

/// Owns the member relay link state — the in-process connector inside the
/// device gateway (spec §10.1). The supervisor polls the owner API's
/// member-session surface: `POST member-session/login` starts the
/// device-code flow, `POST member-session/poll` drives it, `GET
/// member-session` reports the relay lane and route for invitation
/// injection, `DELETE member-session` signs out.
internal sealed class ConnectorSupervisor : IDisposable
{
    internal enum Phase { Off, Starting, Linking, Ready, Failed }

    internal sealed record Snapshot(Phase Phase, string? Detail, RelayRoute? Route,
        string? UserCode, string? Qr, bool PackagePresent, bool SignedIn = false,
        bool EmailPending = false, bool Working = false, string? MemberId = null,
        DateTimeOffset? ResendAt = null);

    private readonly string memberOrigin;
    private readonly Func<HttpMethod, string, object?, CancellationToken, Task<JsonNode?>> owner;
    private readonly UpdateActivity updateActivity;
    private readonly SemaphoreSlim signal = new(0);
    private readonly object gate = new();

    private Phase phase = Phase.Off;
    private string? detail;
    private RelayRoute? route;
    private string? userCode;
    private string? qr;
    private string? linkId;
    private bool wantLink;
    private bool wantLogout;
    private string? wantEmail;
    private bool emailPending;
    private DateTimeOffset? resendAt;
    private string? pendingConfirm;
    private bool packagePresent;
    private bool signedIn;
    private string? memberId;
    private Task? loop;
    private bool disposed;

    internal ConnectorSupervisor(string memberOrigin,
        Func<HttpMethod, string, object?, CancellationToken, Task<JsonNode?>> owner,
        UpdateActivity updateActivity)
    {
        this.memberOrigin = memberOrigin;
        this.owner = owner;
        this.updateActivity = updateActivity;
    }

    /// The built-in connector exists whenever the gateway answers the
    /// member-session route — absent on older gateway builds.
    internal bool PackagePresent => packagePresent;

    internal bool LoginPending
    {
        get { lock (gate) return wantLink || wantEmail is not null || linkId is not null || wantLogout || MemberCredentials.LogoutPending; }
    }

    internal Task RunAsync(CancellationToken cancellation) =>
        loop = MonitorAsync(cancellation);

    internal void RequestLogin()
    {
        lock (gate)
        {
            wantLink = true;
            wantEmail = null;
            if (phase == Phase.Failed) phase = Phase.Off;
            detail = null;
        }
        Kick();
    }

    internal bool RequestEmailLogin(string email)
    {
        lock (gate)
        {
            if (emailPending && resendAt > DateTimeOffset.UtcNow) return false;
            wantEmail = email;
            wantLink = false;
            linkId = null;
            emailPending = false;
            pendingConfirm = null;
            userCode = null;
            qr = null;
            phase = Phase.Off;
            detail = null;
        }
        Kick();
        return true;
    }

    internal void RequestEmailConfirm(string code)
    {
        lock (gate)
        {
            if (!emailPending) return;
            pendingConfirm = code;
            detail = null;
        }
        Kick();
    }

    internal void RequestCancel()
    {
        lock (gate)
        {
            // The outstanding device code simply expires at the center; the
            // poll stops driving it locally.
            wantLink = false;
            wantEmail = null;
            linkId = null;
            emailPending = false;
            pendingConfirm = null;
            userCode = null;
            qr = null;
            phase = Phase.Off;
            detail = null;
        }
        Kick();
    }

    internal void RequestLogout()
    {
        lock (gate)
        {
            MemberCredentials.BeginLogout();
            wantLink = false;
            wantLogout = true;
            wantEmail = null;
            linkId = null;
            emailPending = false;
            pendingConfirm = null;
            phase = Phase.Off;
            route = null;
            signedIn = false;
            memberId = null;
            userCode = null;
            qr = null;
            detail = null;
        }
        Kick();
    }

    internal Snapshot GetSnapshot()
    {
        lock (gate)
        {
            if (MemberCredentials.LogoutPending || wantLogout)
                return new(Phase.Off, null, null, null, null, packagePresent, Working: true);
            var working = wantEmail is not null || wantLink && linkId is null || pendingConfirm is not null;
            return new(phase, detail, route, userCode, qr, packagePresent, signedIn, emailPending, working, memberId,
                emailPending ? resendAt : null);
        }
    }

    private async Task MonitorAsync(CancellationToken cancellation)
    {
        while (!cancellation.IsCancellationRequested)
        {
            try
            {
                using var activity = updateActivity.Enter();
                if (activity is not null) await EvaluateAsync(cancellation);
            }
            catch (OperationCanceledException) when (cancellation.IsCancellationRequested) { break; }
            catch (Exception) { }
            try { await signal.WaitAsync(TimeSpan.FromMilliseconds(1500), cancellation); }
            catch (OperationCanceledException) when (cancellation.IsCancellationRequested) { break; }
        }
    }

    private void Kick()
    {
        try { signal.Release(); } catch (SemaphoreFullException) { }
    }

    private async Task EvaluateAsync(CancellationToken cancellation)
    {
        bool logout;
        lock (gate) logout = wantLogout;
        if (logout || MemberCredentials.LogoutPending)
        {
            // Remote revoke + local session removal live in the gateway;
            // the env-file fence and grant marker are the legacy half. A
            // failed DELETE keeps wantLogout so the next tick retries —
            // dropping it would orphan a still-signed-in member session.
            try { await owner(HttpMethod.Delete, "member-session", null, cancellation); }
            catch (Exception error) when (error is HttpRequestException or IOException or JsonException)
            {
                // An old gateway without the member-session route has no
                // remote session to revoke — complete the local cleanup.
                if (error is not HttpRequestException http || !Missing(http)) return;
            }
            lock (gate) wantLogout = false;
            MemberCredentials.CompleteLogout();
            return;
        }

        JsonNode? status;
        try { status = await owner(HttpMethod.Get, "member-session", null, cancellation); }
        catch (Exception error) when (error is HttpRequestException or IOException or JsonException)
        {
            lock (gate)
            {
                // A gateway without the member-session surface has no
                // built-in connector; everything else is transient.
                if (error is HttpRequestException http && Missing(http))
                {
                    packagePresent = false;
                    phase = Phase.Off;
                    route = null;
                    userCode = null;
                    qr = null;
                    detail = null;
                    signedIn = false;
                    memberId = null;
                }
            }
            return;
        }
        if (status is not JsonObject body) return;

        string? link = null;
        var needLogin = false;
        var needEmail = false;
        lock (gate)
        {
            packagePresent = true;
            var memberState = body["state"]?.GetValue<string>();
            signedIn = memberState == "signed_in";
            memberId = signedIn ? body["memberId"]?.GetValue<string>() : null;
            if (memberState == "signed_in")
            {
                wantLink = false;
                wantEmail = null;
                linkId = null;
                emailPending = false;
                pendingConfirm = null;
                userCode = null;
                qr = null;
                var relay = body["relay"] as JsonObject;
                var relayState = relay?["state"]?.GetValue<string>();
                // A route only exists while the lane reports LINKED — a
                // stale one must not reach invitation injection on ERROR.
                route = relayState == "LINKED" && relay?["route"] is JsonObject parsed
                    ? ParseRoute(parsed) : null;
                phase = relayState switch
                {
                    "LINKED" when route is not null => Phase.Ready,
                    "ERROR" => Phase.Failed,
                    _ => Phase.Starting,
                };
                detail = phase == Phase.Failed
                    ? relay?["detail"]?.GetValue<string>() ?? "会员连接失败" : null;
            }
            else if (linkId is null)
            {
                // signed_out/expired/pending without an in-flight link of
                // ours — an expired session may still be re-enrolled.
                route = null;
                if (wantEmail is not null) needEmail = true;
                else if (wantLink) needLogin = true;
                else
                {
                    if (phase != Phase.Off) detail = memberState == "expired" ? "会员登录已过期，请重新登录" : null;
                    phase = Phase.Off;
                    userCode = null;
                    qr = null;
                }
            }
            link = linkId;
        }

        if (needLogin)
        {
            JsonNode? begin;
            try
            {
                begin = await owner(HttpMethod.Post, "member-session/login",
                    new { origin = memberOrigin }, cancellation);
            }
            catch (Exception error) when (error is HttpRequestException or IOException or JsonException
                || error is OperationCanceledException && !cancellation.IsCancellationRequested)
            {
                begin = null;
            }
            if (begin is not JsonObject device
                || device["id"]?.GetValue<string>() is not { Length: > 0 } id
                || device["verificationUrl"]?.GetValue<string>() is not { Length: > 0 } url
                || device["userCode"]?.GetValue<string>() is not { Length: > 0 } code
                || !Uri.TryCreate(url, UriKind.Absolute, out var target)
                || target.Scheme != "https")
            {
                lock (gate)
                {
                    if (!wantLink) return;
                    wantLink = false;
                    detail = "会员登录暂不可用";
                }
                return;
            }
            // qrToken is optional (older centers omit it). When present the
            // desktop renders a Control-scannable claim code bound to the
            // verified verification origin — never an unvalidated host.
            string? qrClaim = null;
            if (device["qrToken"]?.GetValue<string>() is { Length: > 0 } qrToken)
                qrClaim = target.GetLeftPart(UriPartial.Path) + "?qrToken=" + Uri.EscapeDataString(qrToken);
            lock (gate)
            {
                if (!wantLink || linkId is not null || disposed) return;
                linkId = id;
                userCode = code;
                qr = qrClaim;
                phase = Phase.Linking;
                detail = null;
            }
            link = id;
        }

        if (needEmail)
        {
            string? email;
            lock (gate) email = wantEmail;
            if (email is null) return;
            JsonNode? begin;
            try
            {
                begin = await owner(HttpMethod.Post, "member-session/email-code",
                    new { origin = memberOrigin, email, lang = System.Globalization.CultureInfo.CurrentCulture.Name }, cancellation);
            }
            catch (Exception error) when (error is HttpRequestException or IOException or JsonException
                || error is OperationCanceledException && !cancellation.IsCancellationRequested)
            {
                lock (gate)
                {
                    if (wantEmail == email)
                    {
                        wantEmail = null;
                        detail = EmailErrorText(error) ?? "验证码发送失败，请稍后重试";
                    }
                }
                return;
            }
            if (begin is not JsonObject grant || grant["id"]?.GetValue<string>() is not { Length: > 0 } emailId)
            {
                lock (gate)
                {
                    if (wantEmail != email) return;
                    wantEmail = null;
                    detail = "验证码发送失败，请稍后重试";
                }
                return;
            }
            lock (gate)
            {
                if (wantEmail != email || linkId is not null || disposed) return;
                wantEmail = null;
                linkId = emailId;
                emailPending = true;
                resendAt = DateTimeOffset.UtcNow.AddSeconds(grant["resendAfter"]?.GetValue<int>() ?? 0);
                userCode = null;
                qr = null;
                phase = Phase.Linking;
                detail = null;
            }
            link = emailId;
        }

        bool awaitingEmail;
        string? confirmCode = null;
        lock (gate)
        {
            awaitingEmail = emailPending;
            if (awaitingEmail) confirmCode = pendingConfirm;
        }
        if (awaitingEmail)
        {
            // The email grant rejects device polls until the code is confirmed;
            // confirm performs the token exchange server-side.
            if (link is null || confirmCode is not { Length: > 0 }) return;
            JsonNode? confirmed;
            try
            {
                confirmed = await owner(HttpMethod.Post, "member-session/email-confirm",
                    new { id = link, code = confirmCode }, cancellation);
            }
            catch (Exception error) when (error is HttpRequestException or IOException or JsonException
                || error is OperationCanceledException && !cancellation.IsCancellationRequested)
            {
                lock (gate)
                {
                    if (linkId == link)
                    {
                        pendingConfirm = null;
                        detail = EmailErrorText(error) ?? "验证码错误或已过期";
                    }
                }
                return;
            }
            lock (gate)
            {
                if (linkId != link) return;
                pendingConfirm = null;
                if (confirmed?["state"]?.GetValue<string>() == "signed_in")
                {
                    signedIn = true;
                    linkId = null;
                    emailPending = false;
                    userCode = null;
                    qr = null;
                    phase = Phase.Starting;
                    detail = null;
                }
                else detail = "验证未完成，请重试";
            }
            return;
        }

        if (link is null) return;
        JsonNode? polled;
        try
        {
            polled = await owner(HttpMethod.Post, "member-session/poll", new { id = link }, cancellation);
        }
        catch (Exception error) when (error is HttpRequestException or IOException or JsonException)
        {
            // A stale poll id (gateway restart mid-link) is dropped so the
            // next tick can begin a fresh device request.
            if (error is HttpRequestException http
                && http.Message.Contains("MEMBER_ENROLLMENT_CHANGED", StringComparison.Ordinal))
            {
                lock (gate)
                {
                    if (linkId == link) { linkId = null; userCode = null; qr = null; }
                }
            }
            return;
        }
        lock (gate)
        {
            if (linkId != link) return;
            switch (polled?["state"]?.GetValue<string>())
            {
                case "signed_in":
                    signedIn = true;
                    linkId = null;
                    wantLink = false;
                    userCode = null;
                    qr = null;
                    phase = Phase.Starting;
                    detail = null;
                    break;
                case "denied":
                case "expired":
                    linkId = null;
                    wantLink = false;
                    userCode = null;
                    qr = null;
                    phase = Phase.Off;
                    detail = "会员授权未完成或已过期";
                    break;
                default:
                    phase = Phase.Linking;
                    break;
            }
        }
    }

    private static string? EmailErrorText(Exception error) => error switch
    {
        HttpRequestException http when http.Message.Contains("ACCOUNT_NOT_FOUND", StringComparison.Ordinal) => "该邮箱未注册会员",
        HttpRequestException http when http.Message.Contains("ACCOUNT_DISABLED", StringComparison.Ordinal) => "账号已被停用",
        HttpRequestException http when http.Message.Contains("ENTITLEMENT_REQUIRED", StringComparison.Ordinal) => "需开通会员后才能连接",
        HttpRequestException http when http.Message.Contains("DEVICE_LIMIT", StringComparison.Ordinal) => "设备数量已达上限",
        HttpRequestException http when http.Message.Contains("SERVICE_BUSY", StringComparison.Ordinal) => "操作太频繁，请稍后再试",
        HttpRequestException http when http.Message.Contains("NOT_FOUND", StringComparison.Ordinal) => "验证码已过期，请重新发送",
        HttpRequestException http when http.Message.Contains("VALIDATION", StringComparison.Ordinal) => "请输入正确的邮箱或验证码",
        _ => null,
    };

    private static bool Missing(HttpRequestException error) =>
        error.Message.Contains("404", StringComparison.Ordinal)
        || error.Message.Contains("NOT_FOUND", StringComparison.Ordinal)
        || error.Message.Contains("OPERATION_NOT_ALLOWED", StringComparison.Ordinal);

    private static RelayRoute? ParseRoute(JsonObject relay)
    {
        string Text(string key) => relay[key]?.GetValue<string>() ?? "";
        var parsed = new RelayRoute(Text("serviceId"), Text("assignmentId"), Text("memberOrigin"),
            Text("personalHostId"), Text("storeId"), Text("certificateSha256"));
        return parsed is { ServiceId.Length: > 0, AssignmentId.Length: > 0,
            MemberOrigin.Length: > 0, PersonalHostId.Length: > 0,
            StoreId.Length: > 0, CertificateSha256.Length: 64 } ? parsed : null;
    }

    public void Dispose()
    {
        lock (gate) disposed = true;
        MemberCredentials.Collect();
        try { loop?.Wait(TimeSpan.FromSeconds(2)); } catch (Exception) { }
    }
}
