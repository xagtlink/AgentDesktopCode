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

static bool SameNodes(IReadOnlyList<ProbeNode> actual, params ProbeNode[] expected) =>
    actual.Count == expected.Length &&
    actual.Select((node, index) => node.Matches(expected[index])).All(value => value);

if (args is ["--profile-check"])
{
    var client = ClashClient.Running() ?? throw new InvalidOperationException();
    using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(30));
    var catalog = await LoadCatalogAsync(limit.Token);
    if (catalog.Nodes.Length == 0) throw new InvalidOperationException("No relay nodes.");
    using var controller = new ClashController(client, catalog.Nodes);
    await controller.CheckAsync(ClashProfile.Read(client.Paths().Runtime), limit.Token);
    Console.WriteLine($"Profile and controller match. Nodes={catalog.Nodes.Length}.");
    var testPlan = ClashOptimizer.Inspect(client, client.BackupDirectory, [], catalog.Nodes);
    Console.WriteLine("Overlay readable. Restore: " + testPlan.Restore);
    return;
}
if (args is ["--live"])
{
    using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(30));
    var catalog = await LoadCatalogAsync(limit.Token);
    Check(catalog is { Nodes.Length: > 0 });
    var ready = ReadyAsync(catalog.Api, limit.Token);
    if (ClashClient.Running() is { } client)
    {
        try
        {
            using var controller = new ClashController(client, catalog.Nodes);
            await controller.CheckAsync(ClashProfile.Read(client.Paths().Runtime), limit.Token);
            Console.WriteLine($"{client.Name} live rules matched. TUN={controller.Tun}, local proxy path={controller.HandlesProxy}");
        }
        catch (Exception e) { Console.WriteLine("Controller check unavailable: " + e.GetType().Name); }
    }
    Console.WriteLine(await LocalConnection.ReadAsync(limit.Token));
    var results = new List<Result>();
    foreach (var group in Enum.GetValues<ProbeGroup>())
    {
        var rows = await Task.WhenAll(Targets(group, catalog.Nodes)
            .Select(t => MeasureAsync(t.Node, t.Path, limit.Token)));
        Check(rows.Length == catalog.Nodes.Length * (group == ProbeGroup.Current ? 1 : 2));
        foreach (var r in rows)
        {
            var badge = MarkDefault(results.FirstOrDefault(a => a.Path == Route.Default && a.Node.Matches(r.Node)), r);
            Console.WriteLine($"{group} {r.Node.Code} {r.Node.Endpoint} path={r.Path} tunnel={r.Tunnel} direct={r.Direct} badge={badge} {r.Error} handshake={r.ConnectMs} ms samples=[{string.Join(",", r.Samples ?? Array.Empty<int>())}] median={r.Median}");
        }
        results.AddRange(rows);
    }
    Console.WriteLine($"API ready={await ready} best default={Preferred(results)?.Node.Code}");
    var plan = await ClashOptimizer.PreviewAsync(results, catalog.Nodes, limit.Token);
    Console.WriteLine(plan == null ? "No compatible profile." :
        $"Would restore={plan.Restore} active={plan.Active} rules={plan.Preview}");
    return;
}

using (var document = JsonDocument.Parse("""[{"type":"DomainSuffix","payload":"xn--fsqu00a.example","proxy":"Demo"}]"""))
{
    Check(ClashController.SameRules(["DOMAIN-SUFFIX,例子.example,Demo"], document.RootElement));
    Check(!ClashController.SameRules(["DOMAIN-SUFFIX,例子.example,Other"], document.RootElement));
    Check(!ClashController.SameRules(["DOMAIN-SUFFIX,例子.test,Demo"], document.RootElement));
    Check(!ClashController.SameRules(["DOMAIN,例子.example,Demo"], document.RootElement));
}

var relay = new ProbeNode("relay-hk", "t-hk-01", new("wss://relay-hk.example/relay/v1"));
var service = new ProbeNode("relay-service", "c-de-01", new("wss://service.example/relay/v1"));
var ip = new ProbeNode("relay-ip", "g-usc-01", new("wss://77.216.220.153/relay/v1"));
var ip6 = new ProbeNode("relay-ip6", "f-jp-01", new("wss://[2001:db8::1]:9443/relay/v1"));
var nodes = new[] { relay, service, ip };

Check(relay.Id == "relay-hk" && relay.Code == "t-hk-01" && relay.ProbeUri.AbsoluteUri == "wss://relay-hk.example/relay/v1/sessions");
Check(relay.Port == 443 && relay.Rule == "DOMAIN,relay-hk.example,DIRECT");
Check(ip.IsIp && ip.Address is { } ipAddress && ipAddress.Equals(IPAddress.Parse("77.216.220.153")) &&
      ip.Cidr == "77.216.220.153/32" && ip.Rule == "IP-CIDR,77.216.220.153/32,DIRECT,no-resolve");
Check(ip6.IsIp && ip6.Host == "2001:db8::1" && ip6.Port == 9443 &&
      ip6.ProbeUri.AbsoluteUri == "wss://[2001:db8::1]:9443/relay/v1/sessions" &&
      ip6.Cidr == "2001:db8::1/128" && ip6.Rule == "IP-CIDR6,2001:db8::1/128,DIRECT,no-resolve");
Check(ProbeNode.Legacy(Site.Relay) is { Id: "t-hk-01", Code: "t-hk-01", Port: 9443 } legacyRelay &&
      ProbeNode.LegacyRelay.Matches(legacyRelay) &&
      legacyRelay.Endpoint.Authority == "stg-relay-hk.steercrew.com:9443");
Check(ProbeNode.Legacy(Site.Service) is { Id: "c-de-01", Code: "c-de-01", Port: 443 } legacyService &&
      ProbeNode.LegacyService.Matches(legacyService) && legacyService.Host == "stg-api.steercrew.com");
Check(JsonSerializer.Deserialize<Site[]>("[0,1]") is [Site.Relay, Site.Service]);
Check(!ProbeNode.TryCreate("", "x", "wss://a.example/relay/v1", out _));
Check(!ProbeNode.TryCreate("a", "x", "https://a.example/relay/v1", out _));
Check(!ProbeNode.TryCreate("a", "x", "wss://user@a.example/relay/v1", out _));
Check(!ProbeNode.TryCreate("a", "x", "wss://a.example/relay/v1?q=1", out _));
Check(!ProbeNode.TryCreate("a", "x", "wss:///relay/v1", out _));
Check(ProbeNode.TryCreate("node-a", "", "wss://a.example/relay/v1", out var fallback) &&
      fallback is { Id: "node-a", Code: "node-a" });
var serviceNode = new ProbeNode("service", "s-01", new($"wss://{Api.Host}/relay/v1"));
Check(IsServiceNode(serviceNode) && !IsServiceNode(relay));

using (var document = JsonDocument.Parse("""
{"nodes":[
 {"nodeId":"relay-contabo-testflight","code":"c-de-01","region":"eu","endpoint":"wss://77.216.220.153/relay/v1","access":"member","selectable":false},
 {"nodeId":"relay-vps-1","code":"g-usc-01","endpoint":"wss://api.steercrew.com/relay/v1","selectable":false},
 {"nodeId":"relay-hk","code":"t-hk-01","endpoint":"wss://relay-hk.steercrew.com/relay/v1","selectable":true},
 {"nodeId":"relay-hk","code":"dup","endpoint":"wss://dup.steercrew.com/relay/v1"},
 {"nodeId":"relay-bad","endpoint":"https://bad.steercrew.com/relay/v1"},
 {"nodeId":"relay-same","code":"same","endpoint":"wss://77.216.220.153/relay/v1"},
 {"nodeId":"relay-extra","code":"","endpoint":"wss://[2001:db8::1]:9443/relay/v1"}
],"activeNode":{"nodeId":"relay-hk"},"connectedNodeId":"relay-extra"}
"""))
{
    var parsed = ParseCatalog(document.RootElement, "https://api.steercrew.com/");
    Check(parsed.Nodes.Length == 4);
    Check(parsed.ActiveId == "relay-hk" && parsed.ConnectedId == "relay-extra");
    Check(parsed.Api.AbsoluteUri == "https://api.steercrew.com/api/daily/v1/readyz");
    Check(parsed.Nodes[0] is { Id: "relay-contabo-testflight", Code: "c-de-01", IsIp: true });
    Check(parsed.Nodes[1] is { Id: "relay-vps-1", Code: "g-usc-01", IsIp: false });
    Check(parsed.Nodes[2] is { Id: "relay-hk", Code: "t-hk-01", IsIp: false });
    Check(parsed.Nodes[3] is { Id: "relay-extra", Code: "relay-extra", IsIp: true, Port: 9443 });
}
using (var document = JsonDocument.Parse("""[{"nodeId":"solo","endpoint":"wss://solo.example:9443/relay/v1"}]"""))
{
    var parsed = ParseCatalog(document.RootElement);
    Check(parsed.Nodes.Length == 1 && parsed.Nodes[0] is { Id: "solo", Code: "solo", Port: 9443 });
    Check(parsed.Nodes[0].ProbeUri.AbsoluteUri == "wss://solo.example:9443/relay/v1/sessions");
    Check(parsed.ActiveId == null && parsed.ConnectedId == null);
    Check(parsed.Api.AbsoluteUri == "https://api.steercrew.com/api/daily/v1/readyz");
}
using (var document = JsonDocument.Parse("{}"))
{
    try { ParseCatalog(document.RootElement); throw new Exception("invalid catalog accepted"); }
    catch (InvalidDataException) { }
}
Check(ReadyUri("https://dev-api.steercrew.com/").AbsoluteUri == "https://dev-api.steercrew.com/api/daily/v1/readyz");
Check(ReadyUri("http://127.0.0.1:8080/base").AbsoluteUri == "http://127.0.0.1:8080/api/daily/v1/readyz");
Check(ReadyUri("https://user@example.test") == Api && ReadyUri("https://example.test/?x=1") == Api &&
      ReadyUri("file:///tmp/app") == Api && ReadyUri(null) == Api);

var hk = new Result(relay, Route.Default, Failure.None, 200, [70, 420, 80]);
Check(LocalConnection.ParseTail("""{"BackendState":"Stopped"}""").State == TailState.Offline);
Check(LocalConnection.ParseTail("""{"BackendState":"Running","Self":{"Online":true},"TailscaleIPs":["100.101.1.1"]}""").Ip != null);
Check(LocalConnection.ParseTail("""{"BackendState":"Running","Self":{"Online":true},"ExitNodeStatus":{}}""").State == TailState.ExitNode);
var de = new Result(service, Route.Default, Failure.None, 150, [192, 210, 201]);
Check(hk.Median == 80 && Preferred([hk, de]) == hk);
Check(Similar(423, 424) && Similar(40, 45) && !Similar(745, 455));
Check(Preferred([de, hk with { Path = Route.Proxy }, hk with { Path = Route.Physical }]) == de);
Check(Preferred([hk with { Samples = [1, 2] }, de with { Error = Failure.Timeout }]) == null);
Check(Classify(new WebSocketException("DNS", new SocketException((int)SocketError.HostNotFound))) == Failure.Dns);
Check(Classify(new System.Security.Authentication.AuthenticationException()) == Failure.Tls);
Check(ProxyFor(service.ProbeUri, new WebProxy()) == null);
Check(ProxyFor(relay.ProbeUri, new WebProxy("http://127.0.0.1:8080"))?.Port == 8080);
Check(ProxyFor(new Uri("wss://relay.example:9443/relay/v1/sessions"), new WebProxy("http://127.0.0.1:8080"))?.Port == 8080);
CheckPaths();
CheckClientRules();
await CheckVerge(hk, de);
await CheckParty(hk, de);
await CheckSparkle();
foreach (string mode in new[] { "ok", "wrong-id", "wrong-type", "large", "timeout" })
    await Exchange(mode);
Console.WriteLine("PASS: dynamic catalog, endpoints, IP rules, exports, median, proxy selection, errors, fragmented replies, invalid messages, cancellation.");

static void CheckPaths()
{
    var relay = new ProbeNode("relay-hk", "t-hk-01", new("wss://relay-hk.example/relay/v1"));
    var service = new ProbeNode("relay-service", "c-de-01", new("wss://service.example/relay/v1"));
    var ip = new ProbeNode("relay-ip", "g-usc-01", new("wss://77.216.220.153/relay/v1"));
    var nodes = new[] { relay, service, ip };
    var defaults = Targets(ProbeGroup.Current, nodes);
    var compare = Targets(ProbeGroup.Comparison, nodes);
    Check(defaults.SequenceEqual([(relay, Route.Default), (service, Route.Default), (ip, Route.Default)]));
    Check(compare.SequenceEqual([(relay, Route.Physical), (relay, Route.Proxy),
        (service, Route.Physical), (service, Route.Proxy), (ip, Route.Physical), (ip, Route.Proxy)]));
    Check(!defaults.Intersect(compare).Any());

    var current = new Result(relay, Route.Default, Failure.None, 200, [400, 410, 420]);
    var proxy = current with { Path = Route.Proxy, Samples = [30, 32, 31] };
    var physical = proxy with { Path = Route.Physical };
    Check(MarkDefault(current, physical) && !MarkDefault(current, proxy));
    Check(!MarkDefault(null, physical) && !MarkDefault(current, physical with { Node = service }));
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
        destinationPort = 443, host = relay.Host };
    var local = new { metadata = meta, chains = new[] { "DIRECT" } };
    var remote = local with { chains = ["TestServer", "Group"] };
    bool? Exit(params object[] rows) => ClashController.MatchExit(JsonSerializer.SerializeToElement(rows), relay, source);
    Check(Exit(local) == true && Exit(remote) == false && Exit(local, remote) == null);
    Check(Exit(local with { metadata = meta with { host = "other.test" } }) == null);
    Check(Exit(local with { metadata = meta with { sourceIP = "127.0.0.2" } }) == null);
    Check(Exit(local with { metadata = meta with { sourcePort = "7251" } }) == null);
    Check(Exit(local with { metadata = meta with { destinationPort = 8443 } }) == null);
    Check(Exit(local with { metadata = meta with { network = "udp" } }) == null);
    Check(Exit(local with { chains = [] }) == null && Exit(local with { chains = [""] }) == null);
    var ipMeta = new { sourceIP = "127.0.0.1", sourcePort = "7250", network = "tcp",
        destinationPort = 443, host = ip.Host };
    var ipLocal = new { metadata = ipMeta, chains = new[] { "DIRECT" } };
    bool? IpExit(params object[] rows) => ClashController.MatchExit(JsonSerializer.SerializeToElement(rows), ip, source);
    Check(IpExit(ipLocal) == true && IpExit(ipLocal with { metadata = ipMeta with { destinationPort = 8443 } }) == null);

    var and = JsonSerializer.SerializeToElement(new[] { new { type = "AND", payload = "((DstPort,443) && (Network,udp))", proxy = "Demo" } });
    Check(ClashController.SameRules(["AND,((DST-PORT,443),(NETWORK,UDP)),Demo"], and));
    Check(!ClashController.SameRules(["AND,((DST-PORT,443),(NETWORK,TCP)),Demo"], and));
    Check(!ClashController.SameRules(["AND,((DST-PORT,443),(NETWORK,UDP)),Other"], and));
    Check(!ClashController.SameRules(["AND,((DST-PORT,80),(NETWORK,UDP)),Demo"], and));
    Console.WriteLine("PASS: independent default refresh, direct/proxy matrix, default labels, connection identity and rule matching.");
}

static void CheckClientRules()
{
    Check(VpnClient.All.Length == 7 && VpnClient.All.Select(c => c.Kind).Distinct().Count() == 7);
    Check(VpnClient.All.Count(c => c.Managed) == 3);
    Check(VpnClient.Unique([]) == null && VpnClient.Unique([VpnKind.Verge, VpnKind.Hiddify]) == null);
    foreach (var c in VpnClient.All)
        Check(VpnClient.Unique([c.Kind, c.Kind]) == c && c.Processes.Length > 0);
    var relay = new ProbeNode("relay-hk", "t-hk-01", new("wss://relay-hk.example/relay/v1"));
    var service = new ProbeNode("relay-service", "c-de-01", new("wss://service.example/relay/v1"));
    var ip = new ProbeNode("relay-ip", "g-usc-01", new("wss://77.216.220.153/relay/v1"));
    var ip6 = new ProbeNode("relay-ip6", "f-jp-01", new("wss://[2001:db8::1]/relay/v1"));
    var catalog = new[] { relay, service, ip, ip6 };
    var chosen = new[] { relay, ip, ip6 };
    var hk = new Result(relay, Route.Default, Failure.None, 1200, [468, 466, 509], true);
    var physical = hk with { Path = Route.Physical, Samples = [41, 49, 46], Tunnel = false };
    Check(SameNodes(VpnRules.Suggest([hk, physical]), relay));
    Check(VpnRules.Suggest([hk with { Tunnel = false }, physical]).Length == 0);
    Check(VpnRules.Suggest([hk with { ObservedDirect = true }, physical]).Length == 0);
    Check(VpnRules.Suggest([hk, physical with { Error = Failure.NoPublicAddress }]).Length == 0);
    var hosts = VpnRules.Hosts(chosen);
    Check(hosts.SequenceEqual(["relay-hk.example", "77.216.220.153/32", "2001:db8::1/128"]));
    try { VpnRules.Hosts([]); throw new Exception("empty selection accepted"); }
    catch (ArgumentException) { }
    try
    {
        VpnRules.Hosts([relay, new ProbeNode("relay-hk-2", "t-hk-02", new("wss://relay-hk.example/relay/v1"))]);
        throw new Exception("duplicate rule accepted");
    }
    catch (ArgumentException) { }
    try
    {
        VpnRules.Hosts([relay, new ProbeNode("relay-hk", "t-hk-03", new("wss://other.example/relay/v1"))]);
        throw new Exception("duplicate node accepted");
    }
    catch (ArgumentException) { }
    string[] lines = chosen.Select(ClashProfile.Rule).ToArray();
    var script = VpnRules.Export(VpnKind.FlClash, chosen);
    Check(script.Contains("function main(config)") && lines.All(script.Contains));
    var yaml = VpnRules.Export(VpnKind.Nyanpasu, chosen);
    Check(ClashProfile.Values(ClashProfile.Map(yaml), "prepend-rules").SequenceEqual(lines));
    var xray = JsonSerializer.Deserialize<JsonElement>(VpnRules.Export(VpnKind.V2rayN, chosen));
    Check(xray.GetArrayLength() == 1 && xray[0].GetProperty("outboundTag").GetString() == "direct");
    Check(xray[0].GetProperty("enabled").GetBoolean() && xray[0].GetProperty("type").GetString() == "field");
    Check(xray[0].GetProperty("domain").EnumerateArray().Select(d => d.GetString()).SequenceEqual(["full:relay-hk.example"]));
    Check(xray[0].GetProperty("ip").EnumerateArray().Select(d => d.GetString()).SequenceEqual(["77.216.220.153/32", "2001:db8::1/128"]));
    const string original = """{"1":[{"1":0,"2":true,"3":"builtin:bypassLan","4":1,"13":["192.168.0.0/16"]},{"1":1,"2":false,"3":"custom","4":0,"15":["user.example"],"12":[1,2]}]}""";
    var merged = VpnRules.Export(VpnKind.Hiddify, chosen, original, catalog);
    var rules = JsonSerializer.Deserialize<JsonElement>(merged).GetProperty("1");
    Check(rules.GetArrayLength() == 3 && rules[0].GetProperty("2").GetBoolean() && rules[0].GetProperty("4").GetInt32() == 1);
    Check(rules[0].GetProperty("15").EnumerateArray().Select(v => v.GetString()).SequenceEqual(["relay-hk.example"]));
    Check(rules[0].GetProperty("13").EnumerateArray().Select(v => v.GetString()).SequenceEqual(["77.216.220.153/32", "2001:db8::1/128"]));
    Check(!rules[2].GetProperty("2").GetBoolean() && rules[1].GetProperty("3").GetString() == "builtin:bypassLan");
    Check(rules[2].GetProperty("1").GetInt32() == 2 && rules[2].GetProperty("12")[1].GetInt32() == 2);
    Check(VpnRules.Export(VpnKind.Hiddify, chosen, merged, catalog) == merged);
    const string legacy = """{"1":[{"1":0,"2":true,"3":"XAGT Link Beta DIRECT","4":1,"15":["stg-relay-hk.steercrew.com","stg-api.steercrew.com"]}]}""";
    var migrated = JsonSerializer.Deserialize<JsonElement>(
        VpnRules.Export(VpnKind.Hiddify, [relay, ip], legacy, catalog)).GetProperty("1")[0];
    Check(migrated.GetProperty("15").EnumerateArray().Select(v => v.GetString()).SequenceEqual(["relay-hk.example"]));
    Check(migrated.GetProperty("13").EnumerateArray().Select(v => v.GetString()).SequenceEqual(["77.216.220.153/32"]));
    foreach (var c in VpnClient.All.Where(c => !c.Managed))
    {
        var one = VpnRules.Export(c.Kind, [service], merged, catalog);
        Check(one.Contains(service.Host) && !one.Contains(relay.Host) && !one.Contains(ip.Host));
    }
    foreach (var invalid in new[] { null, "{}", """{"rules":[]}""", """{"1":[{"3":"bad","4":100}]}""",
        """{"1":[{"3":"XAGT Link Beta DIRECT","4":1,"15":["other.test"]}]}""",
        """{"1":[{"3":"XAGT Link Beta DIRECT","4":1,"13":["8.8.8.8/32"]}]}""",
        """{"1":[{"3":"XAGT Link Beta DIRECT","4":1,"15":["relay-hk.example"],"9":1}]}""",
        """{"1":[],"1":[]}""" })
    {
        try { VpnRules.Export(VpnKind.Hiddify, chosen, invalid, catalog); throw new Exception("invalid export accepted"); }
        catch (Exception ex) when (ex is InvalidDataException or JsonException) { }
    }
    var test = Directory.CreateTempSubdirectory("link-vpn-export-");
    try
    {
        var file = Path.Combine(test.FullName, "rules.json");
        File.WriteAllText(file, original);
        try { VpnRules.SaveNew(file, "json", merged); throw new Exception("backup overwritten"); }
        catch (IOException) { }
        Check(File.ReadAllText(file) == original);
        var output = Path.Combine(test.FullName, "merged.json");
        VpnRules.SaveNew(output, "json", merged);
        Check(File.ReadAllText(output) == merged);
        try { VpnRules.SaveNew(output + ".txt", "json", merged); throw new Exception("extension changed"); }
        catch (InvalidDataException) { }
    }
    finally { test.Delete(true); }
    Console.WriteLine("PASS: seven clients, dynamic nodes, IPv4/IPv6 rules, JS/YAML/JSON, Hiddify merge and backup protection.");
}

static async Task CheckVerge(Result hk, Result de)
{
    var relay = hk.Node;
    var service = de.Node;
    var ip = new ProbeNode("relay-ip", "g-usc-01", new("wss://77.216.220.153/relay/v1"));
    var ip6 = new ProbeNode("relay-ip6", "f-jp-01", new("wss://[2001:db8::1]/relay/v1"));
    var nodes = new[] { relay, service, ip };
    Check(!ClashController.PublicIp(IPAddress.Parse("198.18.1.1")));
    Check(!ClashController.PublicIp(IPAddress.Loopback));
    Check(!ClashController.PublicIp(IPAddress.Parse("100.64.0.1")));
    Check(SameNodes(ClashOptimizer.Recommend(nodes,
        new Dictionary<string, int?> { [relay.Id] = 400, [service.Id] = 199, [ip.Id] = 300 },
        new Dictionary<string, int?> { [relay.Id] = 40, [service.Id] = 204, [ip.Id] = 150 }),
        relay, ip));
    Check(ClashOptimizer.Recommend(nodes,
        new Dictionary<string, int?> { [relay.Id] = 400, [service.Id] = 199, [ip.Id] = 300 },
        new Dictionary<string, int?> { [relay.Id] = null, [service.Id] = 199, [ip.Id] = 290 }).Length == 0);
    Check(SameNodes(ClashOptimizer.Recommend([ip], new Dictionary<string, int?>(),
        new Dictionary<string, int?> { [ip.Id] = 120 }), ip));

    var profileText = "prepend: []\nappend: []\ndelete: []\n";
    var added = ClashProfile.Add(profileText, "prepend", [ip]);
    Check(ClashProfile.Values(ClashProfile.Map(added), "prepend").SequenceEqual([ClashProfile.Rule(ip)]));
    try
    {
        ClashProfile.Add("prepend:\n  - IP-CIDR,77.216.220.0/24,PROXY\n", "prepend", [ip]);
        throw new Exception("broader CIDR accepted");
    }
    catch (InvalidDataException) { }
    try
    {
        ClashProfile.Add("prepend:\n  - IP-CIDR,77.216.220.153/32,DIRECT,no-resolve\n", "prepend", [ip]);
        throw new Exception("existing CIDR accepted");
    }
    catch (InvalidDataException) { }
    try
    {
        ClashProfile.Add("prepend:\n  - IP-CIDR6,2001:db8::/32,DIRECT,no-resolve\n", "prepend", [ip6]);
        throw new Exception("broader IPv6 CIDR accepted");
    }
    catch (InvalidDataException) { }
    var unrelated = "prepend:\n  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve\n";
    Check(ClashProfile.Values(ClashProfile.Map(ClashProfile.Add(unrelated, "prepend", [ip])), "prepend")
        .SequenceEqual([ClashProfile.Rule(ip), "IP-CIDR,10.0.0.0/8,DIRECT,no-resolve"]));
    var runtimeText = "mode: rule\nrules:\n- MATCH,other\n";
    var addedRuntime = ClashProfile.Add(runtimeText, "rules", [ip]);
    Check(ClashProfile.Values(ClashProfile.Map(addedRuntime), "rules")
        .SequenceEqual([ClashProfile.Rule(ip), "MATCH,other"]));
    Check(ClashProfile.RemoveRuntime(addedRuntime, [ip]) == runtimeText);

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
        var prior = new[] { hk with { Tunnel = true }, de with { Tunnel = true },
            hk with { Path = Route.Physical, Samples = [35, 40, 38] },
            de with { Path = Route.Physical, Samples = [125, 120, 126] },
            new Result(ip, Route.Default, Failure.None, 300, [300, 310, 320], true),
            new Result(ip, Route.Physical, Failure.None, 50, [50, 52, 51]) };
        DirectPlan Plan(bool tun = true, bool proxy = false) =>
            ClashOptimizer.Inspect(new(ClashKind.Verge, dir), store, prior, nodes, tun, proxy);
        Task<DirectOutcome> Change(DirectPlan plan, bool success = true) => ClashOptimizer.ChangeAsync(
            store, plan, (_, _) => Task.CompletedTask, (text, _) => {
                Check(File.ReadAllText(gate) == text);
                return Task.CompletedTask;
            }, _ => Task.FromResult(success));
        var plan = Plan();
        Check(!ClashOptimizer.Inspect(new(ClashKind.Verge, dir), store, prior, nodes, false).Nodes.Any());
        var proxy = prior.Select(x => x.Path == Route.Default ? x with { Path = Route.Proxy } : x).ToArray();
        var proxyPlan = ClashOptimizer.Inspect(new(ClashKind.Verge, dir), store, proxy, nodes, false, true);
        Check(proxyPlan is { Path: Route.Proxy } && proxyPlan.Nodes.Length == 3);
        Check(!plan.Restore && plan.Nodes.Length == 3);
        var onlyRelay = plan with { Nodes = [relay] };
        Check(await Change(onlyRelay) == DirectOutcome.Applied);
        var active = Plan();
        Check(active is { Restore: true, Active: true } && SameNodes(active.Nodes, relay));
        Check(!File.ReadAllText(gate).Contains(ClashProfile.Rule(service)) &&
              !File.ReadAllText(gate).Contains(ClashProfile.Rule(ip)));
        Check(await Change(Plan()) == DirectOutcome.Restored && File.ReadAllText(gate) == runtime);
        Check(await Change(plan with { Nodes = [relay, relay] }) == DirectOutcome.Changed);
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

        var legacyTest = Directory.CreateTempSubdirectory("link-verge-legacy-");
        try
        {
            var legacyDir = legacyTest.FullName;
            Directory.CreateDirectory(Path.Combine(legacyDir, "profiles"));
            var legacyFile = Path.Combine(legacyDir, "profiles", "abc.yaml");
            var legacyGate = Path.Combine(legacyDir, "clash-verge.yaml");
            var legacyStore = Path.Combine(legacyDir, "link");
            Directory.CreateDirectory(legacyStore);
            var beforeOverlay = "prepend: []\nappend: []\ndelete: []\n";
            File.WriteAllText(Path.Combine(legacyDir, "profiles.yaml"), selected);
            File.WriteAllText(legacyFile,
                ClashProfile.Add(beforeOverlay, "prepend", [ProbeNode.LegacyRelay, ProbeNode.LegacyService]));
            var legacyRules = new[] { ProbeNode.LegacyRelay.Rule, ProbeNode.LegacyService.Rule };
            File.WriteAllText(legacyGate, "mode: rule\nrules:\n" +
                string.Concat(legacyRules.Select(rule => $"- {rule}\n")) + "- MATCH,other\n");
            var backupPath = Path.Combine(legacyStore, "abc.yaml.json");
            var legacyJson = JsonSerializer.Serialize(new
            {
                Owner = "demo",
                Sites = new[] { 0, 1 },
                Original = beforeOverlay,
                Before = new int?[] { 410, 210 },
                Physical = new int?[] { 38, 120 },
                Path = 0,
                Global = false
            });
            File.WriteAllText(backupPath, legacyJson);
            var legacyClient = new ClashClient(ClashKind.Verge, legacyDir);
            var legacyPlan = ClashOptimizer.Inspect(legacyClient, legacyStore, [], nodes);
            Check(legacyPlan is { Restore: true, Active: true, Path: Route.Default } &&
                  SameNodes(legacyPlan.Nodes, ProbeNode.LegacyRelay, ProbeNode.LegacyService));
            Check(legacyPlan.Before[ProbeNode.LegacyRelay.Id] == 410 &&
                  legacyPlan.Before[ProbeNode.LegacyService.Id] == 210 &&
                  legacyPlan.Physical[ProbeNode.LegacyRelay.Id] == 38 &&
                  legacyPlan.Physical[ProbeNode.LegacyService.Id] == 120);
            Check(await ClashOptimizer.ChangeAsync(legacyStore, legacyPlan,
                (_, _) => Task.CompletedTask,
                (text, _) => { Check(File.ReadAllText(legacyGate) == text); return Task.CompletedTask; },
                _ => Task.FromResult(true)) == DirectOutcome.Restored);
            Check(File.ReadAllText(legacyFile) == beforeOverlay &&
                  File.ReadAllText(legacyGate) == "mode: rule\nrules:\n- MATCH,other\n" &&
                  !File.Exists(backupPath));

            var proxyLegacy = JsonSerializer.Serialize(new
            {
                Owner = "demo",
                Sites = new[] { 1 },
                Original = beforeOverlay,
                Before = new int?[] { 410, 210 },
                Physical = new int?[] { 38, 120 },
                Path = 2,
                Global = false
            });
            File.WriteAllText(legacyFile, beforeOverlay);
            File.WriteAllText(legacyGate, "mode: rule\nrules:\n- MATCH,other\n");
            File.WriteAllText(backupPath, proxyLegacy);
            var proxyLegacyPlan = ClashOptimizer.Inspect(legacyClient, legacyStore, [], nodes);
            Check(proxyLegacyPlan is { Restore: true, Active: false, Path: Route.Proxy } &&
                  SameNodes(proxyLegacyPlan.Nodes, ProbeNode.LegacyService) &&
                  proxyLegacyPlan.Before[ProbeNode.LegacyService.Id] == 210 &&
                  proxyLegacyPlan.Physical[ProbeNode.LegacyService.Id] == 120);
            File.WriteAllText(backupPath, proxyLegacy.Replace("\"Sites\":[1]", "\"Sites\":[2]"));
            try { ClashOptimizer.Inspect(legacyClient, legacyStore, [], nodes); throw new Exception("invalid legacy sites accepted"); }
            catch (InvalidDataException) { }
            File.WriteAllText(backupPath, proxyLegacy.Replace("\"Path\":2", "\"Path\":1"));
            try { ClashOptimizer.Inspect(legacyClient, legacyStore, [], nodes); throw new Exception("invalid legacy path accepted"); }
            catch (InvalidDataException) { }
            File.WriteAllText(backupPath, proxyLegacy.Replace("\"Owner\":\"demo\"", "\"Owner\":\"other\""));
            try { ClashOptimizer.Inspect(legacyClient, legacyStore, [], nodes); throw new Exception("wrong backup owner accepted"); }
            catch (InvalidDataException) { }
        }
        finally { legacyTest.Delete(true); }
        Console.WriteLine("PASS: direct selection, IP rules, non-public IP rejection, stale preview, preservation, rollback, undo, legacy migration and profile guards.");
    }
    finally { test.Delete(true); }
}

static async Task CheckParty(Result hk, Result de)
{
    var relay = hk.Node;
    var service = de.Node;
    var ip = new ProbeNode("relay-ip", "g-usc-01", new("wss://77.216.220.153/relay/v1"));
    var nodes = new[] { relay, service, ip };
    Check(ClashClient.PartyPipe(@"MihomoParty\mihomo-admin-User-Test-42", [42]));
    Check(ClashClient.PartyPipe(@"MihomoParty\mihomo-user-用户-42", [42]));
    Check(!ClashClient.PartyPipe(@"MihomoParty\mihomo-admin-User-42", [12]));
    Check(!ClashClient.PartyPipe(@"MihomoParty\mihomo-admin-a\other-42", [42]));
    var cfg = JsonSerializer.SerializeToElement(new Dictionary<string, int> { { "mixed-port", 7890 }, { "port", 7891 } });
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
        var prior = new[] { hk with { Tunnel = true }, de with { Tunnel = true },
            hk with { Path = Route.Physical, Samples = [40, 41, 42] },
            de with { Path = Route.Physical, Samples = [90, 91, 92] },
            hk with { Path = Route.Proxy, Samples = [350, 370, 360] } };
        DirectPlan Plan(bool tun = true, bool proxy = false) =>
            ClashOptimizer.Inspect(client, store, prior, nodes, tun, proxy);
        Task<DirectOutcome> Change(DirectPlan plan, bool pass = true) =>
            ClashOptimizer.ChangeAsync(store, plan, (_, _) => Task.CompletedTask,
                (text, _) => { Check(File.ReadAllText(gate) == text); return Task.CompletedTask; },
                _ => Task.FromResult(pass));
        Check(Plan(false).Nodes.Length == 0 && !File.Exists(file));
        Check(ClashOptimizer.Inspect(client, store, prior.Select(r => r with { Tunnel = false }), nodes).Nodes.Length == 0);
        var proxyOnly = Plan(false, true);
        Check(proxyOnly is { Path: Route.Proxy } && SameNodes(proxyOnly.Nodes, relay));
        Check(ClashOptimizer.Inspect(client, store, [hk, de], nodes).Nodes.Length == 0);
        Check(ClashOptimizer.Inspect(client, store, [prior[2], prior[3]], nodes).Nodes.Length == 0);
        Check(ClashOptimizer.Inspect(client, store, [hk, prior[4]], nodes, false, true).Nodes.Length == 0);
        var proxyPlan = ClashOptimizer.Inspect(client, store, [hk, prior[2], prior[4]], nodes, false, true);
        Check(proxyPlan is { Path: Route.Proxy } && SameNodes(proxyPlan.Nodes, relay));
        Check(proxyPlan.Physical[relay.Id] == 41 && proxyPlan.Physical[service.Id] == null &&
              proxyPlan.Physical[ip.Id] == null && proxyPlan.Before[relay.Id] == 360);
        Check(ClashOptimizer.Inspect(client, store, [hk, prior[2], prior[4] with { ObservedDirect = true }], nodes, false, true).Nodes.Length == 0);
        Check(ClashOptimizer.Inspect(client, store, [prior[0] with { ObservedDirect = true }, prior[2]], nodes).Nodes.Length == 0);
        var plan = Plan();
        Check(plan.Client == client && plan.Nodes.Length == 2 && !File.Exists(file));
        File.WriteAllText(current, selected.Replace("current: abc", "current: def"));
        Check(await Change(plan) == DirectOutcome.Changed && !File.Exists(file));
        File.WriteAllText(current, selected);
        Check(await Change(plan, false) == DirectOutcome.RolledBack);
        Check(!File.Exists(file) && File.ReadAllText(gate) == runtime);
        Check(await Change(plan) == DirectOutcome.Applied && Plan().Active);
        var rules = ClashProfile.Values(ClashProfile.Map(File.ReadAllText(file)), "prepend");
        Check(rules.SequenceEqual(plan.Nodes.Select(ClashProfile.Rule)));
        Check(await Change(Plan(false)) == DirectOutcome.Restored && !File.Exists(file));
        Check(File.ReadAllText(gate) == runtime);
        var overlay = "# own rules\nappend:\n  - MATCH,other\ndelete: []\n";
        File.WriteAllText(file, overlay);
        Check(await Change(Plan(false, true)) == DirectOutcome.Applied);
        Check(Plan(false, true) is { Active: true, Path: Route.Proxy });
        Check(await Change(Plan(false, true)) == DirectOutcome.Restored && File.ReadAllText(file) == overlay);
        File.WriteAllText(options, "diffWorkDir: true\n");
        gate = Path.Combine(dir, "work", "abc", "config.yaml");
        File.WriteAllText(gate, runtime);
        Check(client.Paths().Runtime == gate);
        Check(await Change(Plan()) == DirectOutcome.Applied);
        File.AppendAllText(file, "# manual edit\n");
        try { Plan(); throw new Exception("manual changes accepted"); } catch (InvalidDataException) { }
        File.WriteAllText(current, selected.Replace("abc", "../bad"));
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
        using var json = JsonDocument.Parse(buffer.AsMemory(0, frame.Count));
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
    var relay = new ProbeNode("relay-hk", "t-hk-01", new("wss://relay-hk.example/relay/v1"));
    var service = new ProbeNode("relay-service", "c-de-01", new("wss://service.example/relay/v1"));
    var nodes = new[] { relay, service };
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
        DirectPlan Plan() => ClashOptimizer.Inspect(client, store, [], nodes);
        Task<DirectOutcome> Change(DirectPlan plan, bool pass = true) =>
            ClashOptimizer.ChangeAsync(store, plan, (_, _) => Task.CompletedTask,
                (text, _) => { Check(File.ReadAllText(gate) == text); return Task.CompletedTask; },
                _ => Task.FromResult(pass));
        var plan = Plan();
        Check(plan is { SwitchMode: true } && plan.Nodes.Length == 2);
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
        Check(await Change(plan with { Nodes = [service] }) == DirectOutcome.Applied);
        Check(ClashProfile.Values(ClashProfile.Map(File.ReadAllText(overlay)), "+rules")
            .SequenceEqual([ClashProfile.Rule(service)]));
        Check(Plan() is { Restore: true, Active: true, SwitchMode: true });
        Check(await Change(Plan()) == DirectOutcome.Restored);
        Restored();
        var existing = selected.Replace("id: abc\n    override: []", "id: abc\n    override:\n      - own");
        const string local = "items:\n  - id: own\n    ext: yaml\n";
        File.WriteAllText(profiles, existing);
        File.WriteAllText(registry, local);
        File.WriteAllText(gate, "rules:\n  - " + ClashProfile.Rule(relay) + "\n  - MATCH,other\n");
        var conflict = Plan();
        Check(conflict is { SwitchMode: false } && conflict.Nodes.Length == 1 && conflict.Nodes[0].Matches(service));
        Check(await Change(Plan()) == DirectOutcome.Applied);
        Check(await Change(Plan()) == DirectOutcome.Restored);
        Check(File.ReadAllText(profiles) == existing && File.ReadAllText(registry) == local);
        Console.WriteLine("PASS: Sparkle without physical samples, global mode, profile switch, rollback and restore.");
    }
    finally { test.Delete(true); }
}
