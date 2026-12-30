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

// Only public relay catalog endpoints. Never send the desktop's member session,
// proxy credentials, device identity or invitations to diagnostic endpoints.
internal sealed record ProbeNode
{
    internal ProbeNode(string id, string code, Uri endpoint)
    {
        if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(code) || endpoint == null ||
            !string.Equals(endpoint.Scheme, "wss", StringComparison.OrdinalIgnoreCase) ||
            string.IsNullOrEmpty(endpoint.Host) || endpoint.UserInfo.Length != 0 ||
            !string.IsNullOrEmpty(endpoint.Query) || !string.IsNullOrEmpty(endpoint.Fragment))
            throw new ArgumentException("Invalid relay node.");
        Id = id.Trim();
        Code = code.Trim();
        Endpoint = endpoint;
    }

    internal string Id { get; }
    internal string Code { get; }
    internal Uri Endpoint { get; }
    internal Uri ProbeUri => new(Endpoint.GetLeftPart(UriPartial.Authority) + "/relay/v1/sessions");
    internal IPAddress? Address => IPAddress.TryParse(Host, out var ip) ? ip : null;
    internal bool IsIp => Address != null;
    internal int Port => ProbeUri.Port > 0 ? ProbeUri.Port : 443;
    internal string Host => Endpoint.HostNameType == UriHostNameType.IPv6
        ? Endpoint.Host.Trim('[', ']') : Endpoint.Host;
    internal string Cidr
    {
        get
        {
            var ip = Address;
            return ip == null ? Host : $"{ip}/{(ip.AddressFamily == AddressFamily.InterNetwork ? 32 : 128)}";
        }
    }
    internal string Rule
    {
        get
        {
            var ip = Address;
            return ip == null ? $"DOMAIN,{Host},DIRECT" :
                $"{(ip.AddressFamily == AddressFamily.InterNetwork ? "IP-CIDR" : "IP-CIDR6")},{Cidr},DIRECT,no-resolve";
        }
    }
    internal string EndpointKey => ProbeUri.AbsoluteUri;
    internal bool Matches(ProbeNode other) => Id == other.Id && Endpoint == other.Endpoint;

    internal static bool TryCreate(string? id, string? code, string? endpoint, out ProbeNode? node)
    {
        node = null;
        if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(endpoint) ||
            !Uri.TryCreate(endpoint, UriKind.Absolute, out var uri) ||
            !string.Equals(uri.Scheme, "wss", StringComparison.OrdinalIgnoreCase) ||
            string.IsNullOrEmpty(uri.Host) || uri.UserInfo.Length != 0 ||
            !string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment)) return false;
        try { node = new ProbeNode(id, string.IsNullOrWhiteSpace(code) ? id : code, uri); }
        catch (ArgumentException) { return false; }
        return true;
    }

    // The first Windows diagnostic release used these two fixed public endpoints.
    internal static readonly ProbeNode LegacyRelay =
        new("t-hk-01", "t-hk-01", new("wss://stg-relay-hk.steercrew.com:9443/relay/v1"));
    internal static readonly ProbeNode LegacyService =
        new("c-de-01", "c-de-01", new("wss://stg-api.steercrew.com/relay/v1"));
    internal static ProbeNode Legacy(ConnectionProbe.Site site) =>
        site == ConnectionProbe.Site.Relay ? LegacyRelay : LegacyService;
}

internal sealed record Catalog(ProbeNode[] Nodes, Uri Api, string? ActiveId, string? ConnectedId);

internal static class ConnectionProbe
{
    // Numeric values are persisted in existing VPN rule backups; new backups
    // store node metadata, and old backups are migrated through Legacy().
    internal enum Site { Relay = 0, Service = 1 }
    internal enum Route { Default, Physical, Proxy }
    internal enum ProbeGroup { Current, Comparison }
    internal enum Failure { None, Dns, Tcp, Tls, Timeout, Upgrade, Protocol, Network, NoProxy, NoAdapter, NoPublicAddress }
    internal record Result(ProbeNode Node, Route Path, Failure Error, int? ConnectMs = null,
        int[]? Samples = null, bool Tunnel = false, bool? ObservedDirect = null, bool Connected = true)
    {
        // A socket entering a TUN may still exit directly under a domain rule.
        internal bool? Direct => Path switch
        {
            Route.Physical => true,
            Route.Proxy => ObservedDirect ?? false,
            _ => ObservedDirect ?? (Connected && !Tunnel ? true : null)
        };
        internal Route? DefaultRoute => Path != Route.Default ? null : Direct switch
        {
            true => Route.Physical,
            false => Route.Proxy,
            null => null
        };
        internal int? Median => Samples is { Length: 3 } && Error == Failure.None
            ? Samples.Order().ElementAt(1) : null;
    }

    internal static readonly Uri Api = new("https://api.steercrew.com/api/daily/v1/readyz");

    internal static bool IsServiceNode(ProbeNode node) =>
        string.Equals(node.Endpoint.Host, Api.Host, StringComparison.OrdinalIgnoreCase);

    internal static Result? Preferred(IEnumerable<Result> results) =>
        results.Where(r => r.Path == Route.Default && r.Median.HasValue)
            .OrderBy(r => r.Median).ThenBy(r => r.ConnectMs).FirstOrDefault();

    // Avoid steering a user to another node based on a few milliseconds of jitter.
    internal static bool Similar(int first, int second) =>
        Math.Abs(first - second) <= Math.Max(10, Math.Min(first, second) / 10);

    // Use the HTTPS proxy selection for a secure WebSocket. Never measure
    // the default path twice when the system bypasses this particular host.
    internal static Uri? ProxyFor(Uri endpoint, IWebProxy proxy)
    {
        var port = endpoint.Port > 0 ? endpoint.Port : 443;
        var host = endpoint.HostNameType == UriHostNameType.IPv6 ? endpoint.Host.Trim('[', ']') : endpoint.Host;
        var https = new UriBuilder("https", host, port).Uri;
        if (proxy.IsBypassed(https)) return null;
        var selected = proxy.GetProxy(https);
        return selected is null || selected == https || selected.UserInfo.Length != 0 ? null : selected;
    }

    // The initial refresh never forces an interface or tries a system proxy.
    // The explicit comparison has exactly two independent probes per node.
    internal static (ProbeNode Node, Route Path)[] Targets(ProbeGroup group, IReadOnlyList<ProbeNode> nodes)
    {
        Route[] paths = group switch
        {
            ProbeGroup.Current => [Route.Default],
            ProbeGroup.Comparison => [Route.Physical, Route.Proxy],
            _ => throw new ArgumentOutOfRangeException(nameof(group))
        };
        return (from node in nodes from path in paths select (node, path)).ToArray();
    }

    internal static bool MarkDefault(Result? current, Result compared) =>
        current?.Node.Matches(compared.Node) == true && current.DefaultRoute == compared.Path &&
        compared.Error == Failure.None && compared.Direct == current.Direct;

    internal static async Task<Catalog> LoadCatalogAsync(CancellationToken cancel)
    {
        var status = await CallWithRetryAsync(new LinkRequest("status"), cancel);
        string? origin = null;
        if (status.Ok && status.Data is { } statusData)
        {
            try { origin = statusData.Deserialize<LinkStatus>(LinkProtocol.Json)?.MemberServiceOrigin; }
            catch (JsonException) { }
        }
        var relay = await CallWithRetryAsync(new LinkRequest("relayNodes"), cancel);
        if (!relay.Ok || relay.Data is not { } data)
            throw new InvalidDataException(relay.Error ?? "Relay catalog unavailable.");
        using var document = JsonDocument.Parse(data.ToJsonString());
        return ParseCatalog(document.RootElement, origin);
    }

    private static async Task<LinkReply> CallWithRetryAsync(LinkRequest request, CancellationToken cancel)
    {
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                var reply = await LinkProtocol.CallAsync(request, cancel);
                if (reply.Ok || attempt >= 1) return reply;
            }
            catch (OperationCanceledException) when (cancel.IsCancellationRequested) { throw; }
            catch (Exception e) when (attempt == 0 && e is IOException or TimeoutException or OperationCanceledException) { }
            await Task.Delay(150, cancel);
        }
    }

    internal static Catalog ParseCatalog(JsonElement data, string? serviceOrigin = null)
    {
        JsonElement array;
        if (data.ValueKind == JsonValueKind.Array) array = data;
        else if (data.ValueKind == JsonValueKind.Object && data.TryGetProperty("nodes", out var nodesElement) &&
            nodesElement.ValueKind == JsonValueKind.Array) array = nodesElement;
        else throw new InvalidDataException("Relay catalog is invalid.");

        var nodes = new List<ProbeNode>();
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var endpoints = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in array.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object) continue;
            var id = Text(item, "nodeId");
            var endpoint = Text(item, "endpoint");
            var code = Text(item, "code");
            if (!ProbeNode.TryCreate(id, code, endpoint, out var node)) continue;
            if (!ids.Add(node!.Id) || !endpoints.Add(node.EndpointKey)) continue;
            nodes.Add(node);
        }
        string? active = null;
        if (data.ValueKind == JsonValueKind.Object && data.TryGetProperty("activeNode", out var activeElement) &&
            activeElement.ValueKind == JsonValueKind.Object) active = Text(activeElement, "nodeId");
        string? connected = data.ValueKind == JsonValueKind.Object
            ? Text(data, "connectedNodeId") ?? active : active;
        return new Catalog(nodes.ToArray(), ReadyUri(serviceOrigin), active, connected);
    }

    private static string? Text(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString() : null;

    internal static Uri ReadyUri(string? serviceOrigin)
    {
        if (!string.IsNullOrWhiteSpace(serviceOrigin) &&
            Uri.TryCreate(serviceOrigin.Trim(), UriKind.Absolute, out var origin) &&
            origin.Scheme is "https" or "http" && origin.UserInfo.Length == 0 &&
            string.IsNullOrEmpty(origin.Query) && string.IsNullOrEmpty(origin.Fragment))
            return new Uri(origin.GetLeftPart(UriPartial.Authority) + "/api/daily/v1/readyz");
        return Api;
    }

    internal static async Task<Result> MeasureAsync(ProbeNode node, Route path, CancellationToken cancel)
    {
        var viaProxy = path == Route.Proxy;
        var target = node.ProbeUri;
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        limit.CancelAfter(TimeSpan.FromSeconds(8));
        var token = limit.Token;
        int? connect = null;
        bool tunnel = false;
        IPEndPoint? source = null;
        bool? direct = null;
        var values = new List<int>(3);
        Result Done(Failure error) => new(node, path, error, connect, values.ToArray(), tunnel, direct, source != null || path == Route.Physical);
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
                handler.ConnectCallback = (_, token) => new ValueTask<Stream>(PhysicalPath.ConnectAsync(node, token));
            else
            {
                var tunnels = TunnelAddresses();
                handler.ConnectCallback = async (ctx, ct) =>
                {
                    var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                    try
                    {
                        await socket.ConnectAsync(ctx.DnsEndPoint, ct);
                        source = socket.LocalEndPoint as IPEndPoint;
                        if (!viaProxy && source != null) tunnel = tunnels.Contains(source.Address.MapToIPv6());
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
            var exit = source != null && (tunnel || viaProxy)
                ? ClashController.IsDirectAsync(node, source, token) : null;
            await PingAsync(ws, values, token);
            if (exit != null) direct = await exit;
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

    internal static Task<bool> ReadyAsync(CancellationToken cancel) => ReadyAsync(Api, cancel);

    internal static async Task<bool> ReadyAsync(Uri api, CancellationToken cancel)
    {
        using var http = new HttpClient(new SocketsHttpHandler
            { UseProxy = false, AllowAutoRedirect = false, UseCookies = false })
            { Timeout = TimeSpan.FromSeconds(8), MaxResponseContentBufferSize = 32768 };
        try
        {
            using var res = await http.GetAsync(api, cancel);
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
