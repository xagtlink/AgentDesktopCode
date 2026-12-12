using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text.Json;
using static AgentLink.ConnectionProbe;
using AgentLink;

static void Check(bool ok)
{
    if (!ok) throw new Exception("Connection probe assertion failed");
}

if (args is ["--live"])
{
    using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(20));
    var ready = ReadyAsync(limit.Token);
    Console.WriteLine(await LocalConnection.ReadAsync(limit.Token));
    var results = await Task.WhenAll(from site in Enum.GetValues<Site>() from proxy in new[] { false, true }
                                    select MeasureAsync(site, proxy, limit.Token));
    foreach (var r in results)
        Console.WriteLine($"{r.Site} proxy={r.Proxy} tunnel={r.Tunnel} {r.Error} handshake={r.ConnectMs} ms samples=[{string.Join(",",r.Samples!)}] median={r.Median}");
    Console.WriteLine($"API ready={await ready} best default={Preferred(results)?.Site}");
    return;
}

var hk = new Result(Site.HongKong, false, Failure.None, 200, [70, 420, 80]);
Check(LocalConnection.ParseTail("""{"BackendState":"Stopped"}""").State == TailState.Offline);
Check(LocalConnection.ParseTail("""{"BackendState":"Running","Self":{"Online":true},"TailscaleIPs":["100.101.1.1"]}""").Ip != null);
Check(LocalConnection.ParseTail("""{"BackendState":"Running","Self":{"Online":true},"ExitNodeStatus":{}}""").State == TailState.ExitNode);
var de = new Result(Site.Germany, false, Failure.None, 150, [192, 210, 201]);
Check(hk.Median == 80 && Preferred([hk, de]) == hk);
Check(Similar(423,424) && Similar(40,45) && !Similar(745,455));
Check(Preferred([de, hk with { Proxy = true }]) == de);
Check(Preferred([hk with { Samples = [1, 2] }, de with { Error = Failure.Timeout }]) == null);
Check(Endpoint(Site.HongKong).Port == 9443 && Endpoint(Site.Germany).Port == 443);
Check(Classify(new WebSocketException("DNS", new SocketException((int)SocketError.HostNotFound))) == Failure.Dns);
Check(Classify(new System.Security.Authentication.AuthenticationException()) == Failure.Tls);
Check(ProxyFor(Endpoint(Site.Germany), new WebProxy()) == null);
Check(ProxyFor(Endpoint(Site.HongKong), new WebProxy("http://127.0.0.1:8080"))?.Port == 8080);
foreach (string mode in new[] { "ok", "wrong-id", "wrong-type", "large", "timeout" })
    await Exchange(mode);
Console.WriteLine("PASS: endpoints, median, proxy selection, errors, fragmented replies, invalid messages, cancellation.");

static async Task Exchange(string mode)
{
    using var listener = new TcpListener(IPAddress.Loopback, 0);
    listener.Start();
    using var client = new TcpClient();
    var accept = listener.AcceptTcpClientAsync();
    await client.ConnectAsync((IPEndPoint)listener.LocalEndpoint);
    using var server = await accept;
    using var a = WebSocket.CreateFromStream(client.GetStream(), false, null, Timeout.InfiniteTimeSpan);
    using var b = WebSocket.CreateFromStream(server.GetStream(), true, null, Timeout.InfiniteTimeSpan);
    using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(3));
    var times = new List<int>();
    var task = PingAsync(a, times, limit.Token);
    for (var i = 0; i < (mode == "ok" ? 3 : 1); i++)
    {
        var buffer = new byte[256];
        var frame = await b.ReceiveAsync(buffer.AsMemory(), limit.Token);
        using var json = JsonDocument.Parse(buffer.AsMemory(0,frame.Count));
        Check(json.RootElement.GetProperty("type").GetString() == "PING");
        Check(json.RootElement.GetProperty("pingId").GetString() == i.ToString());
        if (mode == "timeout") { limit.Cancel(); break; }
        var reply = mode == "large" ? new byte[600] : JsonSerializer.SerializeToUtf8Bytes(new
            { type = mode == "wrong-type" ? "ERROR" : "PONG", pingId = mode == "wrong-id" ? "other" : i.ToString() });
        await b.SendAsync(reply.AsMemory(0, 2), WebSocketMessageType.Text, false, limit.Token);
        await b.SendAsync(reply.AsMemory(2), WebSocketMessageType.Text, true, limit.Token);
    }
    try { await task; Check(mode == "ok" && times.Count == 3); }
    catch (InvalidDataException) when (mode is "wrong-id" or "wrong-type" or "large") { Check(times.Count == 0); }
    catch (OperationCanceledException) when (mode == "timeout") { Check(times.Count == 0); }
}
