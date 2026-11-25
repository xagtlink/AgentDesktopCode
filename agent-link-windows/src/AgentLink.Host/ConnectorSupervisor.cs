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
        string? UserCode, string? Qr, bool PackagePresent);

    private readonly string memberOrigin;
    private readonly Func<HttpMethod, string, object?, CancellationToken, Task<JsonNode?>> owner;
    private readonly Action<Uri> openBrowser;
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
    private bool browserOpened;
    private bool packagePresent;
    private Task? loop;
    private bool disposed;

    internal ConnectorSupervisor(string memberOrigin,
        Func<HttpMethod, string, object?, CancellationToken, Task<JsonNode?>> owner,
        Action<Uri> openBrowser, UpdateActivity updateActivity)
    {
        this.memberOrigin = memberOrigin;
        this.owner = owner;
        this.openBrowser = openBrowser;
        this.updateActivity = updateActivity;
    }

    /// The built-in connector exists whenever the gateway answers the
    /// member-session route — absent on older gateway builds.
    internal bool PackagePresent => packagePresent;

    internal bool LoginPending
    {
        get { lock (gate) return wantLink || linkId is not null || wantLogout || MemberCredentials.LogoutPending; }
    }

    internal Task RunAsync(CancellationToken cancellation) =>
        loop = MonitorAsync(cancellation);

    internal void RequestLogin()
    {
        lock (gate)
        {
            wantLink = true;
            if (phase == Phase.Failed) phase = Phase.Off;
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
            linkId = null;
            browserOpened = false;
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
            linkId = null;
            browserOpened = false;
            phase = Phase.Off;
            route = null;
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
                return new(Phase.Off, null, null, null, null, packagePresent);
            return new(phase, detail, route, userCode, qr, packagePresent);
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
                }
            }
            return;
        }
        if (status is not JsonObject body) return;

        string? link = null;
        var needLogin = false;
        lock (gate)
        {
            packagePresent = true;
            var memberState = body["state"]?.GetValue<string>();
            if (memberState == "signed_in")
            {
                wantLink = false;
                linkId = null;
                browserOpened = false;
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
                if (wantLink) needLogin = true;
                else { phase = Phase.Off; userCode = null; qr = null; detail = null; }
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
            catch (Exception error) when (error is HttpRequestException or IOException or JsonException)
            {
                lock (gate) detail = "会员登录暂不可用";
                return;
            }
            if (begin is not JsonObject device
                || device["id"]?.GetValue<string>() is not { Length: > 0 } id
                || device["verificationUrl"]?.GetValue<string>() is not { Length: > 0 } url
                || device["userCode"]?.GetValue<string>() is not { Length: > 0 } code
                || !Uri.TryCreate(url, UriKind.Absolute, out var target)
                || target.Scheme != "https") return;
            // qrToken is optional (older centers omit it). When present the
            // desktop renders a Control-scannable claim code bound to the
            // verified verification origin — never an unvalidated host.
            string? qrClaim = null;
            if (device["qrToken"]?.GetValue<string>() is { Length: > 0 } qrToken)
                qrClaim = target.GetLeftPart(UriPartial.Path) + "?qrToken=" + Uri.EscapeDataString(qrToken);
            var first = false;
            lock (gate)
            {
                if (!wantLink || linkId is not null || disposed) return;
                linkId = id;
                userCode = code;
                qr = qrClaim;
                phase = Phase.Linking;
                detail = null;
                first = !browserOpened;
                browserOpened = true;
            }
            if (first)
            {
                try { openBrowser(target); } catch (Exception) { }
            }
            link = id;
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
                    linkId = null;
                    wantLink = false;
                    browserOpened = false;
                    userCode = null;
                    qr = null;
                    phase = Phase.Starting;
                    detail = null;
                    break;
                case "denied":
                case "expired":
                    linkId = null;
                    wantLink = false;
                    browserOpened = false;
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
