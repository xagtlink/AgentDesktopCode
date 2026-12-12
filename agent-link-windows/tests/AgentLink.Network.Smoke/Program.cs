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
    if (Directory.Exists(VergeProfile.Root))
    {
        try
        {
            using var controller = new VergeController(VergeProfile.Root);
            await controller.CheckAsync(VergeProfile.Read(Path.Combine(VergeProfile.Root, "clash-verge.yaml")), limit.Token);
            Console.WriteLine("Clash Verge local controller matches the current rule set.");
        }
        catch (Exception e) { Console.WriteLine("Verge check unavailable: " + e.GetType().Name); }
    }
    Console.WriteLine(await LocalConnection.ReadAsync(limit.Token));
    var results = await Task.WhenAll(from site in Enum.GetValues<Site>() from path in Enum.GetValues<Route>()
                                    select MeasureAsync(site, path, limit.Token));
    foreach (var r in results)
        Console.WriteLine($"{r.Site} path={r.Path} tunnel={r.Tunnel} {r.Error} handshake={r.ConnectMs} ms samples=[{string.Join(",",r.Samples!)}] median={r.Median}");
    Console.WriteLine($"API ready={await ready} best default={Preferred(results)?.Site}");
    var plan = await VergeOptimizer.PreviewAsync(results, limit.Token);
    Console.WriteLine(plan == null ? "No compatible profile." :
        $"Would restore={plan.Restore} active={plan.Active} rules={plan.Preview}");
    return;
}

var hk = new Result(Site.HongKong, Route.Default, Failure.None, 200, [70, 420, 80]);
Check(LocalConnection.ParseTail("""{"BackendState":"Stopped"}""").State == TailState.Offline);
Check(LocalConnection.ParseTail("""{"BackendState":"Running","Self":{"Online":true},"TailscaleIPs":["100.101.1.1"]}""").Ip != null);
Check(LocalConnection.ParseTail("""{"BackendState":"Running","Self":{"Online":true},"ExitNodeStatus":{}}""").State == TailState.ExitNode);
var de = new Result(Site.Germany, Route.Default, Failure.None, 150, [192, 210, 201]);
Check(hk.Median == 80 && Preferred([hk, de]) == hk);
Check(Similar(423,424) && Similar(40,45) && !Similar(745,455));
Check(Preferred([de, hk with { Path = Route.Proxy }, hk with { Path = Route.Physical }]) == de);
Check(Preferred([hk with { Samples = [1, 2] }, de with { Error = Failure.Timeout }]) == null);
Check(Endpoint(Site.HongKong).Port == 9443 && Endpoint(Site.Germany).Port == 443);
Check(Classify(new WebSocketException("DNS", new SocketException((int)SocketError.HostNotFound))) == Failure.Dns);
Check(Classify(new System.Security.Authentication.AuthenticationException()) == Failure.Tls);
Check(ProxyFor(Endpoint(Site.Germany), new WebProxy()) == null);
Check(ProxyFor(Endpoint(Site.HongKong), new WebProxy("http://127.0.0.1:8080"))?.Port == 8080);
await CheckVerge(hk, de);
foreach (string mode in new[] { "ok", "wrong-id", "wrong-type", "large", "timeout" })
    await Exchange(mode);
Console.WriteLine("PASS: endpoints, median, proxy selection, errors, fragmented replies, invalid messages, cancellation.");

static async Task CheckVerge(Result hk, Result de)
{
    Check(!VergeController.PublicIp(IPAddress.Parse("198.18.1.1")));
    Check(!VergeController.PublicIp(IPAddress.Loopback));
    Check(!VergeController.PublicIp(IPAddress.Parse("100.64.0.1")));
    Check(VergeOptimizer.Recommend([400, 199], [40, 204]).SequenceEqual([Site.HongKong]));
    Check(VergeOptimizer.Recommend([400, 199], [null, 199]).Length == 0);
    var test = Directory.CreateTempSubdirectory("link-verge-");
    try
    {
        var dir = test.FullName;
        Directory.CreateDirectory(Path.Combine(dir, "profiles"));
        var file = Path.Combine(dir, "profiles", "abc.yaml");
        var gate = Path.Combine(dir, "clash-verge.yaml");
        var store = Path.Combine(dir, "link");
        var original = "# rules\r\nprepend: []\r\nappend: []\r\ndelete: []\r\n";
        var runtime = "mode: rule\nrules:\n- DOMAIN,example.test,DIRECT\n- MATCH,other\n";
        var selected = "current: demo\nitems:\n- uid: demo\n  option: {rules: abc}\n- uid: abc\n  type: rules\n  file: abc.yaml\n";
        File.WriteAllText(Path.Combine(dir, "profiles.yaml"), selected);
        File.WriteAllText(file, original);
        File.WriteAllText(gate, runtime);
        var prior = new[] { hk, de, hk with { Path = Route.Physical, Samples = [35,40,38] },
            de with { Path = Route.Physical, Samples = [125,120,126] } };
        DirectPlan Plan() => VergeOptimizer.Inspect(dir, store, prior);
        Task<DirectOutcome> Change(DirectPlan plan, bool success = true) => VergeOptimizer.ChangeAsync(
            dir, store, plan, (_, _) => Task.CompletedTask, (text, _) => {
                Check(File.ReadAllText(gate) == text);
                return Task.CompletedTask;
            }, _ => Task.FromResult(success));
        var plan = Plan();
        Check(!plan.Restore && plan.Sites.Length == 2);
        File.AppendAllText(gate, "# later\n");
        Check(await Change(plan) == DirectOutcome.Changed);
        File.WriteAllText(gate, runtime);
        Check(await Change(plan, false) == DirectOutcome.RolledBack);
        Check(File.ReadAllText(file) == original && File.ReadAllText(gate) == runtime);
        Check(await Change(plan) == DirectOutcome.Applied && Plan().Active);
        var undo = Plan();
        Check(undo.Restore && await Change(undo) == DirectOutcome.Restored);
        Check(File.ReadAllText(file) == original && File.ReadAllText(gate) == runtime);
        File.WriteAllText(file, "prepend:\n  - DOMAIN,example.test,DIRECT\nappend: []\ndelete: []\n");
        Check(await Change(Plan()) == DirectOutcome.Applied);
        Check(File.ReadAllText(file).Contains("  - DOMAIN,example.test,DIRECT"));
        File.AppendAllText(file, "# manual edit\n");
        try { Plan(); throw new Exception("edited overlay accepted"); } catch (InvalidDataException) { }
        try { VergeProfile.Active(selected.Replace("abc.yaml", "../abc.yaml")); throw new Exception("path accepted"); }
        catch (InvalidDataException) { }
        Console.WriteLine("PASS: direct selection, non-public IP rejection, stale preview, preservation, rollback, undo and profile guards.");
    }
    finally { test.Delete(true); }
}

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
