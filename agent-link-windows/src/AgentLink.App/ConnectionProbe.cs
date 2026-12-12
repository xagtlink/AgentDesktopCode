using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Authentication;
using System.Text.Json;

namespace AgentLink;

// Only public Beta endpoints. Never send the desktop's member session, proxy
// credentials, device identity or invitations to either diagnostic endpoint.
internal static class ConnectionProbe
{
    internal enum Site { HongKong, Germany }
    internal enum Route { Default, Physical, Proxy }
    internal enum Failure { None, Dns, Tcp, Tls, Timeout, Upgrade, Protocol, Network, NoProxy, NoAdapter, NoPublicAddress }
    internal record Result(Site Site, Route Path, Failure Error, int? ConnectMs = null,
        int[]? Samples = null, bool Tunnel = false)
    {
        internal int? Median => Samples is { Length: 3 } && Error == Failure.None
            ? Samples.Order().ElementAt(1) : null;
    }

    internal static readonly Uri Api = new("https://stg-api.steercrew.com/api/daily/v1/readyz");
    internal static Uri Endpoint(Site site) => site switch
    {
        Site.HongKong => new("wss://stg-relay-hk.steercrew.com:9443/relay/v1/sessions"),
        Site.Germany => new("wss://stg-api.steercrew.com/relay/v1/sessions"),
        _ => throw new ArgumentOutOfRangeException(nameof(site))
    };

    internal static Result? Preferred(IEnumerable<Result> results) =>
        results.Where(r => r.Path == Route.Default && r.Median.HasValue)
            .OrderBy(r => r.Median).ThenBy(r => r.ConnectMs).FirstOrDefault();

    // Avoid steering a user to another region based on a few milliseconds of jitter.
    internal static bool Similar(int first, int second) =>
        Math.Abs(first - second) <= Math.Max(10, Math.Min(first, second) / 10);

    // Use the HTTPS proxy selection for a secure WebSocket. Never measure
    // the default path twice when the system bypasses this particular host.
    internal static Uri? ProxyFor(Uri endpoint, IWebProxy proxy)
    {
        var https = new UriBuilder(endpoint) { Scheme = "https", Port = endpoint.Port }.Uri;
        if (proxy.IsBypassed(https)) return null;
        var selected = proxy.GetProxy(https);
        return selected is null || selected == https || selected.UserInfo.Length != 0 ? null : selected;
    }

    internal static async Task<Result> MeasureAsync(Site site, Route path, CancellationToken cancel)
    {
        var viaProxy = path == Route.Proxy;
        var target = Endpoint(site);
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        limit.CancelAfter(TimeSpan.FromSeconds(8));
        var token = limit.Token;
        int? connect = null;
        bool tunnel = false;
        var values = new List<int>(3);
        Result Done(Failure error) => new(site, path, error, connect, values.ToArray(), tunnel);
        try
        {
            var proxy = viaProxy ? ProxyFor(target, HttpClient.DefaultProxy) : null;
            if (viaProxy && proxy == null) return Done(Failure.NoProxy);
            using var handler = new SocketsHttpHandler
            {
                AllowAutoRedirect = false, UseCookies = false, UseProxy = viaProxy,
                Proxy = proxy == null ? null : new WebProxy(proxy)
            };
            // Report a TUN only when the socket's source belongs to one.
            // Disabling an HTTP proxy does not bypass the OS routing table.
            if (path == Route.Physical)
                handler.ConnectCallback = (_, token) => new ValueTask<Stream>(PhysicalPath.ConnectAsync(site, token));
            else if (!viaProxy)
            {
                var tunnels = TunnelAddresses();
                handler.ConnectCallback = async (ctx, ct) =>
                {
                    var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                    try
                    {
                        await socket.ConnectAsync(ctx.DnsEndPoint, ct);
                        if (socket.LocalEndPoint is IPEndPoint local)
                            tunnel = tunnels.Contains(local.Address.MapToIPv6());
                        return new NetworkStream(socket, ownsSocket: true);
                    }
                    catch { socket.Dispose(); throw; }
                };
            }
            using var invoker = new HttpMessageInvoker(handler, disposeHandler: false);
            using var ws = new ClientWebSocket();
            ws.Options.AddSubProtocol("service-relay-1");
            var watch = Stopwatch.StartNew();
            await ws.ConnectAsync(target, invoker, token);
            connect = (int)watch.ElapsedMilliseconds;
            if (ws.SubProtocol != "service-relay-1") return Done(Failure.Upgrade);
            limit.CancelAfter(TimeSpan.FromSeconds(5));
            await PingAsync(ws, values, token);
            return Done(Failure.None);
        }
        catch (OperationCanceledException) when (!cancel.IsCancellationRequested) { return Done(Failure.Timeout); }
        catch (Exception e) when (e is IOException or SocketException or WebSocketException or
            HttpRequestException or AuthenticationException or JsonException or InvalidDataException or
            InvalidOperationException or ArgumentException or NotSupportedException or YamlDotNet.Core.YamlException or KeyNotFoundException or
            UnauthorizedAccessException or TimeoutException or System.ComponentModel.Win32Exception)
        {
            cancel.ThrowIfCancellationRequested();
            var error = Classify(e);
            if (path == Route.Physical && e.GetBaseException() is InvalidOperationException) return Done(Failure.NoAdapter);
            return Done(path == Route.Physical && error == Failure.Dns ? Failure.NoPublicAddress : error);
        }
    }

    // Matches device-gateway's measureRelayLatency and the server's 3-frame
    // pre-auth probe. A WebSocket upgrade alone does not prove relay health.
    internal static async Task PingAsync(WebSocket ws, List<int> times, CancellationToken token)
    {
        var buffer = new byte[512];
        for (var i = 0; i < 3; i++)
        {
            var pingId = i.ToString(System.Globalization.CultureInfo.InvariantCulture);
            var payload = JsonSerializer.SerializeToUtf8Bytes(new { type = "PING", pingId });
            var watch = Stopwatch.StartNew();
            await ws.SendAsync(payload.AsMemory(), WebSocketMessageType.Text, true, token);
            var offset = 0;
            while (true)
            {
                var frame = await ws.ReceiveAsync(buffer.AsMemory(offset), token);
                if (frame.MessageType != WebSocketMessageType.Text) throw new InvalidDataException();
                offset += frame.Count;
                if (frame.EndOfMessage) break;
                if (offset == buffer.Length) throw new InvalidDataException();
            }
            int elapsed = (int)Math.Round(watch.Elapsed.TotalMilliseconds);
            using var json = JsonDocument.Parse(buffer.AsMemory(0, offset));
            var root = json.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("type", out var type)
                || type.ValueKind != JsonValueKind.String || type.GetString() != "PONG"
                || !root.TryGetProperty("pingId", out var id) || id.ValueKind != JsonValueKind.String
                || id.GetString() != pingId) throw new InvalidDataException();
            times.Add(elapsed);
        }
    }

    internal static Failure Classify(Exception error)
    {
        for (Exception? e = error; e != null; e = e.InnerException)
        {
            if (e is AuthenticationException or HttpRequestException { HttpRequestError: HttpRequestError.SecureConnectionError })
                return Failure.Tls;
            if (e is SocketException socket) return socket.SocketErrorCode switch
            {
                SocketError.HostNotFound or SocketError.NoData or SocketError.TryAgain => Failure.Dns,
                SocketError.TimedOut => Failure.Timeout,
                _ => Failure.Tcp
            };
            if (e is InvalidDataException or JsonException) return Failure.Protocol;
        }
        return error is WebSocketException ? Failure.Upgrade : Failure.Network;
    }

    internal static async Task<bool> ReadyAsync(CancellationToken cancel)
    {
        using var http = new HttpClient(new SocketsHttpHandler
            { UseProxy = false, AllowAutoRedirect = false, UseCookies = false })
            { Timeout = TimeSpan.FromSeconds(8), MaxResponseContentBufferSize = 32768 };
        try
        {
            using var res = await http.GetAsync(Api, cancel);
            if (res.StatusCode != HttpStatusCode.OK) return false;
            using var data = JsonDocument.Parse(await res.Content.ReadAsByteArrayAsync(cancel));
            return data.RootElement.ValueKind == JsonValueKind.Object &&
                data.RootElement.TryGetProperty("ready", out var ready) && ready.ValueKind == JsonValueKind.True;
        }
        catch (Exception e) when (e is HttpRequestException or IOException or JsonException or OperationCanceledException)
        {
            cancel.ThrowIfCancellationRequested();
            return false;
        }
    }

    internal static HashSet<IPAddress> TunnelAddresses() => NetworkInterface.GetAllNetworkInterfaces()
        .Where(n => n.OperationalStatus == OperationalStatus.Up &&
            (n.NetworkInterfaceType is NetworkInterfaceType.Tunnel or NetworkInterfaceType.Ppp ||
             new[] { "tunnel", "wintun", "wireguard", "mihomo", "clash", "openvpn", "tailscale" }
                 .Any(name => (n.Name + " " + n.Description).Contains(name, StringComparison.OrdinalIgnoreCase))))
        .SelectMany(n => n.GetIPProperties().UnicastAddresses)
        .Select(a => a.Address.MapToIPv6()).ToHashSet();
}
