using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;

namespace AgentLink;

internal enum TailState { Unavailable, Offline, Online, ExitNode }

internal record LocalConnection(bool Ready, bool Enabled, bool Lan, bool Tunnel, TailState Tail,
    bool TailListener, int ActiveDevices)
{
    internal static async Task<LocalConnection> ReadAsync(CancellationToken token)
    {
        var status = StatusAsync(token);
        var tail = await TailscaleAsync(token);
        var host = await status;
        bool lan = false, tailListener = false, tunnel = false;
        try
        {
            var tunnels = ConnectionProbe.TunnelAddresses();
            tunnel = tunnels.Any(a => !a.Equals(tail.Ip?.MapToIPv6()) && !a.IsIPv6LinkLocal &&
                a.IsIPv4MappedToIPv6);
            if (host is { Ready: true, Enabled: true } && Uri.TryCreate(host.Origin, UriKind.Absolute, out var origin))
            {
                var listeners = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners()
                    .Where(l => l.Port == origin.Port).Select(l => l.Address).ToArray();
                bool Bound(IPAddress ip) => listeners.Any(a => a.Equals(ip) || a.Equals(IPAddress.Any)
                    || a.Equals(IPAddress.IPv6Any));
                foreach (var nic in NetworkInterface.GetAllNetworkInterfaces().Where(n => n.OperationalStatus == OperationalStatus.Up))
                {
                    var props = nic.GetIPProperties();
                    foreach (var address in props.UnicastAddresses)
                    {
                        var ip = address.Address;
                        if (ip.AddressFamily != AddressFamily.InterNetwork || !Bound(ip)) continue;
                        if (ip.Equals(tail.Ip)) tailListener = true;
                        if (nic.NetworkInterfaceType is NetworkInterfaceType.Wireless80211 or NetworkInterfaceType.Ethernet &&
                            !tunnels.Contains(ip.MapToIPv6()) && !ip.Equals(tail.Ip) &&
                            props.GatewayAddresses.Any(g => g.Address.AddressFamily == AddressFamily.InterNetwork)) lan = true;
                    }
                }
            }
        }
        catch (Exception e) when (e is NetworkInformationException or SocketException) { }
        return new(host?.Ready == true, host?.Enabled == true, lan, tunnel, tail.State, tailListener, host?.DeviceCount ?? 0);
    }

    private static async Task<LinkStatus?> StatusAsync(CancellationToken token)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(token);
        limit.CancelAfter(TimeSpan.FromSeconds(3));
        try
        {
            var reply = await LinkProtocol.CallAsync(new("status"), limit.Token);
            return reply.Ok ? reply.Data?.Deserialize<LinkStatus>(LinkProtocol.Json) : null;
        }
        catch (Exception e) when (e is TimeoutException or OperationCanceledException or IOException or JsonException)
        {
            token.ThrowIfCancellationRequested();
            return null;
        }
    }

    // Read only the local client. No peers, display names, IPs or keys go into the report.
    private static async Task<(TailState State, IPAddress? Ip)> TailscaleAsync(CancellationToken token)
    {
        var exe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Tailscale", "tailscale.exe");
        if (!File.Exists(exe)) return (TailState.Unavailable, null);
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(token);
        limit.CancelAfter(TimeSpan.FromSeconds(3));
        using var cli = new Process { StartInfo = new(exe, "status --self --peers=false --json")
        {
            CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true
        }};
        try
        {
            if (!cli.Start()) return (TailState.Unavailable, null);
            try
            {
                var output = cli.StandardOutput.ReadToEndAsync(limit.Token);
                var err = cli.StandardError.BaseStream.CopyToAsync(Stream.Null, limit.Token);
                await Task.WhenAll(output, err, cli.WaitForExitAsync(limit.Token)).WaitAsync(limit.Token);
                return cli.ExitCode == 0 ? ParseTail(await output) : (TailState.Unavailable, null);
            }
            finally { if (!cli.HasExited) cli.Kill(); }
        }
        catch (Exception e) when (e is IOException or JsonException or InvalidOperationException or
            Win32Exception or OperationCanceledException)
        {
            token.ThrowIfCancellationRequested();
            return (TailState.Unavailable, null);
        }
    }

    internal static (TailState State, IPAddress? Ip) ParseTail(string text)
    {
        using var json = JsonDocument.Parse(text);
        var root = json.RootElement;
        if (!root.TryGetProperty("BackendState", out var state) || state.GetString() != "Running" ||
            !root.TryGetProperty("Self", out var self) || self.ValueKind != JsonValueKind.Object ||
            !self.TryGetProperty("Online", out var online) || online.ValueKind != JsonValueKind.True)
            return (TailState.Offline, null);
        var exit = root.TryGetProperty("ExitNodeStatus", out var node) && node.ValueKind == JsonValueKind.Object;
        var mode = exit ? TailState.ExitNode : TailState.Online;
        if (root.TryGetProperty("TailscaleIPs", out var ips) && ips.ValueKind == JsonValueKind.Array)
            foreach (var item in ips.EnumerateArray())
                if (IPAddress.TryParse(item.GetString(), out var ip) && ip.AddressFamily == AddressFamily.InterNetwork)
                    return (mode, ip);
        return (mode, null);
    }
}
