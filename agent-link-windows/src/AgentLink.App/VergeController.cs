using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;
using static AgentLink.ConnectionProbe;
using static AgentLink.VergeProfile;

namespace AgentLink;

internal sealed class VergeController : IDisposable
{
    private readonly HttpClient http;
    private readonly string runtimePath;
    internal VergeController(string directory)
    {
        runtimePath = Path.Combine(directory, "clash-verge.yaml");
        var config = Map(Read(Path.Combine(directory, "config.yaml")));
        var address = Scalar(config, "external-controller");
        if (address == null || !IPEndPoint.TryParse(address, out var ep) || !ep.Address.Equals(IPAddress.Loopback) || ep.Port == 0)
            throw new InvalidDataException();
        http = new HttpClient(new SocketsHttpHandler { UseProxy = false, AllowAutoRedirect = false, UseCookies = false })
        {
            BaseAddress = new Uri($"http://{ep}/"), Timeout = TimeSpan.FromSeconds(5),
            MaxResponseContentBufferSize = 8 * 1024 * 1024
        };
        if (Scalar(config, "secret") is { Length: > 0 } key)
            http.DefaultRequestHeaders.Authorization = new("Bearer", key);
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
            Scalar(config, "external-controller") != http.BaseAddress!.Authority)
            throw new InvalidDataException();
        var rules = (await Get("rules", token)).GetProperty("rules");
        if (!SameRules(Values(config, "rules"), rules)) throw new InvalidDataException();
    }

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
        if (Read(runtimePath) != runtime) throw new IOException();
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
            .FirstOrDefault(VergeController.PublicIp);
        if (ip == null)
        {
            using var controller = new VergeController(Root);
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
