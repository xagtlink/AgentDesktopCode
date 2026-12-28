using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.RegularExpressions;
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
        if (client.Kind != ClashKind.Verge)
        {
            // Party and Sparkle expose a local pipe even with HTTP disabled.
            handler.ConnectCallback = (_, token) => client.ConnectCoreAsync(token);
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
        var mode = Scalar(config, "mode") ?? (client.Kind == ClashKind.Sparkle ? "rule" : null);
        if (live.GetProperty("mode").GetString() != mode ||
            (mode != "rule" && !(client.Kind == ClashKind.Sparkle && mode == "global")) ||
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

    // Match only this open test socket. Never log, save or surface unrelated
    // connections. An unverified tunnel is not evidence of a proxy exit.
    internal static async Task<bool?> IsDirectAsync(Site site, IPEndPoint local, CancellationToken token)
    {
        using var lookup = CancellationTokenSource.CreateLinkedTokenSource(token);
        lookup.CancelAfter(TimeSpan.FromSeconds(1));
        try
        {
            var client = ClashClient.Running();
            if (client == null) return null;
            using var controller = new ClashController(client);
            var snapshot = await controller.Get("connections", lookup.Token);
            return MatchExit(snapshot.GetProperty("connections"), site, local);
        }
        catch (Exception) when (!token.IsCancellationRequested) { return null; }
    }

    internal static bool? MatchExit(JsonElement connections, Site site, IPEndPoint local)
    {
        var endpoint = Endpoint(site);
        bool? direct = null;
        foreach (var connection in connections.EnumerateArray())
        {
            if (!connection.TryGetProperty("metadata", out var meta) ||
                !meta.TryGetProperty("host", out var host) ||
                !endpoint.Host.Equals(host.GetString(), StringComparison.OrdinalIgnoreCase) ||
                !meta.TryGetProperty("network", out var net) || net.GetString() != "tcp" ||
                !meta.TryGetProperty("sourcePort", out var port) || port.ToString() != local.Port.ToString() ||
                !meta.TryGetProperty("sourceIP", out var ip) || !IPAddress.TryParse(ip.GetString(), out var source) ||
                !source.MapToIPv6().Equals(local.Address.MapToIPv6()) ||
                !meta.TryGetProperty("destinationPort", out var dest) || dest.ToString() != endpoint.Port.ToString())
                continue;
            if (direct.HasValue || !connection.TryGetProperty("chains", out var chain) ||
                chain.ValueKind != JsonValueKind.Array || chain.GetArrayLength() == 0) return null;
            if (chain.EnumerateArray().Any(c => c.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(c.GetString())))
                return null;
            direct = chain.EnumerateArray().Any(c => c.GetString() == "DIRECT");
        }
        return direct;
    }

    // Mihomo renders a binary AND expression with && and canonical field
    // names in /rules. Accept this exact shape only; keep its target exact.
    private static bool MatchesAnd(string rule, JsonElement live)
    {
        var match = Regex.Match(rule,
            @"\AAND,\(\(DST-PORT,([0-9]{1,5})\),\(NETWORK,(TCP|UDP)\)\),([^,]+)\z",
            RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
        if (!match.Success) return false;
        var payload = $"((DstPort,{match.Groups[1].Value}) && (Network,{match.Groups[2].Value}))";
        return string.Equals(live.GetProperty("type").GetString(), "AND", StringComparison.OrdinalIgnoreCase)
            && string.Equals(live.GetProperty("payload").GetString(), payload, StringComparison.OrdinalIgnoreCase)
            && live.GetProperty("proxy").GetString() == match.Groups[3].Value;
    }

    // Mihomo converts IDNs to ASCII when compiling domain rules. Compare
    // those payloads only. Rule order, rule kind and proxy still have to match.
    private static bool SamePayload(string kind, string file, string? live)
    {
        if (string.Equals(file, live, StringComparison.OrdinalIgnoreCase)) return true;
        if (kind is not ("DOMAIN" or "DOMAINSUFFIX") || file.All(char.IsAscii)) return false;
        try
        {
            var ascii = new System.Globalization.IdnMapping().GetAscii(file);
            return string.Equals(ascii, live, StringComparison.OrdinalIgnoreCase);
        }
        catch (ArgumentException) { return false; }
    }

    internal static bool SameRules(string[] file, JsonElement live)
    {
        if (file.Length != live.GetArrayLength()) return false;
        int i = 0;
        foreach (var rule in live.EnumerateArray())
        {
            var line = file[i++];
            if (line.StartsWith("AND,", StringComparison.OrdinalIgnoreCase))
            {
                if (!MatchesAnd(line, rule)) return false;
                continue;
            }
            var fields = line.Split(',', StringSplitOptions.TrimEntries);
            var kind = fields[0].Replace("-", "").ToUpperInvariant();
            if (kind == "IPCIDR6") kind = "IPCIDR";
            int proxyIndex = kind == "MATCH" ? 1 : 2;
            if (fields.Length <= proxyIndex || !string.Equals(rule.GetProperty("type").GetString(), kind, StringComparison.OrdinalIgnoreCase) ||
                !SamePayload(kind, kind == "MATCH" ? "" : fields[1], rule.GetProperty("payload").GetString())
                || rule.GetProperty("proxy").GetString() != fields[proxyIndex]) return false;
        }
        return true;
    }

    // Pass the local, already verified runtime path, never the subscription
    // or configuration body. Sparkle mode changes require explicit confirmation in the picker.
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
