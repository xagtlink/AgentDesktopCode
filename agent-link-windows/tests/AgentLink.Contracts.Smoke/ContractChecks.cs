using System.Text.Json.Nodes;
using AgentLink;

internal static class ContractChecks
{
    internal static void Run(string mode)
    {
        switch (mode)
        {
            case "contract-member-phones": MemberPhonesCheck(); break;
            case "contract-pipe-contention": PipeContentionCheck.RunAsync().GetAwaiter().GetResult(); break;
            case "contract-large-workspaces": LargeWorkspaceCheck.RunAsync().GetAwaiter().GetResult(); break;
            case "contract-awake": AwakeCheck(); break;
            case "contract-screen-input": ScreenInputAsync().GetAwaiter().GetResult(); break;
            case "contract-relay-lines": RelayLines(); break;
            case "contract-relay-invite": RelayInvite(); break;
            case "contract-relay-latency": RelayLatencyCheck(); break;
            case "contract-launch-scopes": LaunchScopesCheck(); break;
            case "contract-phone-workspaces": PhoneWorkspaceCheck.Run(); break;
            case "contract-local-schedule-grant": LocalScheduleGrantCheck.RunAsync().GetAwaiter().GetResult(); break;
            case "contract-schedule-transfer": ScheduleTransferCheck.RunAsync().GetAwaiter().GetResult(); break;
            case "contract-agent-installation": AgentInstallationCheck.Run(); break;
            case "contract-menu-model": MenuModel(); break;
            case "contract-quick-configuration": QuickConfiguration(); break;
            case "contract-update-schedule": WindowsUpdateScheduleCheck.Run(); break;
            case "contract-chatgpt-credentials": ChatGptCredentialsCheck(); break;
            case "contract-member-logout": MemberLogoutCheck(); break;
            case "contract-session-approvals": SessionApprovalsCheck.Run(); break;
            default: throw new ArgumentException("Unknown contract case.");
        }
        Console.WriteLine($"PASS: {mode}.");
    }

    private static void AwakeCheck()
    {
        static void Check(bool value)
        {
            if (!value) throw new InvalidOperationException("Awake lease mismatch");
        }
        var root = Directory.CreateTempSubdirectory();
        var path = Path.Combine(root.FullName, "awake.json");
        var calls = new List<(int Thread, uint Flags)>();
        uint Power(uint flags) { calls.Add((Environment.CurrentManagedThreadId, flags)); return 1; }
        try
        {
            DateTimeOffset? end;
            using (var first = new LinkAwakeLease(path, () => false, Power, () => { }))
            {
                Check(first.Set(30).Until != null);
                end = first.Set(1440).Until;
                Check(end > DateTimeOffset.UtcNow.AddHours(23));
            }
            Check(calls.Count == 2 && calls[0].Thread == calls[1].Thread &&
                calls[0].Flags == 0x80000003 && calls[1].Flags == 0x80000000);
            var locked = false;
            using (var second = new LinkAwakeLease(path, () => Volatile.Read(ref locked), Power, () => { }))
            {
                Check(SpinWait.SpinUntil(() => second.State.Until == end, 2000));
                Check(second.Set(0).Until == null);
                Check(second.Set(15).Until != null);
                Volatile.Write(ref locked, true);
                Check(SpinWait.SpinUntil(() => second.State.Until == null, 7000));
                Check(second.Set(15).Until == null);
            }
            Check(calls.Count == 6);
            File.WriteAllBytes(path, System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(
                new AwakeState(15, DateTimeOffset.UtcNow.AddSeconds(1))));
            using (var last = new LinkAwakeLease(path, () => false, Power, () => { }))
            {
                Check(SpinWait.SpinUntil(() => last.State.Until != null, 800));
                Check(SpinWait.SpinUntil(() => last.State.Until == null, 2500));
            }
            Check(calls.Count == 8);
            using var denied = new LinkAwakeLease(null, () => false, _ => 0, () => { });
            Check(denied.Set(30).Until == null);
        }
        finally { File.Delete(path); root.Delete(); }
    }

    private static async Task ScreenInputAsync()
    {
        static void Assert(bool value)
        {
            if (!value) throw new Exception("Screen input contract failed.");
        }
        ScreenDpiCheck.Run();
        Assert(new ScreenClick(0, 1, false).Valid && !new ScreenClick(1.1, 0, false).Valid &&
            !new ScreenClick(double.NaN, 0, true).Valid);
        for (uint count = 0; count <= 3; count++)
        {
            bool released = false, rejected = false;
            try { LinkScreenService.CheckResult(count, 3, () => released = true); }
            catch (LinkScreenService.InputRejected) { rejected = true; }
            Assert(rejected == (count != 3) && released == (count == 2));
        }
        using var service = new LinkScreenService();
        Assert(service.Admin.State == "off" && !await service.Admin.TryForwardAsync(new(.5, .5, false)));
        using var client = new HttpClient(new HttpClientHandler { UseProxy = false });
        client.BaseAddress = new Uri(service.TryStart()!);
        // Deliberately invalid coordinates never move the user's mouse.
        using var content = new StringContent("""{"kind":"click","x":-1,"y":0}""");
        using var denied = await client.PostAsync("/input", content);
        Assert((int)denied.StatusCode == 403);
        service.GatewayPid = Environment.ProcessId;
        using var invalid = await client.PostAsync("/input", content);
        Assert((int)invalid.StatusCode is 400 or 428 && !(await invalid.Content.ReadAsStringAsync()).Contains("applied"));
        Assert(await AdminClicks.RunAsync("invalid", "0") != 0);
    }

    private static void ChatGptCredentialsCheck()
    {
        var dir = Path.Combine(Path.GetTempPath(), "Agent Link chatgpt smoke", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var file = Path.Combine(dir, "env.properties");
        var id = Guid.NewGuid().ToString("N").ToUpperInvariant();
        var original = new byte[] { 0xEF, 0xBB, 0xBF }
            .Concat(System.Text.Encoding.UTF8.GetBytes("OTHER=保留\r\nKEEP=1\r\nXAGT_CHATGPT_" + new string('A', 32) + "=old\r\n"))
            .ToArray();
        try
        {
            File.WriteAllBytes(file, original);
            var profile = new ChatGptProfile("http://127.0.0.1:41001",
                "xgr-" + Convert.ToBase64String(System.Security.Cryptography.RandomNumberGenerator.GetBytes(24))
                    .Replace('+', '-').Replace('/', '_').TrimEnd('='),
                ["xagt_list_targets", "xagt_list_sessions", "xagt_get_activity"],
                "xgrd-" + Guid.NewGuid(), DateTimeOffset.UtcNow.AddDays(5).ToString("O"));
            ChatGptCredentials.Change(id, profile, file);
            var current = Path.Combine(dir, "current.properties");
            if (ChatGptCredentials.ResolveFile(null, null, current, file) != current ||
                ChatGptCredentials.ResolveFile(id, null, current, file) != file ||
                ChatGptCredentials.ResolveFile(id, current, current, file) != current)
                throw new InvalidOperationException("New, legacy or explicit profile path is wrong.");
            ChatGptCredentials.Change(new string('B', 32), profile, current);
            if (ChatGptCredentials.ResolveFile(id, null, current, file) != file ||
                ChatGptCredentials.ResolveFile(new string('B', 32), null, current, file) != current)
                throw new InvalidOperationException("Coexisting profiles were not resolved by id.");
            var written = File.ReadAllBytes(file);
            if (!written.AsSpan(0, original.Length).SequenceEqual(original))
                throw new InvalidOperationException("ChatGPT credential update did not preserve existing bytes.");
            var line = System.Text.Encoding.ASCII.GetString(written, original.Length, written.Length - original.Length);
            if (!line.StartsWith("XAGT_CHATGPT_" + id + "=", StringComparison.Ordinal) || !line.EndsWith('\n') ||
                line.Contains('\r'))
                throw new InvalidOperationException("ChatGPT credential row format is wrong.");
            try { ChatGptCredentials.Change(id, profile, file); throw new InvalidOperationException("Duplicate row accepted."); }
            catch (IOException) { }
            if (!File.ReadAllBytes(file).AsSpan().SequenceEqual(written))
                throw new InvalidOperationException("Duplicate failure modified the credential file.");
            var access = new FileInfo(file).GetAccessControl()
                .GetAccessRules(true, true, typeof(System.Security.Principal.SecurityIdentifier))
                .Cast<System.Security.AccessControl.FileSystemAccessRule>().ToArray();
            if (access.Length == 0 || access.Any(rule => rule.IsInherited))
                throw new InvalidOperationException("Credential file retained inherited access.");
            ChatGptCredentials.Change(id, null, file);
            if (!File.ReadAllBytes(file).AsSpan().SequenceEqual(original))
                throw new InvalidOperationException("Credential removal did not restore existing bytes.");
            ChatGptCredentials.Change(id, null, file);
        }
        finally { Directory.Delete(dir, recursive: true); }
    }

    private static void MemberPhonesCheck()
    {
        static JsonObject Row(string id, string kind = "phone") => new()
        {
            ["kind"] = kind, ["deviceId"] = id, ["name"] = "Phone", ["platform"] = "ios", ["presence"] = "offline"
        };
        var phones = MemberPhone.FromRows([Row("a"), Row("desktop", "pc"), Row("b"), Row("a"), Row("")]);
        if (phones.Length != 2 || phones[0].Name == phones[1].Name || phones[0].Key != MemberPhone.KeyFor("a") ||
            phones[0].Key == phones[1].Key || phones[1].Presence != "离线" || phones[1].Platform != "iOS")
            throw new InvalidOperationException("Member phone identity or visibility changed.");

        const string android = "Android · Test Phone · Example M42";
        var generic = new MemberPhone(MemberPhone.KeyFor("test"), "Android phone", "Android", "在线");
        if (PhoneCaption.For(generic, android) != new PhoneCaption("Test Phone", "Android · Example M42") ||
            PhoneCaption.For(generic with { DirectoryName = "工作手机" }, android) != new PhoneCaption("工作手机", "Android · Example M42") ||
            PhoneCaption.For(generic with { DirectoryName = "Android · New · Example M43" }, android) != new PhoneCaption("New", "Android · Example M43") ||
            PhoneCaption.For(null, android) != new PhoneCaption("Test Phone", "Android · Example M42") ||
            PhoneCaption.For(generic, "Control") != new PhoneCaption("Android 手机", "暂无型号") ||
            PhoneCaption.For(generic, "iOS · Example i1").Detail.Contains("Example") ||
            PhoneCaption.For(null, "iOS · Example i1") != new PhoneCaption("Example i1", "iOS") ||
            PhoneCaption.For(phones[0], "原生 iPhone").Detail == PhoneCaption.For(phones[1], "原生 iPhone").Detail)
            throw new InvalidOperationException("Phone alias, hardware model or fallback mismatch.");

        var duplicate = generic with { DuplicateName = true };
        var paired = PhoneChoice.For("grant", duplicate, "已配对", android);
        var other = PhoneChoice.For("member:" + phones[0].Key, phones[0] with { DirectoryName = "iOS · Example i1" }, "未配对");
        var legacy = PhoneChoice.For("legacy-12345678", null, "已配对", android);
        if (paired.Key != "grant" || paired.Name != "Test Phone · #" + generic.Key[..6] ||
            paired.Detail != "Android · Example M42" || paired.Status != "已配对" ||
            other.Key != "member:" + phones[0].Key || other.Title != "Example i1" || other.Status != "未配对" ||
            legacy.Title != paired.Title || legacy.ShortId != "#12345678" ||
            PhoneChoice.For("grant", null, "已配对", android, generic.Key).ShortId != paired.ShortId ||
            PhoneChoice.For("grant", generic, "已配对", "Control").Detail != "暂无型号" ||
            PhoneChoice.For("other", phones[1], "待确认").ShortId == other.ShortId)
            throw new InvalidOperationException("Phone picker lost the model, short ID or selection key.");

        var local = Row("registered", "pc");
        local["thisDevice"] = true;
        local["name"] = "Home";
        var same = Row("agent:here", "pc");
        var remote = Row("remote", "pc");
        remote["agentInstanceId"] = "there";
        remote["name"] = "Home";
        var repeated = Row("another-record", "pc");
        repeated["agentInstanceId"] = "there";
        var revoked = Row("revoked");
        revoked["authorization"] = "revoked";
        var inactive = Row("old", "pc");
        inactive["presence"] = "revoked";
        var directory = MemberPhones.FromRows("account", "here",
            [local, same, remote, repeated, revoked, inactive, Row("file:entry"), Row("a"), Row("a")]);
        if (directory.Computers.Length != 2 || !directory.Computers[0].Local || directory.Computers[1].Local ||
            directory.Computers.Any(pc => pc.Name != "Home") || directory.Items.Length != 1 ||
            PhoneCaption.For(directory.Items[0], "iOS · Example i1", showShortId: true).Detail != "iOS · #" + phones[0].Key[..6])
            throw new InvalidOperationException("Directory identity, filtering or display ID mismatch.");
        var fallback = MemberPhones.FromRows("account", "here", [remote], computersOnly: true);
        if (fallback.Computers.Length != 1 || fallback.Items.Length != 0 || fallback.Error == null)
            throw new InvalidOperationException("Lost computer-only directory fallback.");

        var now = DateTimeOffset.UtcNow;
        var testPhone = new JsonObject { ["state"] = "ACTIVE", ["lastSeenAt"] = now.ToUnixTimeMilliseconds() };
        if (!PhoneActivity.Connected(testPhone, true, now.AddSeconds(119)) ||
            PhoneActivity.Connected(testPhone, false, now) || PhoneActivity.Connected(testPhone, true, now.AddMinutes(2)) ||
            PhoneActivity.Connected(testPhone, true, now.AddMinutes(-1)))
            throw new InvalidOperationException("Phone activity is inconsistent with local connection freshness.");
        testPhone["grantActive"] = false;
        if (PhoneActivity.Connected(testPhone, true, now)) throw new InvalidOperationException("Expired grant online.");
        testPhone["lastSeenAt"] = long.MaxValue;
        if (PhoneActivity.LastSeen(testPhone) != null) throw new InvalidOperationException("Invalid timestamp accepted.");

        var repeats = PhoneActivity.PairingSuffixes([("phone", "b"), ("other", "c"), ("phone", "a"),
            ("phone", "a"), (null, "d"), (null, "e")]);
        if (repeats.Count != 2 || repeats["a"] != "-1" || repeats["b"] != "-2")
            throw new InvalidOperationException("Repeated phone grants must remain distinguishable in any order.");
    }

    private static void MemberLogoutCheck()
    {
        var dir = Path.Combine(Path.GetTempPath(), "Agent Link logout smoke", Guid.NewGuid().ToString("N"));
        var env = Path.Combine(dir, "protected", "pac-relay.env");
        var grant = Path.Combine(dir, "gateway", "windows-cloud-launch.json");
        Directory.CreateDirectory(Path.GetDirectoryName(grant)!);
        try
        {
            var logout = new MemberLogoutFiles(env, grant);
            if (logout.Pending) throw new InvalidOperationException("New state has a pending logout.");
            logout.Begin();
            File.WriteAllText(env, "rotated fixture credential");
            File.WriteAllText(env + ".dpapi", "sealed fixture credential");
            Directory.CreateDirectory(grant);

            // Recover using the on-disk marker after an interrupted cleanup.
            var restarted = new MemberLogoutFiles(env, grant);
            if (!restarted.Pending) throw new InvalidOperationException("Logout did not persist.");
            try { restarted.Complete(); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
            if (!restarted.Pending || File.Exists(env) || File.Exists(env + ".dpapi"))
                throw new InvalidOperationException("Partial cleanup lost the marker or retained credentials.");

            Directory.Delete(grant);
            File.WriteAllText(grant, "prior grant");
            restarted.Complete();
            if (restarted.Pending || File.Exists(grant))
                throw new InvalidOperationException("Retry did not clear the old grant and marker.");
        }
        finally { Directory.Delete(dir, recursive: true); }
    }

    private static void QuickConfiguration()
    {
        var current = new ManagedAgent("a", "codex", @"C:\work\alpha", @"C:\bin\codex.exe", "model-a",
            false, true, true, null, null, "route-a", ["model-a", "model-b"], "cc", CcAvailable: true);
        var standby = current with { Key = "b", Project = @"C:\work\beta", Enabled = false, Running = false };
        var status = new LinkStatus(true, "ready", "PC", null, 0, 0, null, null, null, true);
        var snapshot = new TraySnapshot(true, status, null, null, [], [], [current, standby]);
        var engine = TrayMenuModel.BuildConfiguration(snapshot).Single();
        if (engine.Text != "Codex" || engine.Children?.Count != 2 || engine.Detail?.Contains("model-a") != true)
            throw new InvalidOperationException("Expected grouped workspaces and current model");
        var actions = engine.Children[0].Children!;
        var defaultModel = actions.Single(e => e.Text == "模型").Children!.First();
        if (defaultModel.Action != "agentModel" || defaultModel.Value is not null)
            throw new InvalidOperationException("Default model must clear the override");
        var offline = TrayMenuModel.BuildConfiguration(snapshot with { Reachable = false }).Single();
        if (offline.Children![0].Children!.First().Enabled)
            throw new InvalidOperationException("Cached rows must not enable offline mutations");
        var usage = TrayMenuModel.BuildUsage(new("ready", [new("codex", 12, 300, 20)])).Single();
        if (usage.Badge != "codex" || usage.Detail?.Contains("300") != true || usage.Action is not null)
            throw new InvalidOperationException("Expected read-only usage");
    }

    private static void RelayLines()
    {
        const string route = """
            {"schemaVersion":"pac-relay/1","relay":{"serviceId":"svc-1","assignmentId":"asg-1","memberOrigin":"https://api.steercrew.com"},"personalHostId":"host-1","storeId":"store-1","certificateSha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
            """;
        if (!RelayContract.TryParseRouteLine(route, out var parsed) || parsed is null
            || parsed.ServiceId != "svc-1" || parsed.AssignmentId != "asg-1"
            || parsed.MemberOrigin != "https://api.steercrew.com"
            || parsed.CertificateSha256.Length != 64) throw new InvalidOperationException("route line rejected");

        const string setup = """
            {"schemaVersion":"pac-relay-setup/1","serviceId":"svc-1","assignmentId":"asg-1","memberOrigin":"https://api.steercrew.com"}
            """;
        if (RelayContract.TryParseRouteLine(setup, out _)) throw new InvalidOperationException("setup line accepted as route");
        if (RelayContract.TryParseRouteLine("Approve this computer at https://x: CODE", out _))
            throw new InvalidOperationException("approval line accepted as route");
        if (RelayContract.TryParseRouteLine("not json", out _)) throw new InvalidOperationException("noise accepted");

        const string approval = "Approve this computer at https://api.steercrew.com/member/device?userCode=ABCD-1234: ABCD-1234";
        if (!RelayContract.TryParseApprovalLine(approval, out var uri, out var code)
            || uri != "https://api.steercrew.com/member/device?userCode=ABCD-1234" || code != "ABCD-1234")
            throw new InvalidOperationException("approval line rejected");
        if (RelayContract.TryParseApprovalLine("Approve this computer at http://insecure: CODE", out _, out _))
            throw new InvalidOperationException("insecure approval uri accepted");
    }

    private static void RelayInvite()
    {
        var pin = new string('a', 64);
        var payload = JsonNode.Parse("""
            {"schemaVersion":"personal-pairing-invite/1","origin":"https://host.local:1",
             "origins":["https://host.local:1","https://192.168.1.2:1"],"personalHostId":"host-1",
             "storeId":"store-1","inviteId":"inv","inviteSecret":"sec","expiresAt":1,
             "certificateSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
             "certificatePem":"PEM"}
            """)!.AsObject();
        payload["certificateSha256"] = pin;
        var cap = JsonNode.Parse("""
            {"personalHostId":"host-1","storeId":"store-1","origin":"https://host.local:1",
             "certificateSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
            """);
        var route = new RelayRoute("svc-1", "asg-1", "https://api.steercrew.com",
            "host-1", "store-1", pin);

        if (!RelayContract.TryInjectRelay(payload, route, cap)) throw new InvalidOperationException("valid relay rejected");
        if (payload["relay"]?["serviceId"]?.GetValue<string>() != "svc-1"
            || payload["origins"] is not null) throw new InvalidOperationException("relay payload wrong");

        var mismatch = JsonNode.Parse("""
            {"schemaVersion":"personal-pairing-invite/1","origin":"https://host.local:1",
             "personalHostId":"host-1","storeId":"store-1","inviteId":"inv","inviteSecret":"sec",
             "expiresAt":1,"certificateSha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
            """)!.AsObject();
        if (RelayContract.TryInjectRelay(mismatch, route, cap)) throw new InvalidOperationException("mismatched pin injected");

        var wrongStore = new RelayRoute("svc-1", "asg-1", "https://api.steercrew.com", "host-1", "other", pin);
        var clean = JsonNode.Parse("""
            {"schemaVersion":"personal-pairing-invite/1","origin":"https://host.local:1","personalHostId":"host-1",
             "storeId":"store-1","inviteId":"inv","inviteSecret":"sec","expiresAt":1,
             "certificateSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
            """)!.AsObject();
        if (RelayContract.TryInjectRelay(clean, wrongStore, cap)) throw new InvalidOperationException("store mismatch injected");

        var httpRoute = new RelayRoute("svc-1", "asg-1", "http://api.steercrew.com", "host-1", "store-1", pin);
        if (RelayContract.TryInjectRelay(clean, httpRoute, cap)) throw new InvalidOperationException("http member origin injected");
    }

    private static void RelayLatencyCheck()
    {
        var measured = DateTimeOffset.Parse("2026-12-21T00:00:00.000Z", System.Globalization.CultureInfo.InvariantCulture);
        var samples = new Dictionary<string, int> { ["a"] = 81, ["b"] = 45, ["c"] = -1, ["d"] = 120 };
        if (RelayLatency.BestConnected(["a", "b"], samples, measured, measured.AddSeconds(300)) is not null)
            throw new InvalidOperationException("stale measurement accepted at cache boundary");
        if (RelayLatency.BestConnected(["a", "b"], samples, measured, measured.AddSeconds(299)) != 45)
            throw new InvalidOperationException("fresh minimum among connected nodes rejected");
        if (RelayLatency.BestConnected(["a", "d", "c"], samples, measured, measured.AddSeconds(1)) != 81)
            throw new InvalidOperationException("negative or unrelated sample affected minimum");
        if (RelayLatency.BestConnected([], samples, measured, measured) is not null ||
            RelayLatency.BestConnected(["a"], samples, null, measured) is not null)
            throw new InvalidOperationException("missing connection or timestamp returned latency");

        var parsed = JsonNode.Parse("""
            {"nodes":[{"nodeId":"a","latencyMs":81},{"nodeId":"b","latencyMs":null},
                      {"nodeId":"c","latencyMs":-1},{"nodeId":"d","latencyMs":120}],
             "measuredAt":"2026-12-21T00:00:00.000Z"}
            """);
        if (!RelayLatency.TryParseMeasure(parsed, out var next, out var at) ||
            at != measured || next.Count != 2 || next["a"] != 81 || next["d"] != 120)
            throw new InvalidOperationException("relay measure response parsed incorrectly");
        if (RelayLatency.TryParseMeasure(JsonNode.Parse("""{"nodes":[]}"""), out _, out _))
            throw new InvalidOperationException("measurement without timestamp accepted");
    }

    private static void LaunchScopesCheck()
    {
        if (ManagedAgent.DefaultSkipPermissions("claude") || ManagedAgent.DefaultSkipPermissions("Claude-Desktop") ||
            ManagedAgent.DefaultSkipPermissions(null) || !ManagedAgent.DefaultSkipPermissions("codex"))
            throw new InvalidOperationException("Unexpected registration permission defaults.");
        var catalog = JsonNode.Parse("""
            {"available":true,"backendStoreId":"backend-1","projects":[
              {"projectId":"proj-a","availability":"AVAILABLE"},
              {"projectId":"proj-b","availability":"UNAVAILABLE"},
              {"projectId":"proj-a","availability":"AVAILABLE"}],
             "engines":[
              {"engineId":"codex","availability":"AVAILABLE"},
              {"engineId":"pi","availability":"UNAVAILABLE"},
              {"engineId":"gemini","availability":"AVAILABLE"}],
             "backends":[
              {"available":true,"backendStoreId":"backend-2","projects":[{"projectId":"proj-c"}],
               "engines":[{"engineId":"claude"}]},
              {"available":false,"backendStoreId":"backend-3","projects":[{"projectId":"proj-d"}],
               "engines":[{"engineId":"codex"}]}]}
            """);
        var scopes = LaunchScopes.FromCatalog(catalog);
        // proj-b unavailable, pi unavailable, backend-3 offline, duplicate
        // proj-a deduped → 3 expressible scopes. Engine ids are backend-
        // declared — gemini scopes now flow like any community engine.
        if (scopes.Count != 3) throw new InvalidOperationException($"expected 3 scopes, got {scopes.Count}");
        if (!scopes.Any(s => s.BackendStoreId == "backend-1" && s.ProjectId == "proj-a" && s.EngineId == "codex")
            || !scopes.Any(s => s.BackendStoreId == "backend-1" && s.ProjectId == "proj-a" && s.EngineId == "gemini")
            || !scopes.Any(s => s.BackendStoreId == "backend-2" && s.ProjectId == "proj-c" && s.EngineId == "claude")
            || scopes.Any(s => s.EngineId == "pi")
            || scopes.Any(s => s.BackendStoreId == "backend-3"))
            throw new InvalidOperationException("scope filtering wrong");

        if (LaunchScopes.FromCatalog(null).Count != 0) throw new InvalidOperationException("null catalog not empty");
        if (LaunchScopes.FromCatalog(JsonNode.Parse("{\"available\":false}")).Count != 0)
            throw new InvalidOperationException("offline catalog not empty");

        // The directory can exceed one device's grant. The selected subset
        // is filtered separately for each phone.
        foreach (var count in new[] { 100, 101, 500, LaunchScopes.MaxPerGrant + 1 })
            if (LaunchScopes.FromCatalog(new StringBuilderCatalog(count, 1).Build()).Count != count)
                throw new InvalidOperationException($"Catalog lost projects at {count} entries.");
    }

    private static void MenuModel()
    {
        LinkStatus Status(bool ready = true, bool enabled = true, int devices = 0, int pending = 0,
            string? member = null, string? info = null) =>
            new(ready, ready ? "后台已就绪" : "正在启动", "PC-1", null, devices, pending,
                "host", "store", 100, enabled, member, info);

        TrayMenuEntry? Find(IReadOnlyList<TrayMenuEntry> entries, string action) =>
            entries.FirstOrDefault(e => e.Action == action)
            ?? entries.SelectMany(e => e.Children ?? []).FirstOrDefault(e => e.Action == action);

        // Unreachable: header + problem + refresh/global actions, no entity submenus.
        var offline = TrayMenuModel.Build(new(false, null, null, null, [], []));
        if (offline.Count != 6 || offline[0].Kind != TrayMenuEntryKind.Header || offline[0].Enabled
            || offline[1].Kind != TrayMenuEntryKind.Problem || offline[1].Action != "open"
            || offline.Any(e => e.Kind == TrayMenuEntryKind.Submenu)
            || Find(offline, "refresh") is null || Find(offline, "exit") is null)
            throw new InvalidOperationException("offline menu wrong");

        // Ready: header shows computer, lane and device count; problems surface;
        // pending pairing requests become an actionable drill-down submenu.
        var requests = JsonNode.Parse("""
            [{"pairingRequestId":"req-1","label":"iPhone-吴","checkWords":"BLUE-CAT","state":"PENDING"},
             {"pairingRequestId":"req-2","label":"旧请求","checkWords":"DONE","state":"APPROVED"}]
            """)!.AsArray();
        var ready = TrayMenuModel.Build(new(true, Status(devices: 2, pending: 1, member: "ERROR"), null, requests, [], []));
        if (!ready[0].Text.Contains("PC-1") || !ready[0].Text.Contains("2 台手机")
            || ready.Count(e => e.Kind == TrayMenuEntryKind.Problem) != 1)
            throw new InvalidOperationException("ready header/problems wrong");
        var pairing = ready.FirstOrDefault(e => e is { Kind: TrayMenuEntryKind.Submenu } && e.Text.Contains("配对请求"))
            ?? throw new InvalidOperationException("pairing submenu missing");
        var pairRows = pairing.Children!;
        if (pairRows.Count != 3 || pairRows[0].Enabled || !pairRows[0].Text.Contains("BLUE-CAT")
            || pairRows[1] is not { Action: "approve", Id: "req-1" }
            || pairRows[2] is not { Action: "reject", Id: "req-1" })
            throw new InvalidOperationException("pairing rows wrong");

        // Devices: ACTIVE marked online, inactive marked unavailable, label fallback.
        var devices = JsonNode.Parse("""
            [{"deviceGrantId":"g1","label":"iPhone-吴","state":"ACTIVE"},
             {"deviceGrantId":"g2-abcdefghij","state":"REVOKED"}]
            """)!.AsArray();
        var phone = TrayMenuModel.Build(new(true, Status(), devices, null, [], []))
            .First(e => e is { Kind: TrayMenuEntryKind.Submenu, Text: "手机连接" }).Children!;
        if (phone[0] is not { Kind: TrayMenuEntryKind.Submenu, Text: "iPhone-吴", Detail: "在线", DetailAccent: true }
            || phone[1].Kind != TrayMenuEntryKind.Separator
            || phone[0].Children!.FirstOrDefault(e => e.Text == "取消配对…") is not
                { Kind: TrayMenuEntryKind.Submenu } revoke
            || !revoke.Children!.Any(e => e is { Action: "revokeDevice", Id: "g1", Text: "确认取消配对" })
            || Find(phone, "inviteQr")!.Enabled == false || Find(phone, "inviteCopy")!.Enabled == false
            || Find(phone, "togglePhone") is not { Checked: true })
            throw new InvalidOperationException("device rows wrong");

        // Phone off: invites disabled, toggle unchecked, lane says closed.
        var off = TrayMenuModel.Build(new(true, Status(enabled: false), devices, null, [], []));
        var phoneOff = off.First(e => e is { Kind: TrayMenuEntryKind.Submenu, Text: "手机连接" }).Children!;
        if (!off[0].Text.Contains("连接已关闭") || Find(phoneOff, "inviteQr")!.Enabled
            || Find(phoneOff, "inviteCopy")!.Enabled || Find(phoneOff, "togglePhone") is not { Checked: false })
            throw new InvalidOperationException("disabled phone wrong");

        // Workers: each card drills into a per-agent page (CC-style entity rows):
        // attach/detach, engine test and workspace browse.
        var cards = new List<TrayWorkerCard>
        {
            new(@"D:\cards\pi.json", "Sage Pi", "sage-pi", "pi-workspace", @"D:\ws\pi"),
            new(@"D:\cards\codex.json", "Codex", "codex", "codex-proj"),
        };
        var agents = TrayMenuModel.Build(new(true, Status(), null, null, cards, [@"d:\CARDS\pi.json"]))
            .First(e => e is { Kind: TrayMenuEntryKind.Submenu, Text: "Agent" }).Children!;
        if (agents[0] is not { Kind: TrayMenuEntryKind.Submenu, Text: "Sage Pi", Detail: "接入中",
                Tint: "#6366F1", Badge: "sage-pi" }
            || agents[1] is not { Kind: TrayMenuEntryKind.Submenu, Text: "Codex", Detail: "codex · codex-proj",
                Badge: "codex" })
            throw new InvalidOperationException("agent card rows wrong");
        var sagePage = agents[0].Children!;
        if (!sagePage.Any(e => e.Action == "detachWorker")
            || !sagePage.Any(e => e is { Action: "testWorker", Id: @"D:\cards\pi.json" })
            || !sagePage.Any(e => e is { Action: "browseWorker", Id: @"D:\ws\pi", Enabled: true }))
            throw new InvalidOperationException("attached agent page wrong");
        var codexPage = agents[1].Children!;
        if (!codexPage.Any(e => e is { Action: "attachWorker", Id: @"D:\cards\codex.json" })
            || codexPage.Any(e => e.Action == "detachWorker")
            || codexPage.FirstOrDefault(e => e.Action == "browseWorker") is not { Enabled: false })
            throw new InvalidOperationException("unattached agent page wrong");
        if (Find(agents, "workerPick") is null || Find(agents, "openAgents") is null
            || Find(agents, "agentAdd") is null)
            throw new InvalidOperationException("agent section tail wrong");

        // Managed workspaces appear before cards: enable/disable switch,
        // approval-free CheckItem, engine test, workspace browse, remove.
        var managed = new List<ManagedAgent>
        {
            new("claude-abc12345", "claude", @"D:\ws\proj", @"C:\Tools\claude.exe", null,
                SkipPermissions: true, Enabled: true, Running: true,
                ConnectionId: "managed-claude-abc12345", Detail: null,
                CcRoute: "opencode-go", Models: ["deepseek-v4.1-flash"], Provider: "cc"),
            new("codex-def67890", "codex", @"D:\ws\old", null, "gpt-5.6-sol",
                SkipPermissions: false, Enabled: false, Running: false, null, "已停用", null, null, null),
        };
        var managedSection = TrayMenuModel.Build(new(true, Status(), null, null, [], [], managed))
            .First(e => e is { Kind: TrayMenuEntryKind.Submenu, Text: "Agent" });
        if (managedSection.Detail != "Claude · proj · 运行中")
            throw new InvalidOperationException("managed agent detail wrong: " + managedSection.Detail);
        var mrows = managedSection.Children!;
        if (mrows[0] is not { Kind: TrayMenuEntryKind.Submenu, Text: "Claude · proj", Detail: "运行中",
                Badge: "claude" }
            || mrows[1] is not { Kind: TrayMenuEntryKind.Submenu, Text: "Codex · old", Detail: "已停用" })
            throw new InvalidOperationException("managed agent rows wrong");
        var live = mrows[0].Children!;
        if (!live.Any(e => e is { Action: "agentDisable", Id: "claude-abc12345" })
            || live.FirstOrDefault(e => e.Action == "agentSkip") is not { Kind: TrayMenuEntryKind.CheckItem, Checked: true }
            || live.FirstOrDefault(e => e.Action == "agentTest") is not { Enabled: true }
            || live.FirstOrDefault(e => e.Action == "browseWorker") is not { Id: @"D:\ws\proj" }
            || !live.Any(e => e is { Action: "agentRemove", Id: "claude-abc12345" }))
            throw new InvalidOperationException("running managed page wrong");
        var stopped = mrows[1].Children!;
        if (!stopped.Any(e => e is { Action: "agentEnable", Id: "codex-def67890" })
            || stopped.FirstOrDefault(e => e.Action == "agentSkip") is not { Checked: false }
            || stopped.FirstOrDefault(e => e.Action == "agentTest") is not { Enabled: false })
            throw new InvalidOperationException("stopped managed page wrong");

        // Orphan current path still shows an attached row; empty shows the hint.
        var orphan = TrayMenuModel.Build(new(true, Status(), null, null, cards, [@"D:\gone\old.json"]))
            .First(e => e is { Kind: TrayMenuEntryKind.Submenu, Text: "Agent" }).Children!;
        if (orphan[0] is not { Kind: TrayMenuEntryKind.Submenu, Text: "old", Detail: "接入中" }
            || !orphan[0].Children!.Any(e => e.Action == "detachWorker"))
            throw new InvalidOperationException("orphan worker row wrong");
        var none = TrayMenuModel.Build(new(true, Status(), null, null, [], []))
            .First(e => e is { Kind: TrayMenuEntryKind.Submenu, Text: "Agent" }).Children!;
        if (none[0].Text != "尚未接入 Agent" || none[0].Enabled) throw new InvalidOperationException("empty workers wrong");

        // Member phases drive status text, action label and operation.
        var linked = TrayMenuModel.Build(new(true, Status(member: "LINKED"), null, null, [], []))
            .First(e => e is { Kind: TrayMenuEntryKind.Submenu, Text: "会员账号" }).Children!;
        if (linked[0].Text != "会员连接可用" || linked[0].Enabled
            || linked[1].Text != "退出登录" || linked[1].Id != "memberLogout")
            throw new InvalidOperationException("member linked wrong");
        var linking = TrayMenuModel.Build(new(true, Status(member: "LINKING", info: "ABCD-1234"), null, null, [], []))
            .First(e => e is { Kind: TrayMenuEntryKind.Submenu, Text: "会员账号" }).Children!;
        if (!linking[0].Text.Contains("ABCD-1234") || linking[1].Text != "取消" || linking[1].Id != "memberCancel")
            throw new InvalidOperationException("member linking wrong");
        var connecting = TrayMenuModel.Build(new(true, Status(member: "CONNECTING"), null, null, [], []))
            .First(e => e is { Kind: TrayMenuEntryKind.Submenu, Text: "会员账号" }).Children!;
        if (connecting[1].Enabled) throw new InvalidOperationException("member connecting should be disabled");
        var noneMember = TrayMenuModel.Build(new(true, Status(member: null, info: "此安装不包含会员连接组件"), null, null, [], []))
            .First(e => e is { Kind: TrayMenuEntryKind.Submenu, Text: "会员账号" }).Children!;
        if (noneMember[0].Text != "此安装不包含会员连接组件" || noneMember[1].Text != "登录会员"
            || noneMember[1].Id != "memberLogin") throw new InvalidOperationException("member none wrong");
    }

    private static readonly string[] EngineIds = ["codex", "claude", "pi", "macos", "sage-pi", "sage-codex"];

    private sealed class StringBuilderCatalog(int projects, int engines)
    {
        internal JsonNode Build()
        {
            var root = new JsonObject { ["available"] = true, ["backendStoreId"] = "backend-1" };
            var ps = new JsonArray();
            for (var p = 0; p < projects; p++) ps.Add(new JsonObject { ["projectId"] = $"proj-{p}" });
            var es = new JsonArray();
            for (var e = 0; e < engines; e++) es.Add(new JsonObject { ["engineId"] = EngineIds[e % EngineIds.Length] });
            root["projects"] = ps;
            root["engines"] = es;
            return root;
        }
    }
}
