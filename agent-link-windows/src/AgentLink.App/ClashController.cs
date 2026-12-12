using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;
using static AgentLink.ConnectionProbe;
using static AgentLink.ClashProfile;

namespace AgentLink;

internal sealed class ClashController : IDisposable
{
    private readonly HttpClient http;
    private readonly string runtimePath;
    private readonly ClashClient client;
    internal bool Tun { get; private set; }
    internal bool HandlesProxy { get; private set; }
    internal ClashController(ClashClient client)
    {
        this.client = client;
        runtimePath = client.Paths().Runtime;
        var handler = new SocketsHttpHandler { UseProxy = false, AllowAutoRedirect = false, UseCookies = false };
        Uri address;
        string? key = null;
        if (client.Kind == ClashKind.Party)
        {
            // Party 2.0 gives its core a per-session pipe, even with the HTTP
            // controller disabled. No TCP fallback or controller secret.
            handler.ConnectCallback = (_, token) => client.ConnectPartyAsync(token);
            address = new Uri("http://localhost/");
        }
        else
        {
            var config = Map(Read(Path.Combine(client.DirectoryPath, "config.yaml")));
            var endpoint = Scalar(config, "external-controller");
            if (endpoint == null || !IPEndPoint.TryParse(endpoint, out var ep) ||
                !ep.Address.Equals(IPAddress.Loopback) || ep.Port == 0) throw new InvalidDataException();
            address = new Uri($"http://{ep}/");
            key = Scalar(config, "secret");
        }
        http = new HttpClient(handler)
        {
            BaseAddress = address, Timeout = TimeSpan.FromSeconds(5),
            MaxResponseContentBufferSize = 8 * 1024 * 1024
        };
        if (!string.IsNullOrEmpty(key)) http.DefaultRequestHeaders.Authorization = new("Bearer", key);
    }

    private async Task<JsonElement> Get(string route, CancellationToken token)
    {
        var body = await http.GetByteArrayAsync(route, token);
        return JsonSerializer.Deserialize<JsonElement>(body);
    }

    internal async Task CheckAsync(string runtime, CancellationToken token)
    {
        var config = Map(runtime);
        var live = await Get("configs", token);
        if (live.GetProperty("mode").GetString() != "rule" || Scalar(config, "mode") != "rule" ||
            (client.Kind == ClashKind.Verge && Scalar(config, "external-controller") != http.BaseAddress!.Authority))
            throw new InvalidDataException();
        Tun = live.GetProperty("tun").GetProperty("enable").GetBoolean();
        var fileTun = config.Children.TryGetValue("tun", out var t) && t is YamlDotNet.RepresentationModel.YamlMappingNode tun
            ? Scalar(tun, "enable") : null;
        if (!bool.TryParse(fileTun ?? "false", out var expected) || expected != Tun) throw new InvalidDataException();
        HandlesProxy = !Tun && Enum.GetValues<Site>().All(s =>
            MatchesProxy(ProxyFor(Endpoint(s), HttpClient.DefaultProxy), live));
        var rules = (await Get("rules", token)).GetProperty("rules");
        if (!SameRules(Values(config, "rules"), rules)) throw new InvalidDataException();
    }

    internal static bool MatchesProxy(Uri? address, JsonElement live) =>
        address is { IsLoopback: true, Scheme: "http" } && new[] { "mixed-port", "port" }.Any(k =>
            live.TryGetProperty(k, out var value) && value.TryGetInt32(out int port) && port == address.Port);

    internal static bool SameRules(string[] file, JsonElement live)
    {
        if (file.Length != live.GetArrayLength()) return false;
        int i = 0;
        foreach (var rule in live.EnumerateArray())
        {
            var fields = file[i++].Split(',', StringSplitOptions.TrimEntries);
            var kind = fields[0].Replace("-", "").ToUpperInvariant();
            if (kind == "IPCIDR6") kind = "IPCIDR";
            int proxyIndex = kind == "MATCH" ? 1 : 2;
            if (fields.Length <= proxyIndex || !string.Equals(rule.GetProperty("type").GetString(), kind, StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(rule.GetProperty("payload").GetString(), kind == "MATCH" ? "" : fields[1], StringComparison.OrdinalIgnoreCase)
                || rule.GetProperty("proxy").GetString() != fields[proxyIndex]) return false;
        }
        return true;
    }

    // Pass the local, already verified runtime path, never the subscription
    // or configuration body. No controller reset, global mode change or proxy selection.
    internal async Task ReloadAsync(string runtime, CancellationToken token)
    {
        if (ClashClient.Running() != client || runtimePath != client.Paths().Runtime ||
            Read(runtimePath) != runtime) throw new IOException();
        using var result = await http.PutAsJsonAsync("configs?force=false", new { path = runtimePath }, token);
        result.EnsureSuccessStatusCode();
        await CheckAsync(runtime, token);
    }

    internal async Task<IPAddress> RealAddressAsync(Site site, CancellationToken token)
    {
        var response = await Get("dns/query?type=A&name=" + Endpoint(site).Host, token);
        if (response.TryGetProperty("Answer", out var answers) && answers.ValueKind == JsonValueKind.Array)
            foreach (var a in answers.EnumerateArray())
                if (a.GetProperty("type").GetInt32() == 1 &&
                    IPAddress.TryParse(a.GetProperty("data").GetString(), out var ip) && PublicIp(ip)) return ip;
        throw new SocketException((int)SocketError.HostNotFound);
    }

    internal static bool PublicIp(IPAddress ip) => ip.AddressFamily == AddressFamily.InterNetwork &&
        ip.GetAddressBytes() is not ([0 or 10 or 127 or >= 224, ..] or [169, 254, ..] or
            [100, >= 64 and <= 127, ..] or [172, >= 16 and <= 31, ..] or [192, 168, ..] or
            [192, 0, 0 or 2, _] or [198, 18 or 19, ..] or [198, 51, 100, _] or [203, 0, 113, _]);

    public void Dispose() => http.Dispose();
}

// Per-socket physical network comparison. The WSS host and TLS verification
// stay unchanged even when the system resolver returns a synthetic address.
internal static class PhysicalPath
{
    internal static async Task<Stream> ConnectAsync(Site site, CancellationToken token)
    {
        var tunnels = TunnelAddresses();
        var adapters = NetworkInterface.GetAllNetworkInterfaces()
            .Where(n => n.OperationalStatus == OperationalStatus.Up &&
                n.NetworkInterfaceType is NetworkInterfaceType.Ethernet or NetworkInterfaceType.Wireless80211)
            .Select(n => n.GetIPProperties())
            .Where(p => p.GatewayAddresses.Any(g => g.Address.AddressFamily == AddressFamily.InterNetwork) &&
                p.UnicastAddresses.Any(a => a.Address.AddressFamily == AddressFamily.InterNetwork &&
                    !tunnels.Contains(a.Address.MapToIPv6())))
            .ToList();
        if (adapters.Count != 1) throw new InvalidOperationException();
        var adapter = adapters[0];
        var index = adapter.GetIPv4Properties().Index;
        var endpoint = Endpoint(site);
        var ip = (await Dns.GetHostAddressesAsync(endpoint.Host, AddressFamily.InterNetwork, token))
            .FirstOrDefault(ClashController.PublicIp);
        if (ip == null)
        {
            var client = ClashClient.Running() ?? throw new SocketException((int)SocketError.HostNotFound);
            using var controller = new ClashController(client);
            ip = await controller.RealAddressAsync(site, token);
        }
        var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
        try
        {
            const SocketOptionName ipUnicastIf = (SocketOptionName)31;
            socket.SetSocketOption(SocketOptionLevel.IP, ipUnicastIf, IPAddress.HostToNetworkOrder(index));
            await socket.ConnectAsync(ip, endpoint.Port, token);
            if (socket.LocalEndPoint is not IPEndPoint source ||
                !adapter.UnicastAddresses.Any(a => a.Address.Equals(source.Address))) throw new InvalidOperationException();
            return new NetworkStream(socket, ownsSocket: true);
        }
        catch { socket.Dispose(); throw; }
    }
}
