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

if (args is ["--profile-check"])
{
    var client = ClashClient.Running() ?? throw new InvalidOperationException();
    using var controller = new ClashController(client);
    await controller.CheckAsync(ClashProfile.Read(client.Paths().Runtime), CancellationToken.None);
    Console.WriteLine("Profile and controller match.");
    var testPlan = ClashOptimizer.Inspect(client, client.BackupDirectory, []);
    Console.WriteLine("Overlay readable. Restore: " + testPlan.Restore);
    return;
}
if (args is ["--live"])
{
    using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(20));
    var ready = ReadyAsync(limit.Token);
    if (ClashClient.Running() is { } client)
    {
        try
        {
            using var controller = new ClashController(client);
            await controller.CheckAsync(ClashProfile.Read(client.Paths().Runtime), limit.Token);
            Console.WriteLine($"{client.Name} live rules matched. TUN={controller.Tun}, local proxy path={controller.HandlesProxy}");
        }
        catch (Exception e) { Console.WriteLine("Controller check unavailable: " + e.GetType().Name); }
    }
    Console.WriteLine(await LocalConnection.ReadAsync(limit.Token));
    var results = new List<Result>();
    foreach (var group in Enum.GetValues<ProbeGroup>())
    {
        var rows = await Task.WhenAll(Targets(group).Select(t => MeasureAsync(t.Site, t.Path, limit.Token)));
        Check(rows.Length == (group == ProbeGroup.Current ? 2 : 4));
        foreach (var r in rows)
        {
            var badge = MarkDefault(results.FirstOrDefault(a => a.Site == r.Site && a.Path == Route.Default), r);
            Console.WriteLine($"{group} {NodeCode(r.Site)} path={r.Path} tunnel={r.Tunnel} direct={r.Direct} badge={badge} {r.Error} handshake={r.ConnectMs} ms samples=[{string.Join(",",r.Samples!)}] median={r.Median}");
        }
        results.AddRange(rows);
    }
    Console.WriteLine($"API ready={await ready} best default={Preferred(results)?.Site}");
    var plan = await ClashOptimizer.PreviewAsync(results, limit.Token);
    Console.WriteLine(plan == null ? "No compatible profile." :
        $"Would restore={plan.Restore} active={plan.Active} rules={plan.Preview}");
    return;
}

using (var domain = JsonDocument.Parse("""[{"type":"DomainSuffix","payload":"xn--fsqu00a.example","proxy":"Demo"}]"""))
{
    Check(ClashController.SameRules(["DOMAIN-SUFFIX,例子.example,Demo"], domain.RootElement));
    Check(!ClashController.SameRules(["DOMAIN-SUFFIX,例子.example,Other"], domain.RootElement));
    Check(!ClashController.SameRules(["DOMAIN-SUFFIX,例子.test,Demo"], domain.RootElement));
    Check(!ClashController.SameRules(["DOMAIN,例子.example,Demo"], domain.RootElement));
}

var hk = new Result(Site.Relay, Route.Default, Failure.None, 200, [70, 420, 80]);
Check(LocalConnection.ParseTail("""{"BackendState":"Stopped"}""").State == TailState.Offline);
Check(LocalConnection.ParseTail("""{"BackendState":"Running","Self":{"Online":true},"TailscaleIPs":["100.101.1.1"]}""").Ip != null);
Check(LocalConnection.ParseTail("""{"BackendState":"Running","Self":{"Online":true},"ExitNodeStatus":{}}""").State == TailState.ExitNode);
var de = new Result(Site.Service, Route.Default, Failure.None, 150, [192, 210, 201]);
Check(hk.Median == 80 && Preferred([hk, de]) == hk);
Check(Similar(423,424) && Similar(40,45) && !Similar(745,455));
Check(Preferred([de, hk with { Path = Route.Proxy }, hk with { Path = Route.Physical }]) == de);
Check(Preferred([hk with { Samples = [1, 2] }, de with { Error = Failure.Timeout }]) == null);
Check(NodeCode(Site.Relay) == "t-hk-01" && Endpoint(Site.Relay).Authority == "stg-relay-hk.steercrew.com:9443");
Check(NodeCode(Site.Service) == "c-de-01" && Endpoint(Site.Service).Host == Api.Host && Endpoint(Site.Service).Port == 443);
Check(JsonSerializer.Deserialize<Site[]>("[0,1]") is [Site.Relay, Site.Service]);
Check(Classify(new WebSocketException("DNS", new SocketException((int)SocketError.HostNotFound))) == Failure.Dns);
Check(Classify(new System.Security.Authentication.AuthenticationException()) == Failure.Tls);
Check(ProxyFor(Endpoint(Site.Service), new WebProxy()) == null);
Check(ProxyFor(Endpoint(Site.Relay), new WebProxy("http://127.0.0.1:8080"))?.Port == 8080);
CheckPaths();
CheckClientRules();
await CheckVerge(hk, de);
await CheckParty(hk, de);
await CheckSparkle();
foreach (string mode in new[] { "ok", "wrong-id", "wrong-type", "large", "timeout" })
    await Exchange(mode);
Console.WriteLine("PASS: endpoints, median, proxy selection, errors, fragmented replies, invalid messages, cancellation.");

static void CheckPaths()
{
    var defaults = Targets(ProbeGroup.Current);
    var compare = Targets(ProbeGroup.Comparison);
    Check(defaults.SequenceEqual([(Site.Relay, Route.Default), (Site.Service, Route.Default)]));
    Check(compare.SequenceEqual([(Site.Relay, Route.Physical), (Site.Relay, Route.Proxy),
        (Site.Service, Route.Physical), (Site.Service, Route.Proxy)]));
    Check(!defaults.Intersect(compare).Any());

    var current = new Result(Site.Relay, Route.Default, Failure.None, 200, [400, 410, 420]);
    var proxy = current with { Path = Route.Proxy, Samples = [30, 32, 31] };
    var physical = proxy with { Path = Route.Physical };
    Check(MarkDefault(current, physical) && !MarkDefault(current, proxy));
    Check(!MarkDefault(null, physical) && !MarkDefault(current, physical with { Site = Site.Service }));
    Check(!MarkDefault(current with { Connected = false, Error = Failure.Tcp }, physical));
    var tunnel = current with { Tunnel = true };
    Check(!MarkDefault(tunnel, physical) && !MarkDefault(tunnel, proxy));
    Check(MarkDefault(tunnel with { ObservedDirect = true }, physical));
    var proxied = tunnel with { ObservedDirect = false };
    Check(MarkDefault(proxied, proxy) && !MarkDefault(proxied, physical));
    Check(!MarkDefault(proxied, proxy with { ObservedDirect = true }));
    Check(!MarkDefault(proxied, proxy with { Error = Failure.NoProxy }));

    var source = new IPEndPoint(IPAddress.Loopback, 7250);
    var meta = new { sourceIP = "127.0.0.1", sourcePort = "7250", network = "tcp",
        destinationPort = 9443, host = Endpoint(Site.Relay).Host };
    var local = new { metadata = meta, chains = new[] { "DIRECT" } };
    var remote = local with { chains = ["TestServer", "Group"] };
    bool? Exit(params object[] rows) => ClashController.MatchExit(JsonSerializer.SerializeToElement(rows), Site.Relay, source);
    Check(Exit(local) == true && Exit(remote) == false && Exit(local, remote) == null);
    Check(Exit(local with { metadata = meta with { host = "other.test" } }) == null);
    Check(Exit(local with { metadata = meta with { sourceIP = "127.0.0.2" } }) == null);
    Check(Exit(local with { metadata = meta with { sourcePort = "7251" } }) == null);
    Check(Exit(local with { metadata = meta with { destinationPort = 443 } }) == null);
    Check(Exit(local with { metadata = meta with { network = "udp" } }) == null);
    Check(Exit(local with { chains = [] }) == null && Exit(local with { chains = [""] }) == null);

    var and = JsonSerializer.SerializeToElement(new[] { new { type = "AND", payload = "((DstPort,443) && (Network,udp))", proxy = "Demo" } });
    Check(ClashController.SameRules(["AND,((DST-PORT,443),(NETWORK,UDP)),Demo"], and));
    Check(!ClashController.SameRules(["AND,((DST-PORT,443),(NETWORK,TCP)),Demo"], and));
    Check(!ClashController.SameRules(["AND,((DST-PORT,443),(NETWORK,UDP)),Other"], and));
    Check(!ClashController.SameRules(["AND,((DST-PORT,80),(NETWORK,UDP)),Demo"], and));
    Console.WriteLine("PASS: independent default refresh (2), direct/proxy matrix (4), default labels, connection identity and rule matching.");
}

static void CheckClientRules()
{
    Check(VpnClient.All.Length == 7 && VpnClient.All.Select(c => c.Kind).Distinct().Count() == 7);
    Check(VpnClient.All.Count(c => c.Managed) == 3);
    Check(VpnClient.Unique([]) == null && VpnClient.Unique([VpnKind.Verge, VpnKind.Hiddify]) == null);
    foreach (var c in VpnClient.All)
        Check(VpnClient.Unique([c.Kind, c.Kind]) == c && c.Processes.Length > 0);
    var hk = new Result(Site.Relay, Route.Default, Failure.None, 1200, [468,466,509], true);
    var direct = hk with { Path = Route.Physical, Samples = [41,49,46], Tunnel = false };
    Check(VpnRules.Suggest([hk, direct]).SequenceEqual([Site.Relay]));
    Check(VpnRules.Suggest([hk with {Tunnel=false}, direct]).Length == 0);
    Check(VpnRules.Suggest([hk with {ObservedDirect=true}, direct]).Length == 0);
    Check(VpnRules.Suggest([hk, direct with {Error=Failure.NoPublicAddress}]).Length == 0);
    var sites = Enum.GetValues<Site>();
    var domains = VpnRules.Hosts(sites);
    string[] lines = sites.Select(ClashProfile.Rule).ToArray();
    var script = VpnRules.Export(VpnKind.FlClash, sites);
    Check(script.Contains("function main(config)") && lines.All(script.Contains));
    var yaml = VpnRules.Export(VpnKind.Nyanpasu, sites);
    Check(ClashProfile.Values(ClashProfile.Map(yaml), "prepend-rules").SequenceEqual(lines));
    var xray = JsonSerializer.Deserialize<JsonElement>(VpnRules.Export(VpnKind.V2rayN, sites));
    Check(xray.GetArrayLength() == 1 && xray[0].GetProperty("outboundTag").GetString() == "direct");
    Check(xray[0].GetProperty("enabled").GetBoolean() && xray[0].GetProperty("type").GetString() == "field");
    Check(xray[0].GetProperty("domain").EnumerateArray().Select(d=>d.GetString()).SequenceEqual(domains.Select(d=>"full:"+d)));
    const string original = """{"1":[{"1":0,"2":true,"3":"builtin:bypassLan","4":1,"13":["192.168.0.0/16"]},{"1":1,"2":false,"3":"custom","4":0,"15":["user.example"],"12":[1,2]}]}""";
    var merged = VpnRules.Export(VpnKind.Hiddify, sites, original);
    var rules = JsonSerializer.Deserialize<JsonElement>(merged).GetProperty("1");
    Check(rules.GetArrayLength() == 3 && rules[0].GetProperty("2").GetBoolean() && rules[0].GetProperty("4").GetInt32()==1);
    Check(rules[0].GetProperty("15").EnumerateArray().Select(v=>v.GetString()).SequenceEqual(domains));
    Check(!rules[2].GetProperty("2").GetBoolean() && rules[1].GetProperty("3").GetString()=="builtin:bypassLan");
    Check(rules[2].GetProperty("1").GetInt32() == 2 && rules[2].GetProperty("12")[1].GetInt32()==2);
    Check(VpnRules.Export(VpnKind.Hiddify, sites, merged) == merged);
    foreach (var c in VpnClient.All.Where(c => !c.Managed))
    {
        var one = VpnRules.Export(c.Kind, [Site.Service], merged);
        Check(one.Contains(domains[1]) && !one.Contains(domains[0]));
    }
    foreach (var invalid in new[] { null, "{}", """{"rules":[]}""", """{"1":[{"3":"bad","4":100}]}""",
        """{"1":[{"3":"XAGT Link Beta DIRECT","4":1,"15":["other.test"]}]}""", """{"1":[],"1":[]}""" })
    {
        try { VpnRules.Export(VpnKind.Hiddify, sites, invalid); throw new Exception("invalid export accepted"); }
        catch (Exception ex) when (ex is InvalidDataException or JsonException) { }
    }
    var test = Directory.CreateTempSubdirectory("link-vpn-export-");
    try
    {
        var file = Path.Combine(test.FullName, "rules.json");
        File.WriteAllText(file,original);
        try { VpnRules.SaveNew(file,"json",merged); throw new Exception("backup overwritten"); }
        catch(IOException) { }
        Check(File.ReadAllText(file) == original);
        var output = Path.Combine(test.FullName, "merged.json");
        VpnRules.SaveNew(output, "json", merged);
        Check(File.ReadAllText(output) == merged);
        try { VpnRules.SaveNew(output+".txt","json",merged); throw new Exception("extension changed"); }
        catch(InvalidDataException) { }
    }
    finally { test.Delete(true); }
    Console.WriteLine("PASS: seven clients, ambiguity, route suggestions, node scope, JS/YAML/JSON, Hiddify merge and backup protection.");
}

static async Task CheckVerge(Result hk, Result de)
{
    Check(!ClashController.PublicIp(IPAddress.Parse("198.18.1.1")));
    Check(!ClashController.PublicIp(IPAddress.Loopback));
    Check(!ClashController.PublicIp(IPAddress.Parse("100.64.0.1")));
    Check(ClashOptimizer.Recommend([400, 199], [40, 204]).SequenceEqual([Site.Relay]));
    Check(ClashOptimizer.Recommend([400, 199], [null, 199]).Length == 0);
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
        var prior = new[] { hk with { Tunnel = true }, de with { Tunnel = true }, hk with { Path = Route.Physical, Samples = [35,40,38] },
            de with { Path = Route.Physical, Samples = [125,120,126] } };
        DirectPlan Plan() => ClashOptimizer.Inspect(new(ClashKind.Verge, dir), store, prior);
        Task<DirectOutcome> Change(DirectPlan plan, bool success = true) => ClashOptimizer.ChangeAsync(
            store, plan, (_, _) => Task.CompletedTask, (text, _) => {
                Check(File.ReadAllText(gate) == text);
                return Task.CompletedTask;
            }, _ => Task.FromResult(success));
        var plan = Plan();
        Check(!ClashOptimizer.Inspect(new(ClashKind.Verge, dir), store, prior, false).Sites.Any());
        var proxy = prior.Select(x => x.Path == Route.Default ? x with { Path = Route.Proxy } : x);
        Check(ClashOptimizer.Inspect(new(ClashKind.Verge, dir), store, proxy, false, true)
            is { Sites.Length: 2, Path: Route.Proxy });
        Check(!plan.Restore && plan.Sites.Length == 2);
        var onlyRelay = plan with { Sites = [Site.Relay] };
        Check(await Change(onlyRelay) == DirectOutcome.Applied);
        Check(Plan() is { Restore: true, Active: true, Sites: [Site.Relay] });
        Check(!File.ReadAllText(gate).Contains(ClashProfile.Rule(Site.Service)));
        Check(await Change(Plan()) == DirectOutcome.Restored && File.ReadAllText(gate) == runtime);
        Check(await Change(plan with { Sites = [Site.Relay, Site.Relay] }) == DirectOutcome.Changed);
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
        try { ClashProfile.Active(selected.Replace("abc.yaml", "../abc.yaml")); throw new Exception("path accepted"); }
        catch (InvalidDataException) { }
        Console.WriteLine("PASS: direct selection, non-public IP rejection, stale preview, preservation, rollback, undo and profile guards.");
    }
    finally { test.Delete(true); }
}

static async Task CheckParty(Result hk, Result de)
{
    Check(ClashClient.PartyPipe(@"MihomoParty\mihomo-admin-User-Test-42", [42]));
    Check(ClashClient.PartyPipe(@"MihomoParty\mihomo-user-用户-42", [42]));
    Check(!ClashClient.PartyPipe(@"MihomoParty\mihomo-admin-User-42", [12]));
    Check(!ClashClient.PartyPipe(@"MihomoParty\mihomo-admin-a\other-42", [42]));
    var cfg = JsonSerializer.SerializeToElement(new Dictionary<string,int>{{"mixed-port",7890},{"port",7891}});
    Check(ClashController.MatchesProxy(new Uri("http://127.0.0.1:7890"), cfg));
    Check(!ClashController.MatchesProxy(new Uri("http://localhost:8899"), cfg));
    Check(!ClashController.MatchesProxy(new Uri("http://example.test:7890"), cfg));
    var test = Directory.CreateTempSubdirectory("link-party-");
    try
    {
        var dir = test.FullName;
        var client = new ClashClient(ClashKind.Party, dir);
        Check(client.BackupDirectory != new ClashClient(ClashKind.Verge, dir).BackupDirectory);
        var store = Path.Combine(dir, "state");
        var current = Path.Combine(dir, "profile.yaml");
        var options = Path.Combine(dir, "config.yaml");
        var file = Path.Combine(dir, "rules", "abc.yaml");
        var runtime = "mode: rule\nrules:\n  - DOMAIN,example.test,DIRECT\n  - MATCH,other\n";
        var gate = Path.Combine(dir, "work", "config.yaml");
        Directory.CreateDirectory(Path.Combine(dir, "work", "abc"));
        Directory.CreateDirectory(Path.Combine(dir, "rules"));
        File.WriteAllText(options, "diffWorkDir: false\n");
        const string selected = "current: abc\nitems:\n  - id: abc\n  - id: def\n";
        File.WriteAllText(current, selected);
        File.WriteAllText(gate, runtime);
        var prior = new[] { hk with { Tunnel = true }, de with { Tunnel = true }, hk with { Path = Route.Physical, Samples = [40, 41, 42] },
            de with { Path = Route.Physical, Samples = [90, 91, 92] },
            hk with { Path = Route.Proxy, Samples = [350, 370, 360] } };
        DirectPlan Plan(bool tun = true, bool proxy = false) =>
            ClashOptimizer.Inspect(client, store, prior, tun, proxy);
        Task<DirectOutcome> Change(DirectPlan plan, bool pass = true) =>
            ClashOptimizer.ChangeAsync(store, plan, (_, _) => Task.CompletedTask,
                (text, _) => { Check(File.ReadAllText(gate) == text); return Task.CompletedTask; },
                _ => Task.FromResult(pass));
        Check(Plan(false).Sites.Length == 0 && !File.Exists(file));
        Check(ClashOptimizer.Inspect(client, store, prior.Select(r => r with { Tunnel = false })).Sites.Length == 0);
        Check(Plan(false,true) is { Path: Route.Proxy, Sites: [Site.Relay] });
        Check(ClashOptimizer.Inspect(client, store, [hk, de]).Sites.Length == 0);
        Check(ClashOptimizer.Inspect(client, store, [prior[2], prior[3]]).Sites.Length == 0);
        Check(ClashOptimizer.Inspect(client, store, [hk, prior[4]], false, true).Sites.Length == 0);
        Check(ClashOptimizer.Inspect(client, store, [hk, prior[2], prior[4]], false, true) is
            { Path: Route.Proxy, Sites: [Site.Relay], Physical: [41, null] });
        Check(ClashOptimizer.Inspect(client, store, [hk, prior[2], prior[4] with { ObservedDirect = true }], false, true).Sites.Length == 0);
        Check(ClashOptimizer.Inspect(client, store, [prior[0] with { ObservedDirect = true }, prior[2]]).Sites.Length == 0);
        var plan = Plan();
        Check(plan.Client == client && plan.Sites.Length == 2 && !File.Exists(file));
        File.WriteAllText(current, selected.Replace("current: abc", "current: def"));
        Check(await Change(plan) == DirectOutcome.Changed && !File.Exists(file));
        File.WriteAllText(current, selected);
        Check(await Change(plan,false) == DirectOutcome.RolledBack);
        Check(!File.Exists(file) && File.ReadAllText(gate) == runtime);
        Check(await Change(plan) == DirectOutcome.Applied && Plan().Active);
        var rules = ClashProfile.Values(ClashProfile.Map(File.ReadAllText(file)), "prepend");
        Check(rules.SequenceEqual(plan.Sites.Select(ClashProfile.Rule)));
        Check(await Change(Plan(false)) == DirectOutcome.Restored && !File.Exists(file));
        Check(File.ReadAllText(gate) == runtime);
        var overlay = "# own rules\nappend:\n  - MATCH,other\ndelete: []\n";
        File.WriteAllText(file, overlay);
        Check(await Change(Plan(false, true)) == DirectOutcome.Applied);
        Check(Plan(false,true) is { Active: true, Path: Route.Proxy });
        Check(await Change(Plan(false,true)) == DirectOutcome.Restored && File.ReadAllText(file) == overlay);
        File.WriteAllText(options, "diffWorkDir: true\n");
        gate = Path.Combine(dir, "work", "abc", "config.yaml");
        File.WriteAllText(gate, runtime);
        Check(client.Paths().Runtime == gate);
        Check(await Change(Plan()) == DirectOutcome.Applied);
        File.AppendAllText(file, "# manual edit\n");
        try { Plan(); throw new Exception("manual changes accepted"); } catch (InvalidDataException) { }
        File.WriteAllText(current, selected.Replace("abc","../bad"));
        try { Plan(); throw new Exception("unsafe path accepted"); } catch (InvalidDataException) { }
        Console.WriteLine("PASS: Party IPC, isolated backups, TUN on/off, proxy ownership, first rule, undo, rollback and profile changes.");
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

static async Task CheckSparkle()
{
    var test = Directory.CreateTempSubdirectory("link-sparkle-");
    try
    {
        var dir = test.FullName;
        var client = new ClashClient(ClashKind.Sparkle, dir);
        var store = Path.Combine(dir, "state");
        Directory.CreateDirectory(Path.Combine(dir, "override"));
        Directory.CreateDirectory(Path.Combine(dir, "work"));
        var profiles = Path.Combine(dir, "profile.yaml");
        var registry = Path.Combine(dir, "override.yaml");
        const string selected = "items:\n  - id: abc\n    override: []\n  - id: def\n    override: []\ncurrent: abc\n";
        File.WriteAllText(profiles, selected);
        File.WriteAllText(registry, "items: []\n");
        File.WriteAllText(Path.Combine(dir, "config.yaml"), "diffWorkDir: false\n");
        var (_, overlay, gate) = client.Paths();
        const string runtime = "mode: global\nrules:\n  - MATCH,other\n";
        File.WriteAllText(gate, runtime);
        DirectPlan Plan() => ClashOptimizer.Inspect(client, store, []);
        Task<DirectOutcome> Change(DirectPlan plan, bool pass = true) =>
            ClashOptimizer.ChangeAsync(store, plan, (_, _) => Task.CompletedTask,
                (text, _) => { Check(File.ReadAllText(gate) == text); return Task.CompletedTask; },
                _ => Task.FromResult(pass));
        var plan = Plan();
        Check(plan is { SwitchMode: true, Sites.Length: 2 });
        File.WriteAllText(profiles, selected.Replace("current: abc", "current: def"));
        Check(await Change(plan) == DirectOutcome.Changed);
        File.WriteAllText(profiles, selected);
        void Restored()
        {
            Check(File.ReadAllText(profiles) == selected && File.ReadAllText(registry) == "items: []\n");
            Check(!File.Exists(overlay) && File.ReadAllText(gate) == runtime);
        }
        Check(await Change(plan, false) == DirectOutcome.RolledBack);
        Restored();
        Check(await Change(plan with { Sites = [Site.Service] }) == DirectOutcome.Applied);
        Check(ClashProfile.Values(ClashProfile.Map(File.ReadAllText(overlay)), "+rules")
            .SequenceEqual([ClashProfile.Rule(Site.Service)]));
        Check(Plan() is { Restore: true, Active: true, SwitchMode: true });
        Check(await Change(Plan()) == DirectOutcome.Restored);
        Restored();
        var existing = selected.Replace("id: abc\n    override: []", "id: abc\n    override:\n      - own");
        const string local = "items:\n  - id: own\n    ext: yaml\n";
        File.WriteAllText(profiles, existing);
        File.WriteAllText(registry, local);
        File.WriteAllText(gate, "rules:\n  - " + ClashProfile.Rule(Site.Relay) + "\n  - MATCH,other\n");
        Check(Plan() is { SwitchMode: false, Sites: [Site.Service] });
        Check(await Change(Plan()) == DirectOutcome.Applied);
        Check(await Change(Plan()) == DirectOutcome.Restored);
        Check(File.ReadAllText(profiles) == existing && File.ReadAllText(registry) == local);
        Console.WriteLine("PASS: Sparkle without physical samples, global mode, profile switch, rollback and restore.");
    }
    finally { test.Delete(true); }
}
