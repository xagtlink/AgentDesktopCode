using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args is ["--screen-click-worker", var name, var parent])
            return AdminClicks.RunAsync(name, parent).GetAwaiter().GetResult();
        if (args is ["--bridge", var pipe, var capability])
            return WindowsTaskFiles.RunMcpAsync(pipe, capability).GetAwaiter().GetResult();
        if (args is ["--probe-update" or "--probe-seed", var operationId])
        {
            try { return WindowsGatewayProbe.RunAsync(operationId, seed: args[0] == "--probe-seed").GetAwaiter().GetResult() ? 0 : 1; }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidDataException
                or System.Security.Cryptography.CryptographicException or JsonException or Win32Exception
                or HttpRequestException or OperationCanceledException or InvalidOperationException) { return 1; }
        }
        if (args is ["--status"] or ["--stop"])
        {
            try
            {
                var reply = LinkProtocol.CallAsync(new(args[0] == "--status" ? "status" : "exit"))
                    .GetAwaiter().GetResult();
                return reply.Ok ? 0 : 1;
            }
            catch (TimeoutException) { return 2; }
            catch (IOException) { return 2; }
        }
        using var singleton = new Mutex(false, LinkProtocol.HostLock);
        try { if (!singleton.WaitOne(0)) return 0; }
        catch (AbandonedMutexException) { }
        try
        {
            if (WindowsSession.IsEnding || LinkUpdateTransition.IsHeld()) return 0;
            using var host = new LinkHost();
            host.RunAsync().GetAwaiter().GetResult();
            return 0;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException
            or InvalidDataException or System.Security.Cryptography.CryptographicException
            or JsonException or Win32Exception)
        {
            return 1;
        }
        finally { singleton.ReleaseMutex(); }
    }
}

internal sealed partial class LinkHost : IDisposable
{
    private const string OwnerRoot = "/api/v2/personal-access/";
    private static string InstallRoot => Path.GetFullPath(AppContext.BaseDirectory);
    private static string MemberOrigin =>
        Environment.GetEnvironmentVariable("AGENT_LINK_MEMBER_ORIGIN") is { Length: > 0 } configured
            && configured.StartsWith("https://", StringComparison.Ordinal)
            ? configured : "https://api.steercrew.com";
    private readonly CancellationTokenSource stop = new();
    private static HttpClient OwnerClient(int seconds) => new(new SocketsHttpHandler
    {
        UseProxy = false,
        AllowAutoRedirect = false,
        ConnectTimeout = TimeSpan.FromSeconds(2),
    }) { Timeout = TimeSpan.FromSeconds(seconds) };
    private readonly HttpClient owner = OwnerClient(5);
    private readonly HttpClient scheduleOwner = OwnerClient(55);
    private readonly HttpClient chatGptOwner = OwnerClient(60);
    private readonly string computer = Environment.MachineName;
    private readonly SemaphoreSlim mutations = new(1, 1);
    private readonly UpdateActivity updateActivity = new();
    private volatile PreparedUpdate? preparedUpdate;
    private bool gatewayStoppedForUpdate;
    private volatile bool identityLoadFailed;
    private volatile LinkStatus status;
    private LinkIdentity? identity;
    private volatile bool enabled;
    private volatile bool pairingApproval;
    private volatile Ports? ports;
    private string WorkerPathFile => Path.Combine(LinkProtocol.Root, "worker-card.path");
    private string AttachedFile => Path.Combine(LinkProtocol.Root, "worker-cards.json");
    private readonly Dictionary<string, WorkerCard> registered = new(StringComparer.Ordinal);
    private readonly ManagedAgents managed;
    private volatile IReadOnlyList<ManagedAgent>? startingAgents;
    private readonly SessionApprovals sessionApprovals;
    private readonly BundledPi bundledPi = new(InstallRoot);
    private readonly WorkspaceAccess workspaceAccess = new();
    private readonly ConnectorSupervisor connector;
    private readonly WindowsLinkFiles fileService;
    private readonly WindowsTaskFiles taskFiles;
    private readonly LinkScreenService screen = new(Path.Combine(LinkProtocol.Root, "awake.json"));
    internal LinkHost()
    {
        managed = new ManagedAgents(InstallRoot, OwnerAsync);
        sessionApprovals = new SessionApprovals(installRoot: InstallRoot, available: managed.IsEngineAvailable);
        connector = new ConnectorSupervisor(MemberOrigin, OwnerAsync,
            updateActivity: updateActivity);
        fileService = new WindowsLinkFiles(InstallRoot, MemberOrigin, updateActivity);
        taskFiles = new WindowsTaskFiles(fileService, updateActivity);
        status = NewStatus("正在启动");
    }

    private LinkStatus NewStatus(string message) => new(false, message, computer, null, 0, 0, null, null, null, enabled,
        MemberStateName(connector.GetSnapshot().Phase), null, PairingApprovalRequired: pairingApproval);

    internal async Task RunAsync()
    {
        var local = ServeAsync(stop.Token);
        var relay = connector.RunAsync(stop.Token);
        var files = fileService.RunAsync(stop.Token);
        var taskFileBroker = fileService.Installed ? taskFiles.RunAsync(stop.Token) : Task.CompletedTask;
        try
        {
            try
            {
                identity = LinkIdentity.Load();
                enabled = !File.Exists(Path.Combine(LinkProtocol.Root, "disabled"));
                pairingApproval = File.Exists(Path.Combine(LinkProtocol.Root, "pairing-approval"));
                await SuperviseAsync(stop.Token);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException
                or InvalidDataException or System.Security.Cryptography.CryptographicException or JsonException)
            {
                identityLoadFailed = identity == null;
                status = NewStatus("无法读取本机状态");
                await local;
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        finally
        {
            stop.Cancel();
            await bundledPi.StopAsync();
            await local;
            await relay;
            await files;
            try
            {
                await taskFileBroker;
                if (preparedUpdate is { } update &&
                    (gatewayStoppedForUpdate || identityLoadFailed && update.Ports is null) &&
                    LinkUpdateTransition.Matches(update.Receipt.OperationId))
                {
                    await managed.StopForUpdateAsync();
                    if (LinkUpdateTransition.Matches(update.Receipt.OperationId))
                        LinkIdentity.SaveAtomic(LinkUpdateTransition.StoppedReceipt,
                            JsonSerializer.SerializeToUtf8Bytes(update.Receipt, LinkProtocol.Json));
                }
            }
            catch (OperationCanceledException error)
            {
                throw new IOException("Windows update could not confirm process shutdown.", error);
            }
            finally
            {
                connector.Dispose();
                preparedUpdate?.Activity.Dispose();
            }
        }
    }

    private async Task SuperviseAsync(CancellationToken cancellation)
    {
        var delay = 1;
        while (!cancellation.IsCancellationRequested)
        {
            if (WindowsSession.IsEnding)
            {
                await Task.Delay(TimeSpan.FromSeconds(1), cancellation);
                continue;
            }
            var started = Stopwatch.GetTimestamp();
            try { await RunGatewayAsync(cancellation); }
            catch (Exception error) when (error is IOException or Win32Exception or InvalidOperationException
                or HttpRequestException or TimeoutException or JsonException
                || error is OperationCanceledException && !cancellation.IsCancellationRequested)
            {
                status = NewStatus("后台需要处理（" + error.GetType().Name + "）");
            }
            if (Stopwatch.GetElapsedTime(started) >= TimeSpan.FromMinutes(1)) delay = 1;
            await Task.Delay(TimeSpan.FromSeconds(delay), cancellation);
            delay = Math.Min(delay * 2, 30);
        }
    }

    private async Task RunGatewayAsync(CancellationToken cancellation)
    {
        var data = Path.Combine(LinkProtocol.Root, "gateway");
        Directory.CreateDirectory(data);
        var portsFile = Path.Combine(LinkProtocol.Root, "ports.json");
        var (chosen, persistPorts) = ResolvePorts(portsFile);

        var launch = ProcessInfo(Path.Combine(InstallRoot, "runtime", "gateway-node.exe"), data);
        launch.ArgumentList.Add("--import");
        launch.ArgumentList.Add(new Uri(Path.Combine(InstallRoot, "runtime", "await-parent.mjs")).AbsoluteUri);
        launch.ArgumentList.Add(Path.Combine(InstallRoot, "components", "gateway", "device-gateway.mjs"));
        using var certificate = identity!.Certificate();
        using var key = certificate.GetRSAPrivateKey() ?? throw new InvalidDataException("Missing TLS private key.");
        var origin = $"https://{computer}.local:{chosen.Phone}";
        // Materialize the legacy connector env file before the gateway boots:
        // its in-process connector adopts the session once (spec §10.1).
        MemberCredentials.EnsureMaterialized();
        var variables = launch.Environment;
        variables["DEVICE_GATEWAY_LOCAL_PI_MODEL"] = "1";
        // The phone's screen mirror lives in this process — the gateway
        // proxies /personal/v1/screen/* to the loopback-only service.
        if (screen.TryStart() is { } screenUrl)
            variables["DEVICE_GATEWAY_SCREEN_URL"] = screenUrl;
        if (Environment.GetEnvironmentVariable("NODE_EXTRA_CA_CERTS") is { Length: > 0 } caFile)
            variables["NODE_EXTRA_CA_CERTS"] = caFile;
        bundledPi.OwnerPort = chosen.Owner;
        variables["DEVICE_GATEWAY_NOTICE_PROPERTIES_FILE"] = ChatGptCredentials.NoticeFile();
        if (fileService.Installed && Environment.ProcessPath is { } hostExecutable)
        {
            variables["SAGE_LINK_FILE_SOCKET"] = taskFiles.PipePath;
            variables["SAGE_LINK_FILE_GATEWAY_KEY"] = taskFiles.GatewayKey;
            variables["SAGE_LINK_FILE_MCP"] = hostExecutable;
        }
        var acsUrl = Environment.GetEnvironmentVariable("DEVICE_GATEWAY_ACS_URL");
        if (string.IsNullOrWhiteSpace(acsUrl))
        {
            ConfigureLocalGateway(launch);
        }
        else
        {
            var acsToken = Environment.GetEnvironmentVariable("ACS_TOKEN");
            if (string.IsNullOrWhiteSpace(acsToken))
                throw new InvalidOperationException("Configured ACS requires ACS_TOKEN.");
            variables["DEVICE_GATEWAY_ACS_URL"] = acsUrl;
            variables["DEVICE_GATEWAY_ACS_HANDOFF_BRIDGE"] = "1";
            variables["DEVICE_GATEWAY_ACS_OWNER_TOKEN"] = acsToken;
            if (Environment.GetEnvironmentVariable("DEVICE_GATEWAY_DAILY_ORIGIN") is { } dailyOrigin)
                variables["DEVICE_GATEWAY_DAILY_ORIGIN"] = dailyOrigin;
        }
        variables["DEVICE_GATEWAY_DATA_DIR"] = data;
        variables["DEVICE_GATEWAY_PHONE_GROUPS"] = phoneGroups.FileName;
        variables["DEVICE_GATEWAY_WINDOWS_LINK"] = "1";
        variables["DEVICE_GATEWAY_WINDOWS_CLOUD_ORIGIN"] = MemberOrigin.TrimEnd('/');
        variables["DEVICE_GATEWAY_WINDOWS_CLOUD_SESSION"] = MemberCredentials.EnvFilePath;
        variables["DEVICE_GATEWAY_BIND"] = "::";
        variables["DEVICE_GATEWAY_PORT"] = chosen.Phone.ToString();
        variables["DEVICE_GATEWAY_OWNER_PORT"] = chosen.Owner.ToString();
        variables["DEVICE_GATEWAY_RELAY_PORT"] = chosen.Relay.ToString();
        variables["DEVICE_GATEWAY_HOOKS_PORT"] = chosen.Hooks.ToString();
        variables["DEVICE_GATEWAY_ORIGIN"] = origin;
        variables["DEVICE_GATEWAY_DISPLAY_NAME"] = computer;
        variables["DEVICE_GATEWAY_MDNS_NAME"] = computer;
        variables["DEVICE_GATEWAY_OWNER_TOKEN"] = identity.OwnerToken;
        variables["DEVICE_GATEWAY_OWNER_CLIENT_TOKEN"] = identity.ClientToken;
        variables["DEVICE_GATEWAY_STORE_KEY"] = identity.StoreKey;
        variables["DEVICE_GATEWAY_TLS_KEY"] = key.ExportPkcs8PrivateKeyPem();
        variables["DEVICE_GATEWAY_TLS_CERT"] = certificate.ExportCertificatePem();
        variables["DEVICE_GATEWAY_STOP_ON_STDIN_END"] = "1";
        variables["DEVICE_GATEWAY_PHONE_START_DISABLED"] = enabled ? "0" : "1";
        // Discovery pairing: default auto-approve; marker file opts the owner
        // into manual approval. Invite/QR pairing always approves — scanning
        // the QR is the approval.
        variables["DEVICE_GATEWAY_PAIRING_AUTO_APPROVE"] = pairingApproval ? "0" : "1";
        using var gateway = new OwnedProcess(launch);
        screen.GatewayPid = gateway.Process.Id;
        var stderr = DrainAsync(gateway.Process.StandardError);
        Task? stdout = null;
        try
        {
            using var startup = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
            startup.CancelAfter(TimeSpan.FromSeconds(12));
            await WaitForListenerAsync(gateway.Process.StandardOutput, chosen, startup.Token);
            stdout = DrainAsync(gateway.Process.StandardOutput);
            ports = chosen;
            managed.GatewayRestarted();
            sessionApprovals.Maintain(chosen.Hooks);
            await sessionApprovals.HealAsync(chosen.Hooks, cancellation);
            await mutations.WaitAsync(cancellation);
            try
            {
                registered.Clear();
                // The first reconciliation may probe hundreds of ledgers.
                // Let the tray read persisted registrations during that work
                // without enumerating children being added by the supervisor.
                startingAgents = managed.List();
                // The owner listener binds seconds after the announce line —
                // retry instead of treating the first refusal as fatal.
                for (var attempt = 0; ; attempt++)
                {
                    try { await RefreshAsync(gateway.Process.Id, cancellation); break; }
                    catch (Exception error) when ((error is HttpRequestException or IOException
                        || error is OperationCanceledException && !cancellation.IsCancellationRequested) && attempt < 30)
                    {
                        await Task.Delay(500, cancellation);
                    }
                }
                if (persistPorts) LinkIdentity.SaveAtomic(portsFile, JsonSerializer.SerializeToUtf8Bytes(chosen, LinkProtocol.Json));
            }
            finally
            {
                startingAgents = null;
                mutations.Release();
            }
            using var timer = new PeriodicTimer(TimeSpan.FromSeconds(3));
            var exited = gateway.Process.WaitForExitAsync(cancellation);
            var refreshFailures = 0;
            var lastHookHeal = DateTimeOffset.UtcNow;
            while (!exited.IsCompleted)
            {
                var tick = timer.WaitForNextTickAsync(cancellation).AsTask();
                if (await Task.WhenAny(tick, exited) == exited) break;
                await tick;
                if (DateTimeOffset.UtcNow - lastHookHeal >= TimeSpan.FromSeconds(15))
                {
                    lastHookHeal = DateTimeOffset.UtcNow;
                    await sessionApprovals.HealAsync(chosen.Hooks, cancellation);
                }
                await mutations.WaitAsync(cancellation);
                try
                {
                    if (!updateActivity.Held) await RefreshAsync(gateway.Process.Id, cancellation);
                    refreshFailures = 0;
                }
                // A transient owner-API failure must not kill a live gateway;
                // only surface it after ~30s of consecutive failures. HttpClient
                // timeouts surface as TaskCanceledException — equally transient.
                catch (Exception error) when (error is HttpRequestException or IOException
                    || error is OperationCanceledException && !cancellation.IsCancellationRequested)
                {
                    if (++refreshFailures >= 10)
                        status = NewStatus("后台刷新失败（" + error.GetType().Name + "）");
                }
                finally { mutations.Release(); }
            }
            await exited;
            managed.GatewayStopped();
            status = NewStatus($"后台网关已退出（{gateway.Process.ExitCode}），正在恢复");
        }
        finally
        {
            screen.GatewayPid = 0;
            screen.Admin.Disable();
            ports = null;
            if (preparedUpdate?.Receipt.GatewayPid == gateway.Process.Id && stop.IsCancellationRequested)
            {
                await gateway.StopForUpdateAsync(requireCleanExit: true);
                gatewayStoppedForUpdate = true;
            }
            else await gateway.StopAsync();
            await stderr;
            if (stdout is not null) await stdout;
        }
    }

    private static async Task WaitForListenerAsync(StreamReader output, Ports chosen, CancellationToken cancellation)
    {
        while (await output.ReadLineAsync(cancellation) is { } line)
        {
            if (!line.StartsWith('{')) continue;
            var item = JsonNode.Parse(line);
            if (item?["listener"]?.GetValue<string>() == "device-gateway" &&
                item?["port"]?.GetValue<int>() == chosen.Phone &&
                item?["owner"]?["port"]?.GetValue<int>() == chosen.Owner &&
                item?["relay"]?["port"]?.GetValue<int>() == chosen.Relay &&
                item?["hooks"]?["port"]?.GetValue<int>() == chosen.Hooks) return;
        }
        throw new IOException("Gateway exited before opening its listeners.");
    }

    private static async Task DrainAsync(StreamReader reader)
    {
        var buffer = new char[4096];
        while (await reader.ReadAsync(buffer) != 0) { }
    }

    internal static void ConfigureLocalGateway(ProcessStartInfo launch)
    {
        var variables = launch.Environment;
        variables["DEVICE_GATEWAY_PROFILE"] = "LOCAL_CLI";
        variables["DEVICE_GATEWAY_HOST_TERMINAL"] = "1";
        // ProcessInfo strips the parent environment. ConPTY must resolve powershell.exe
        // and the shell needs normal command lookup without inheriting other variables.
        var system = Environment.SystemDirectory;
        var path = Environment.GetEnvironmentVariable("PATH");
        variables["PATH"] = string.Join(Path.PathSeparator, new[]
        {
            Path.Combine(system, "WindowsPowerShell", "v1.0"), system, path
        }.Where(value => !string.IsNullOrWhiteSpace(value)));
        variables["PATHEXT"] = Environment.GetEnvironmentVariable("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD";
        variables["ComSpec"] = Path.Combine(system, "cmd.exe");
    }

    internal static ProcessStartInfo ProcessInfo(string file, string work)
    {
        var info = new ProcessStartInfo(file)
        {
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = work,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
        };
        info.Environment.Clear();
        string[] allowed = ["SystemRoot", "WINDIR", "SystemDrive", "TEMP", "TMP", "LOCALAPPDATA", "APPDATA",
            "USERPROFILE", "ProgramFiles", "ProgramFiles(x86)"];
        foreach (var name in allowed)
            if (Environment.GetEnvironmentVariable(name) is { } value) info.Environment[name] = value;
        return info;
    }

    internal static (Ports Ports, bool Persist) ResolvePorts(string file)
    {
        // A port cache is a dial hint, never installation identity. Invalid
        // JSON, a partial upgrade or a conflicting listener must not wedge Link.
        Ports? prior = null;
        if (File.Exists(file))
        {
            try { prior = JsonSerializer.Deserialize<Ports>(File.ReadAllBytes(file), LinkProtocol.Json); }
            catch (JsonException) { }
        }
        if (prior == null || prior.Phone == prior.Owner || !Usable(prior.Phone) || !Usable(prior.Owner))
            return (AllocatePorts(), true);
        var used = new HashSet<int> { prior.Phone, prior.Owner };
        int Auxiliary(int port)
        {
            if (!used.Contains(port) && Usable(port)) { used.Add(port); return port; }
            for (var i = 0; i < 8; i++)
            {
                var next = FreeLoopbackPort();
                if (used.Add(next)) return next;
            }
            throw new IOException("无法分配本机端口");
        }
        var chosen = prior with { Relay = Auxiliary(prior.Relay), Hooks = Auxiliary(prior.Hooks) };
        return (chosen, chosen != prior);

        static bool Usable(int port) => port is >= 1024 and <= 65535 && PortFree(port);
    }

    internal static Ports AllocatePorts()
    {
        for (var attempt = 0; ; attempt++)
        {
            using var phone = new TcpListener(IPAddress.IPv6Any, 0);
            using var owner = new TcpListener(IPAddress.Loopback, 0);
            using var relay = new TcpListener(IPAddress.Loopback, 0);
            using var hooks = new TcpListener(IPAddress.Loopback, 0);
            phone.Server.DualMode = true;
            phone.ExclusiveAddressUse = owner.ExclusiveAddressUse =
                relay.ExclusiveAddressUse = hooks.ExclusiveAddressUse = true;
            phone.Start();
            owner.Start();
            relay.Start();
            hooks.Start();
            var chosen = new Ports(((IPEndPoint)phone.LocalEndpoint).Port,
                ((IPEndPoint)owner.LocalEndpoint).Port, ((IPEndPoint)relay.LocalEndpoint).Port,
                ((IPEndPoint)hooks.LocalEndpoint).Port);
            if (chosen.Phone != chosen.Owner && chosen.Phone != chosen.Relay
                && chosen.Phone != chosen.Hooks && chosen.Owner != chosen.Relay
                && chosen.Owner != chosen.Hooks && chosen.Relay != chosen.Hooks) return chosen;
            if (attempt == 7) throw new IOException("无法分配本机端口");
        }
    }

    private static bool PortFree(int port)
    {
        try
        {
            // An IPv6 wildcard can bind alongside an existing IPv4
            // loopback listener on Windows. Check both endpoints explicitly.
            using (var local = new TcpListener(IPAddress.Loopback, port) { ExclusiveAddressUse = true })
                local.Start();
            using var listener = new TcpListener(IPAddress.IPv6Any, port) { ExclusiveAddressUse = true };
            listener.Server.DualMode = true;
            listener.Start();
            return true;
        }
        catch (SocketException) { return false; }
    }

    private static int FreeLoopbackPort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0) { ExclusiveAddressUse = true };
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }

    private static string? LanAddress()
    {
        var candidates = NetworkInterface.GetAllNetworkInterfaces()
            .Where(nic => nic.OperationalStatus == OperationalStatus.Up &&
                nic.NetworkInterfaceType is NetworkInterfaceType.Ethernet or NetworkInterfaceType.Wireless80211);
        foreach (var nic in candidates)
        {
            var ip = nic.GetIPProperties();
            if (!ip.GatewayAddresses.Any(g => g.Address.AddressFamily == AddressFamily.InterNetwork)) continue;
            foreach (var item in ip.UnicastAddresses)
            {
                var bytes = item.Address.GetAddressBytes();
                if (bytes.Length == 4 && bytes[0] != 127 && !(bytes[0] == 169 && bytes[1] == 254) &&
                    !(bytes[0] == 198 && bytes[1] is 18 or 19)) return item.Address.ToString();
            }
        }
        return null;
    }

    private async Task<JsonNode?> OwnerAsync(HttpMethod method, string route, object? body, CancellationToken cancellation)
    {
        var active = ports ?? throw new IOException("Gateway is unavailable.");
        using var req = new HttpRequestMessage(method, $"http://127.0.0.1:{active.Owner}{OwnerRoot}{route}");
        req.Headers.Authorization = new("Bearer", identity!.OwnerToken);
        req.Headers.Add("X-Client-Session", identity.ClientToken);
        if (body is not null) req.Content = System.Net.Http.Json.JsonContent.Create(body);
        var client = route is "workbench-member" or "workbench-bots" or "local-schedules" or "local-pi-model"
            or "relay-nodes/measure"
            || route == ScheduleTransferRequests.Route || route.StartsWith(ScheduleTransferRequests.Route + "/", StringComparison.Ordinal)
            ? scheduleOwner
            : route == "account-usage" || route.StartsWith("mcp-readers", StringComparison.Ordinal)
                || route.StartsWith("xagt-peers", StringComparison.Ordinal) || route.StartsWith("xagt-materials", StringComparison.Ordinal)
                || route == "mcp-reader-choices"
                ? chatGptOwner : owner;
        using var response = await client.SendAsync(req, cancellation);
        var text = await response.Content.ReadAsStringAsync(cancellation);
        var node = string.IsNullOrWhiteSpace(text) ? null : JsonNode.Parse(text);
        if (!response.IsSuccessStatusCode)
            throw new HttpRequestException(node?["code"]?.GetValue<string>() ?? $"HTTP {(int)response.StatusCode}");
        return node;
    }

    private async Task RefreshAsync(int gatewayPid, CancellationToken cancellation)
    {
        await RefreshWorkerAsync(cancellation);
        var devices = await OwnerAsync(HttpMethod.Get, "devices", null, cancellation) as JsonArray;
        var inactivePrivate = InactivePhoneWorkspaces(devices);
        await managed.ReconcileAsync(cancellation, inactivePrivate);
        var cap = await OwnerAsync(HttpMethod.Get, "capabilities", null, cancellation);
        var workspaceCatalog = cap?["localSource"];
        var available = LaunchScopes.FromCatalog(workspaceCatalog).ToHashSet();
        await ApplyPhoneDirectoriesAsync(devices, cancellation);
        RefreshPhoneGroups(workspaceCatalog, available, devices);
        if (managed.SetPreparedRoutes(PreparedRoutes(devices)))
        {
            await managed.ReconcileAsync(cancellation, InactivePhoneWorkspaces(devices));
            cap = await OwnerAsync(HttpMethod.Get, "capabilities", null, cancellation) ?? cap;
            devices = await OwnerAsync(HttpMethod.Get, "devices", null, cancellation) as JsonArray ?? devices;
            workspaceCatalog = cap?["localSource"] ?? workspaceCatalog;
            available = LaunchScopes.FromCatalog(workspaceCatalog).ToHashSet();
            RefreshPhoneGroups(workspaceCatalog, available, devices);
        }
        foreach (var key in workspaceAccess.Pending.ToArray())
        {
            var agent = managed.List().FirstOrDefault(row => row.Key == key);
            if (agent is null || !agent.Enabled) { workspaceAccess.SetPending(key, false); continue; }
            if (ScopeFor(agent, workspaceCatalog, available) is not { } scope) continue;
            workspaceAccess.Set(scope, true, devices);
            workspaceAccess.SetPending(key, false);
        }
        var scopesSynced = await SyncWorkspaceAccessAsync(available, devices, cancellation);
        if (scopesSynced && devices != null)
        {
            devices = await OwnerAsync(HttpMethod.Get, "devices", null, cancellation) as JsonArray ?? devices;
            await PublishPhoneGroupsAsync(devices, cancellation);
            await RefreshDirectoryRequestsAsync(devices, cancellation);
        }
        var requests = await OwnerAsync(HttpMethod.Get, "pairing-requests", null, cancellation) as JsonArray;
        var member = connector.GetSnapshot();
        var message = !enabled ? "手机连接已关闭" : scopesSynced ? "后台已就绪" : "手机授权同步暂未完成";
        status = new(true, message, computer,
            LanAddress() is { } ip ? $"https://{ip}:{ports!.Phone}" : cap?["origin"]?.GetValue<string>(),
            devices?.Count(d => d?["state"]?.GetValue<string>() == "ACTIVE") ?? 0,
            requests?.Count(d => d?["state"]?.GetValue<string>() == "PENDING") ?? 0,
            cap?["personalHostId"]?.GetValue<string>(), cap?["storeId"]?.GetValue<string>(), gatewayPid, enabled,
            MemberStateName(member.Phase), member.UserCode ?? member.Detail
                ?? (!member.PackagePresent ? "此安装不包含会员连接组件" : null),
            cap?["dailyOrigin"]?.GetValue<string>(), pairingApproval,
            cap?["acsSessionCreate"]?.GetValue<bool>() == true,
            cap?["localSchedules"]?.GetValue<bool>() == true,
            member.Qr, member.SignedIn, devices?.Count(LinkProtocol.OccupiesPairingSlot), member.EmailPending,
            DirectoryRequests: directoryRequests);
    }

    private async Task<bool> SyncWorkspaceAccessAsync(IReadOnlySet<LaunchScope> available, JsonArray? devices, CancellationToken cancellation)
    {
        var selected = workspaceAccess.Read(devices);
        var dynamicByDevice = new Dictionary<string,IReadOnlySet<string>>(StringComparer.Ordinal);
        foreach (var device in devices?.OfType<JsonObject>() ?? [])
            if ((string?)device["deviceGrantId"] is { Length: > 0 } deviceId)
                dynamicByDevice[deviceId] = phoneGroups.PreparedProjectIds(deviceId, device);
        IEnumerable<LaunchScope> PrivateScopes(string device) =>
            phoneGroups.Scopes(device).Concat(available.Where(scope =>
                dynamicByDevice.GetValueOrDefault(device)?.Contains(scope.ProjectId) == true));
        var synced = true;
        foreach (var (deviceId, body) in DeviceScopeSync.Changes(selected, available, devices, PrivateScopes,
            phoneGroups.Restricted))
        {
            try
            {
                await OwnerAsync(HttpMethod.Put, $"devices/{Uri.EscapeDataString(deviceId)}/scope", body, cancellation);
            }
            catch (HttpRequestException)
            {
                // Refresh retries against the newest grant revision.
                synced = false;
            }
        }
        return synced;
    }

    private static LaunchScope? ScopeFor(ManagedAgent agent, JsonNode? source, IReadOnlySet<LaunchScope> available)
    {
        var store = agent.BackendStoreId;
        if (store is null)
        {
            if (agent.ConnectionId is null || source is not JsonObject catalog) return null;
            var backends = catalog["backends"] is JsonArray list ? list.OfType<JsonObject>() : [catalog];
            store = backends.FirstOrDefault(row => row["connectionId"]?.GetValue<string>() == agent.ConnectionId)
                ?["backendStoreId"]?.GetValue<string>();
        }
        var project = ManagedAgents.ProjectId(agent.Project);
        if (store is null) return null;
        var scope = new LaunchScope(store, project, agent.Engine);
        return available.Contains(scope) ? scope : null;
    }

    private static string MemberStateName(ConnectorSupervisor.Phase phase) => phase switch
    {
        ConnectorSupervisor.Phase.Linking => "LINKING",
        ConnectorSupervisor.Phase.Ready => "LINKED",
        ConnectorSupervisor.Phase.Failed => "ERROR",
        ConnectorSupervisor.Phase.Starting => "CONNECTING",
        _ => "NONE",
    };

    private static async Task<WorkerCard> LoadWorkerAsync(string path, CancellationToken cancellation)
    {
        if (!Path.IsPathFullyQualified(path) || path.StartsWith(@"\\") || path.Length > 1024)
            throw new IOException("Expected a local worker card.");
        using var stream = File.OpenRead(path);
        if (stream.Length > 8192) throw new IOException("Worker card exceeds size limit.");
        var card = await JsonSerializer.DeserializeAsync<WorkerCard>(stream, LinkProtocol.Json, cancellation);
        if (card is null || card.ConnectionId is not { Length: > 0 and < 129 } ||
            card.ConnectionId.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not '-' and not '_' and not '.') ||
            card.Token is not { Length: >= 24 and <= 1024 } ||
            !Uri.TryCreate(card.Url, UriKind.Absolute, out var address) || address.Scheme != "http" ||
            address.Host != "127.0.0.1" || address.AbsolutePath != "/" ||
            address.UserInfo.Length + address.Query.Length + address.Fragment.Length != 0)
            throw new IOException("Invalid loopback worker card.");
        return card;
    }

    private async Task<(bool Ok, string? Detail)> ProbeWorkerAsync(WorkerCard card, CancellationToken cancellation)
    {
        try
        {
            using var probe = new HttpRequestMessage(HttpMethod.Get, new Uri(new Uri(card.Url), "/local/v1/identity"));
            probe.Headers.Authorization = new("Bearer", card.Token);
            using var response = await owner.SendAsync(probe, cancellation);
            response.EnsureSuccessStatusCode();
            var body = await response.Content.ReadAsStringAsync(cancellation);
            return (true, body.Length > 512 ? body[..512] : body);
        }
        catch (Exception error) when (error is HttpRequestException or IOException or OperationCanceledException
            && !cancellation.IsCancellationRequested)
        {
            return (false, "引擎不可达：" + error.Message);
        }
    }

    /// Attached worker-card paths — `worker-cards.json` holds the set; the
    /// legacy single-slot `worker-card.path` is read once as a migration seed.
    private HashSet<string> LoadAttachedPaths()
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            if (File.Exists(AttachedFile))
            {
                foreach (var path in JsonSerializer.Deserialize<string[]>(
                    File.ReadAllBytes(AttachedFile), LinkProtocol.Json) ?? [])
                    if (path is { Length: > 0 }) set.Add(path);
            }
            else if (File.Exists(WorkerPathFile))
            {
                var path = File.ReadAllText(WorkerPathFile).Trim();
                if (path.Length > 0) set.Add(path);
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
        return set;
    }

    private void SaveAttachedPaths(HashSet<string> set)
    {
        LinkIdentity.SaveAtomic(AttachedFile,
            JsonSerializer.SerializeToUtf8Bytes(set.Order(StringComparer.Ordinal).ToArray(), LinkProtocol.Json));
        if (File.Exists(WorkerPathFile)) File.Delete(WorkerPathFile);
    }

    /// The owner's attached set is the desired state; `registered` mirrors the
    /// gateway. Dead workers lose their registration but keep the intent — a
    /// returning worker rejoins without a second tray toggle. A card whose
    /// file vanished withdrew consent, so its intent drops with it.
    private async Task SyncWorkersAsync(CancellationToken cancellation)
    {
        bundledPi.Reconcile(stop.Token);
        var attached = LoadAttachedPaths();
        var wanted = new Dictionary<string, WorkerCard>(StringComparer.Ordinal);
        var stale = new List<string>();
        var sources = bundledPi.Enabled && File.Exists(bundledPi.Card) ? attached.Append(bundledPi.Card) : attached;
        foreach (var path in sources)
        {
            try { var card = await LoadWorkerAsync(path, cancellation); wanted[card.ConnectionId] = card; }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException
                || error is OperationCanceledException && !cancellation.IsCancellationRequested)
            {
                if (!File.Exists(path)) stale.Add(path);
            }
        }
        if (stale.Count > 0) { attached.ExceptWith(stale); SaveAttachedPaths(attached); }
        foreach (var id in registered.Keys.Where(id => !wanted.ContainsKey(id)).ToArray())
        {
            try { await OwnerAsync(HttpMethod.Delete, "worker-registrations/" + id, null, cancellation); }
            catch (HttpRequestException) { }
            registered.Remove(id);
        }
        foreach (var (id, card) in wanted)
        {
            if (registered.TryGetValue(id, out var cur) && cur.Url == card.Url && cur.Token == card.Token &&
                cur.Engine == card.Engine && cur.ProjectId == card.ProjectId && cur.Project == card.Project) continue;
            var (ok, identityJson) = await ProbeWorkerAsync(card, cancellation);
            if (!ok)
            {
                if (registered.Remove(id))
                    try { await OwnerAsync(HttpMethod.Delete, "worker-registrations/" + id, null, cancellation); }
                    catch (HttpRequestException) { }
                continue;
            }
            var body = new { card.ConnectionId, card.Url, card.Token, displayName = card.DisplayName ?? card.ConnectionId };
            try { await OwnerAsync(HttpMethod.Post, "worker-registrations", body, cancellation); }
            catch (HttpRequestException)
            {
                // The gateway may already hold a row for this connection
                // (replay after respawn) — refresh it rather than failing.
                try { await OwnerAsync(HttpMethod.Delete, "worker-registrations/" + id, null, cancellation); }
                catch (HttpRequestException) { }
                await OwnerAsync(HttpMethod.Post, "worker-registrations", body, cancellation);
            }
            if (card.Engine == "sage-pi" && card.ProjectId is { Length: > 0 and <= 128 } projectId &&
                card.Project is { Length: > 0 and <= 1024 } project && Path.IsPathFullyQualified(project))
            {
                try
                {
                    var identity = JsonNode.Parse(identityJson ?? "{}");
                    if ((string?)identity?["schemaVersion"] == "worker-local/1" &&
                        (string?)identity["storeGuard"] == "HEADER_V1" && (string?)identity["storeId"] is { Length: > 0 and <= 128 } store)
                    {
                        var model = id == "builtin-sage-pi" ? PiModel.Read() ?? PiModel.FromEnvironment() : null;
                        card.Workbench = new(owner, card.Url, card.Token, store, projectId, project, model?.Model, model?.Mode);
                    }
                }
                catch (JsonException) { /* Other external workers retain their normal registration. */ }
            }
            registered[id] = card;
        }
    }

    private async Task RefreshWorkerAsync(CancellationToken cancellation)
    {
        try { await SyncWorkersAsync(cancellation); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or HttpRequestException
            || error is OperationCanceledException && !cancellation.IsCancellationRequested) { }
    }

    private async Task ServeAsync(CancellationToken cancellation)
    {
        try
        {
            while (!cancellation.IsCancellationRequested)
            {
                await using var channel = new NamedPipeServerStream(LinkProtocol.Pipe, PipeDirection.InOut,
                    1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                await channel.WaitForConnectionAsync(cancellation);
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
                deadline.CancelAfter(TimeSpan.FromSeconds(8));
                var updateAcknowledged = false;
                try
                {
                    var request = await LinkProtocol.ReadAsync<LinkRequest>(channel, deadline.Token);
                    if (LinkProtocol.IsScheduleTransfer(request.Operation) || request.Operation is "studioBotCreate" or "studioMember" or "studioScheduleCreate" or "sagePiMemberModels" or "configureSagePi" or "piModelSelect"
                        || request.Operation is "accountUsage" or "chatGptReaders" or "chatGptChoices" or "chatGptIssue" or "chatGptSnippet" or "chatGptTest" or "chatGptRevoke"
                            or "chatGptPairTicket" or "chatGptPairOpen" or "chatGptPairConfirm" or "chatGptPeers" or "chatGptPeerRemove"
                            or "setSessionApprovalMode" or "setSessionApprovalChannel" or "codexHookStatus") deadline.CancelAfter(TimeSpan.FromSeconds(60));
                    if (request.Operation == "agentWorkbenchAttach") deadline.CancelAfter(TimeSpan.FromSeconds(110));
                    LinkReply reply;
                    try { reply = await HandleAsync(request, deadline.Token); }
                    catch (HttpRequestException error) { reply = new(false, error.Message); }
                    catch (IOException error) { reply = new(false, error.Message); }
                    catch (UnauthorizedAccessException) { reply = new(false, "无法访问本机配置"); }
                    catch (Exception unexpected)
                    {
                        try { File.AppendAllText(Path.Combine(LinkProtocol.Root, "pipe-errors.log"),
                            DateTimeOffset.Now + " " + request.Operation + " " + unexpected + "\n"); } catch { }
                        reply = new(false, "内部错误：" + unexpected.GetType().Name);
                    }
                    await LinkProtocol.WriteReplyAsync(channel, request.Operation, reply, deadline.Token);
                    updateAcknowledged = request.Operation is ("prepare-update" or "prepare-reset") && reply.Ok;
                    if (reply.Ok && (request.Operation == "exit" || updateAcknowledged)) stop.Cancel();
                }
                catch (Exception error) when (error is IOException or OperationCanceledException or JsonException
                    or InvalidDataException) { }
                finally
                {
                    if (!updateAcknowledged && preparedUpdate is { } abandoned)
                    {
                        try
                        {
                            if (abandoned.Ports is { } active)
                                await ReleaseUpdateAsync(abandoned.Receipt.OperationId, active);
                        }
                        finally
                        {
                            preparedUpdate = null;
                            abandoned.Activity.Dispose();
                        }
                    }
                }
            }
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested) { }
    }

    private async Task<LinkReply> HandleAsync(LinkRequest request, CancellationToken cancellation)
    {
        if (request.Operation == "status")
        {
            var account = connector.GetSnapshot();
            var summary = JsonSerializer.SerializeToNode(status with
            {
                MemberState = MemberStateName(account.Phase),
                MemberSignedIn = account.SignedIn,
                MemberInfo = account.UserCode ?? account.Detail
                    ?? (!account.PackagePresent ? "此安装不包含会员连接组件" : null),
                MemberQr = account.Qr, MemberServiceOrigin = MemberOrigin,
                MemberEmailPending = account.EmailPending,
                MemberAvailable = account.PackagePresent,
                MemberWorking = account.Working,
                MemberId = account.MemberId,
                MemberResendAt = account.ResendAt,
            }, LinkProtocol.Json)!;
            summary["adminClicks"] = screen.Admin.State;
            summary["awake"] = JsonSerializer.SerializeToNode(screen.Awake.State, LinkProtocol.Json);
            return new(true, Data: summary);
        }
        if (request.Operation == "memberAccount")
        {
            var account = connector.GetSnapshot();
            if (!status.Ready || !account.SignedIn || account.MemberId is null) return new(false, "MEMBER_LOGIN_REQUIRED");
            var profile = await OwnerAsync(HttpMethod.Get, "member-session/account", null, cancellation);
            if (profile?["memberId"]?.GetValue<string>() != account.MemberId ||
                connector.GetSnapshot().MemberId != account.MemberId) return new(false, "MEMBER_ACCOUNT_CHANGED");
            return new(true, Data: new JsonObject
            {
                ["memberId"] = account.MemberId,
                ["username"] = profile?["username"]?.DeepClone(),
                ["email"] = profile?["email"]?.DeepClone(),
                ["planTitle"] = profile?["planTitle"]?.DeepClone(),
                ["periodEnd"] = profile?["periodEnd"]?.DeepClone(),
            });
        }
        if (request.Operation == "localUsage")
        {
            var days = request.Id == "7" ? 7 : 1;
            return new(true, Data: JsonSerializer.SerializeToNode(CcSwitch.ReadUsage(DateTimeOffset.UtcNow, days), LinkProtocol.Json));
        }
        if (request.Operation == "exit") return new(true);
        if (request.Operation == "setAwake")
        {
            if (!int.TryParse(request.Id, out var minutes) || minutes is < 0 or > 1440)
                return new(false, "INVALID_REQUEST");
            var result = screen.Awake.Set(minutes);
            return new(minutes == 0 || result.Until != null, Data: JsonSerializer.SerializeToNode(result, LinkProtocol.Json));
        }
        if (request.Operation == "adminClicks")
        {
            if (request.Id == "enable" && screen.GatewayPid > 0) screen.Admin.Enable();
            else if (request.Id == "disable") screen.Admin.Disable();
            return new(true, Data: JsonValue.Create(screen.Admin.State));
        }
        if (LinkProtocol.IsScheduleTransfer(request.Operation))
        {
            if (!status.Ready || ports is null) return new(false, "GATEWAY_UNAVAILABLE");
            return await ScheduleTransferRequests.HandleAsync(request, OwnerAsync, cancellation);
        }
        if (request.Operation == "accountUsage") return await AccountUsageAsync(request, cancellation);
        if (request.Operation.StartsWith("chatGpt", StringComparison.Ordinal)) return await ChatGptHandleAsync(request, cancellation);
        if (request.Operation is "relayNodes" or "relayMeasure" or "relaySelect")
        {
            if (!status.Ready || ports is null) return new(false, "GATEWAY_UNAVAILABLE");
            try
            {
                return request.Operation switch
                {
                    "relayNodes" => new(true, Data: await OwnerAsync(HttpMethod.Get, "relay-nodes", null, cancellation)),
                    "relayMeasure" => new(true, Data: await OwnerAsync(HttpMethod.Get, "relay-nodes/measure", null, cancellation)),
                    _ => new(true, Data: await OwnerAsync(HttpMethod.Post, "relay-nodes",
                        new { nodeId = (string?)request.Args?["nodeId"] }, cancellation)),
                };
            }
            catch (IOException e) { return new(false, e.Message); }
            catch (HttpRequestException) { return new(false, "GATEWAY_UNAVAILABLE"); }
        }
        if (request.Operation == "managedAgents" && !status.Ready && startingAgents is { } snapshot)
            return new(true, Data: JsonSerializer.SerializeToNode(snapshot, LinkProtocol.Json));
        await mutations.WaitAsync(cancellation);
        try
        {
            if (request.Operation == "acpDiscovery")
                return new(true, Data: JsonSerializer.SerializeToNode(managed.DiscoveryView(), LinkProtocol.Json));
            if (request.Operation == "managedAgents")
            {
                var rows = JsonSerializer.SerializeToNode(managed.List(), LinkProtocol.Json)!.AsArray();
                if (status.Ready && (bool?)request.Args?["includeNative"] == true)
                    foreach (var workbench in registered.Values.Select(c => c.Workbench).OfType<NativePiWorkbench>().DistinctBy(w => w.Key))
                        rows.Add(JsonSerializer.SerializeToNode(workbench.CatalogRow, LinkProtocol.Json));
                return new(true, Data: rows);
            }
            if (request.Operation == "memberLogout")
            {
                connector.RequestLogout();
                status = status with { MemberState = "NONE", MemberEmailPending = false, MemberInfo = connector.PackagePresent
                    ? null : "此安装不包含会员连接组件" };
                return new(true);
            }
            if (request.Operation == "piModelPresets")
            {
                var active = PiModel.Read();
                return new(true, Data: new JsonObject
                {
                    ["supplier"] = active?.Mode ?? "environment",
                    ["model"] = active?.Model,
                    ["presets"] = new JsonArray(PiModelPreset.ReadAll().Select(p => (JsonNode)new JsonObject
                    {
                        ["id"] = p.Id, ["label"] = p.Label, ["endpoint"] = p.Endpoint, ["model"] = p.Model,
                    }).ToArray()),
                });
            }
            if (request.Operation == "piModelPresetSave" && request.Args is JsonObject presetArgs)
            {
                try { PiModelPreset.Upsert(PiModelPreset.From(presetArgs, PiModelPreset.ReadAll())); }
                catch (IOException error) { return new(false, error.Message); }
                return new(true);
            }
            if (request.Operation == "piModelPresetDelete" && request.Args is JsonObject deleteArgs)
            {
                var pid = (string?)deleteArgs["id"];
                if (!PiModelPreset.ValidId(pid)) return new(false, "INVALID_REQUEST");
                PiModelPreset.Delete(pid!);
                return new(true);
            }
            if (request.Operation == "piModelSelect" && request.Args is JsonObject selectArgs)
            {
                if (updateActivity.Held || LinkUpdateTransition.IsHeld() || bundledPi.Starting) return new(false, "MODEL_OVERRIDE_REQUIRES_IDLE");
                PiModel next;
                var supplier = (string?)selectArgs["supplier"];
                if (supplier == "member")
                {
                    if (!status.Ready || ports is null) return new(false, "GATEWAY_UNAVAILABLE");
                    var catalog = await OwnerAsync(HttpMethod.Get, "local-pi-model", null, cancellation);
                    if (catalog?["signedIn"]?.GetValue<bool>() != true) return new(false, "MEMBER_LOGIN_REQUIRED");
                    if ((string?)selectArgs["memberId"] != (string?)catalog["memberId"]) return new(false, "MEMBER_ACCOUNT_CHANGED");
                    var name = (string?)selectArgs["model"];
                    if (name is null || catalog["models"] is not JsonArray models || !models.Any(m => (string?)m == name))
                        return new(false, "MODEL_REF_UNKNOWN");
                    next = new("member", name, "", (string?)catalog["key"] ?? throw new IOException("MEMBER_MODEL_UNAVAILABLE"));
                }
                else if (supplier == "custom")
                {
                    var preset = PiModelPreset.ReadAll().FirstOrDefault(p => p.Id == (string?)selectArgs["presetId"]);
                    if (preset is null) return new(false, "MODEL_REF_UNKNOWN");
                    next = new("custom", preset.Model, preset.Endpoint, preset.Key, preset.Session);
                }
                else if (supplier == "environment") next = PiModel.FromEnvironment();
                else return new(false, "INVALID_REQUEST");
                if (bundledPi.Enabled && File.Exists(bundledPi.Card))
                {
                    if (registered.GetValueOrDefault("builtin-sage-pi")?.Workbench is not { } worker)
                        return new(false, "MODEL_OVERRIDE_REQUIRES_IDLE");
                    await worker.ReserveModelChange(cancellation);
                }
                await bundledPi.StopAsync();
                if (registered.Remove("builtin-sage-pi") && ports is not null)
                    await OwnerAsync(HttpMethod.Delete, "worker-registrations/builtin-sage-pi", null, cancellation);
                next.Save();
                if (bundledPi.Installed) bundledPi.Enable(stop.Token);
                return new(true, Data: JsonValue.Create(true));
            }
            if (request.Operation == "piModelRuntime")
            {
                var binding = bundledPi.Binding();
                if (binding.Error() is { } bindingError) return new(false, bindingError);
                return new(true, Data: new JsonObject
                {
                    ["supplier"] = binding.Mode,
                    ["endpoint"] = binding.Endpoint,
                    ["model"] = binding.Model,
                    ["key"] = binding.Key,
                    ["session"] = binding.Session,
                });
            }
            if (request.Operation == "sessionApprovals")
                return new(true, Data: sessionApprovals.View(ports?.Hooks ?? 0));
            if (request.Operation == "setSessionApprovalEnabled" && request.Args is JsonObject approvalArgs)
            {
                if (approvalArgs["enabled"] is not JsonValue approvalValue || !approvalValue.TryGetValue<bool>(out var approvalEnabled))
                    return new(false, "INVALID_REQUEST");
                sessionApprovals.SetEnabled(approvalEnabled);
                return new(true, Data: JsonValue.Create(true));
            }
            if (request.Operation == "prepare-reset")
            {
                // Only an initial identity read failure can take this path.
                // A busy, starting or previously running gateway must always
                // go through its own update reservation.
                if (!identityLoadFailed) return status.Ready && ports != null
                    ? await PrepareUpdateAsync(request.Id, cancellation) : new(false, "GATEWAY_UNCONFIRMED");
                if (identity != null || ports != null ||
                    request.Id is not { } id || !LinkUpdateTransition.Matches(id))
                    return new(false, "GATEWAY_UNCONFIRMED");
                if (connector.LoginPending || managed.HasUnregisteredWorker || bundledPi.Starting ||
                    updateActivity.Reserve() is not { } hold) return new(false, "UPDATE_LOCAL_ACTIVITY");
                var receipt = new LinkUpdateHandoff(id, Environment.ProcessId, 0, "", new("", "", 0));
                preparedUpdate = new(receipt, null, hold);
                return new(true, Data: JsonSerializer.SerializeToNode(receipt, LinkProtocol.Json));
            }
            if (!status.Ready || ports is null) return new(false, "后台网关暂未就绪");
            if (request.Operation == "setSessionApprovalMode" && request.Args is JsonObject modeArgs)
            {
                await sessionApprovals.SetModeAsync((string?)modeArgs["agent"] ?? "", (string?)modeArgs["mode"] ?? "",
                    ports.Hooks, cancellation);
                return new(true, Data: sessionApprovals.View(ports.Hooks));
            }
            if (request.Operation == "setSessionApprovalChannel" && request.Args is JsonObject channelArgs)
            {
                await sessionApprovals.SetChannelAsync((string?)channelArgs["agent"] ?? "", (string?)channelArgs["channel"] ?? "",
                    ports.Hooks, cancellation);
                return new(true, Data: sessionApprovals.View(ports.Hooks));
            }
            if (request.Operation == "codexHookStatus" && request.Args is JsonObject codexArgs)
                return new(true, Data: JsonValue.Create(await sessionApprovals.CodexHookStatusAsync(
                    (string?)codexArgs["engine"] ?? "", cancellation)));
            if (request.Operation == "sagePiStatus") return new(true, Data: JsonValue.Create(bundledPi.Status));
            if (request.Operation == "sagePiModel") {
                var saved = PiModel.Read();
                return new(true, Data: new JsonObject { ["mode"] = saved?.Mode,
                    ["model"] = saved?.Model, ["endpoint"] = saved?.Mode == "custom" ? saved.Endpoint : null });
            }
            if (request.Operation == "sagePiMemberModels") {
                var view = await OwnerAsync(HttpMethod.Get, "local-pi-model", null, cancellation) as JsonObject
                    ?? throw new IOException("MEMBER_MODEL_UNAVAILABLE");
                view.Remove("key");
                view["userCode"] = connector.GetSnapshot().UserCode;
                return new(true, Data: view);
            }
            if (request.Operation == "configureSagePi" && request.Args is JsonObject args) {
                if (!bundledPi.Installed) return new(false, "LINK_COMPONENT_MISSING");
                if (updateActivity.Held || LinkUpdateTransition.IsHeld() || bundledPi.Starting) return new(false, "MODEL_OVERRIDE_REQUIRES_IDLE");
                PiModel next;
                if ((string?)args["mode"] == "member") {
                    var catalog = await OwnerAsync(HttpMethod.Get, "local-pi-model", null, cancellation);
                    if (catalog?["signedIn"]?.GetValue<bool>() != true) return new(false, "MEMBER_LOGIN_REQUIRED");
                    if ((string?)args["memberId"] != (string?)catalog["memberId"]) return new(false, "MEMBER_ACCOUNT_CHANGED");
                    var name = (string?)args["model"];
                    if (name is null || catalog["models"] is not JsonArray models || !models.Any(m => (string?)m == name))
                        return new(false, "MODEL_REF_UNKNOWN");
                    next = new("member", name, "", (string?)catalog["key"] ?? throw new IOException("MEMBER_MODEL_UNAVAILABLE"));
                } else if ((string?)args["mode"] == "custom") next = PiModel.Custom(args);
                else return new(false, "INVALID_REQUEST");
                if (bundledPi.Enabled && File.Exists(bundledPi.Card)) {
                    if (registered.GetValueOrDefault("builtin-sage-pi")?.Workbench is not { } worker)
                        return new(false, "MODEL_OVERRIDE_REQUIRES_IDLE");
                    await worker.ReserveModelChange(cancellation);
                }
                await bundledPi.StopAsync();
                // A request arriving during restart must not see the stopped
                // worker as a ready workspace, even before the next poll.
                if (registered.Remove("builtin-sage-pi"))
                    await OwnerAsync(HttpMethod.Delete, "worker-registrations/builtin-sage-pi", null, cancellation);
                next.Save();
                bundledPi.Enable(stop.Token);
                return new(true, Data: JsonValue.Create(true));
            }
            if (request.Operation == "startSagePi")
            {
                if (updateActivity.Held || LinkUpdateTransition.IsHeld()) return new(false, "UPDATE_LOCAL_ACTIVITY");
                bundledPi.Enable(stop.Token);
                return new(true, Data: JsonValue.Create(true));
            }
            if (request.Id?.StartsWith(NativePiWorkbench.Prefix, StringComparison.Ordinal) == true &&
                request.Operation is "agentSessionList" or "agentSessionTranscript" or "agentSessionSend"
                    or "agentWorkbenchCapabilities" or "agentWorkbenchRun" or "agentWorkbenchAction" or "piApprovalPhones")
            {
                var target = registered.Values.Select(c => c.Workbench).FirstOrDefault(w => w?.Key == request.Id);
                if (target is null) return new(false, "WORKSPACE_OFFLINE");
                if (request.Operation == "piApprovalPhones")
                    return new(true, Data: await target.ApprovalPhones(request.Args!, OwnerAsync, cancellation));
                return new(true, Data: await target.Handle(request, cancellation));
            }
            if (request.Operation == "prepare-update") return await PrepareUpdateAsync(request.Id, cancellation);
            switch (request.Operation)
            {
                case "setPhoneDirectory":
                    return await SetPhoneDirectoryAsync(request, cancellation);
                case "phoneDirectories":
                    return await PhoneDirectoriesAsync(request.Id, cancellation);
                case "linkQuerySettings":
                    return new(true, Data: await OwnerAsync(HttpMethod.Get, "link-query", null, cancellation));
                case "changeLinkQuery" when request.Args is JsonObject queryChange:
                    return new(true, Data: await OwnerAsync(HttpMethod.Post, "link-query", queryChange, cancellation));
                case "phoneWorkspaceRequests":
                    return await PhoneRequestsAsync(cancellation);
                case "decidePhoneWorkspace":
                    return await DecidePhoneWorkspaceAsync(request, cancellation);
                case "acknowledgePhoneDirectory":
                    return await AcknowledgePhoneDirectoryAsync(request, cancellation);
                case "handoffSigningKey":
                    return new(true, Data: await OwnerAsync(HttpMethod.Get, "work-handoffs/signing-key", null, cancellation));
                case "handoffPeers":
                    return new(true, Data: await OwnerAsync(HttpMethod.Get, "work-handoffs/trusted-peer-keys", null, cancellation));
                case "setHandoffPeer" when request.Args is JsonObject peer:
                    return new(true, Data: await OwnerAsync(HttpMethod.Put, "work-handoffs/trusted-peer-keys", peer, cancellation));
                case "handoffRecoveries":
                    return new(true, Data: await OwnerAsync(HttpMethod.Get, "work-handoffs/recovery-grants", null, cancellation));
                case "setHandoffRecovery" when request.Args is JsonObject recovery:
                    return new(true, Data: await OwnerAsync(HttpMethod.Put, "work-handoffs/recovery-grants", recovery, cancellation));
                case "cloudLaunch" or "setCloudLaunch":
                    try
                    {
                        var reading = request.Operation == "cloudLaunch";
                        if (!reading && request.Args is not JsonObject) return new(false, "授权参数无效");
                        return new(true, Data: await OwnerAsync(reading ? HttpMethod.Get : HttpMethod.Put,
                            "cloud-launch-grant", reading ? null : request.Args, cancellation));
                    }
                    catch (HttpRequestException error)
                    {
                        return new(false, error.Message switch
                        {
                            "CLOUD_SESSION_REQUIRED" => "请先连接会员账号。若已连接，请重新登录会员。",
                            "CLOUD_SESSION_CHANGED" => "会员账号已切换，请重新打开授权窗口。",
                            "CLOUD_GRANT_CHANGED" => "云任务授权已变化，请重新打开授权窗口。",
                            "CLOUD_TARGET_UNAVAILABLE" => "所选目标已变化，请重新打开授权窗口。",
                            "CLOUD_GRANT_INVALID" => "授权参数无效",
                            _ => "暂时无法核对云任务授权，请重试。",
                        });
                    }
                case "agents":
                    var cap = await OwnerAsync(HttpMethod.Get, "capabilities", null, cancellation);
                    return new(true, Data: cap?["localSource"]?.DeepClone());
                case "worker" when request.Id is { } path:
                    var card = await LoadWorkerAsync(path, cancellation);
                    var (okAttach, attachDetail) = await ProbeWorkerAsync(card, cancellation);
                    if (!okAttach) return new(false, attachDetail);
                    var attached = LoadAttachedPaths();
                    attached.Add(Path.GetFullPath(path));
                    SaveAttachedPaths(attached);
                    await SyncWorkersAsync(cancellation);
                    return new(true);
                case "detachWorker":
                    var remaining = LoadAttachedPaths();
                    if (request.Id is { } detachPath)
                    {
                        var full = Path.GetFullPath(detachPath);
                        remaining.RemoveWhere(p => string.Equals(p, full, StringComparison.OrdinalIgnoreCase));
                    }
                    else remaining.Clear();
                    SaveAttachedPaths(remaining);
                    await SyncWorkersAsync(cancellation);
                    return new(true);
                case "testWorker" when request.Id is { } testPath:
                    var tested = await LoadWorkerAsync(testPath, cancellation);
                    var (ok, detail) = await ProbeWorkerAsync(tested, cancellation);
                    return ok ? new(true, Data: JsonValue.Create(detail)) : new(false, detail);
                case "agentAdd" when request.Args is { } addArgs:
                    managed.Add(
                        addArgs["engine"]?.GetValue<string>() is { Length: > 0 } engine ? engine
                            : throw new IOException("缺少引擎"),
                        addArgs["executable"]?.GetValue<string>(),
                        addArgs["project"]?.GetValue<string>() is { Length: > 0 } project ? project
                            : throw new IOException("缺少工作区目录"),
                        addArgs["model"]?.GetValue<string>(),
                        addArgs["skipPermissions"]?.GetValue<bool>() ?? ManagedAgent.DefaultSkipPermissions(engine),
                        addArgs["enabled"]?.GetValue<bool>() ?? true);
                    // Spawn happens on the next refresh tick — a 12s startup probe
                    // would outlast this pipe's 8s deadline; the entry shows 启动中.
                    return new(true, Data: JsonSerializer.SerializeToNode(managed.List(), LinkProtocol.Json));
                case "agentSet" when request.Id is { } setKey && request.Args is { } setArgs:
                    await managed.UpdateAsync(setKey, setArgs, cancellation);
                    return new(true, Data: JsonSerializer.SerializeToNode(managed.List(), LinkProtocol.Json));
                case "agentRemove" when request.Id is { } removeKey:
                    await managed.RemoveAsync(removeKey, cancellation);
                    return new(true, Data: JsonSerializer.SerializeToNode(managed.List(), LinkProtocol.Json));
                case "agentTest" when request.Id is { } testKey:
                    var (okAgent, agentDetail) = await managed.TestAsync(testKey);
                    return okAgent ? new(true, Data: JsonValue.Create(agentDetail)) : new(false, agentDetail);
                case "agentHistory" when request.Args is { } histArgs:
                    return new(true, Data: await managed.HistoryListAsync(
                        histArgs["engine"]?.GetValue<string>() ?? "", cancellation));
                case "agentAdopt" when request.Id is { } adoptKey && request.Args is { } adoptArgs:
                    return new(true, Data: await managed.AdoptAsync(adoptKey,
                        adoptArgs["file"]?.GetValue<string>(),
                        adoptArgs["title"]?.GetValue<string>(), cancellation));
                case "agentHistoryRead" when request.Args is { } histArgs:
                    return new(true, Data: await managed.HistoryReadAsync(
                        histArgs["engine"]?.GetValue<string>() ?? "",
                        histArgs["file"]?.GetValue<string>(), cancellation));
                case "agentWorkbenchCapabilities" when request.Id is { } capKey:
                    return new(true, Data: await managed.WorkbenchAsync(capKey, "capabilities", null, cancellation));
                case "agentWorkbenchRun" when request.Id is { } runKey:
                    return new(true, Data: await managed.WorkbenchAsync(runKey, "run", request.Args, cancellation));
                case "agentWorkbenchReview" when request.Id is { } reviewKey:
                    return new(true, Data: await managed.WorkbenchAsync(reviewKey, "review", request.Args, cancellation));
                case "agentWorkbenchAction" when request.Id is { } actionKey:
                    return new(true, Data: await managed.WorkbenchAsync(actionKey, "action", request.Args, cancellation));
                case "studioMember":
                {
                    var view=await OwnerAsync(HttpMethod.Get,"workbench-member",null,cancellation) as JsonObject ?? throw new IOException("LINK_PROTOCOL");
                    view["userCode"]=connector.GetSnapshot().UserCode;
                    return new(true,Data:view);
                }
                case "studioBots": return new(true, Data:await OwnerAsync(HttpMethod.Get,"workbench-bots",null,cancellation));
                case "studioSchedules": return new(true, Data:await OwnerAsync(HttpMethod.Get,"local-schedules",null,cancellation));
                case "studioBotCreate" or "studioScheduleCreate" when request.Id is { } jobKey && request.Args is { } job:
                    return new(true,Data:await managed.CreateStudioJobAsync(jobKey,request.Operation=="studioBotCreate"?"bot":"schedule",job,cancellation));
                case "studioSchedulePause" when request.Id is { } rule && System.Text.RegularExpressions.Regex.IsMatch(rule,@"^[\w-]{1,128}$") && request.Args is { } changes:
                    return new(true,Data:await OwnerAsync(HttpMethod.Put,"local-schedules/"+rule, new {expectedRevision=changes["revision"]?.GetValue<int>(),paused=changes["paused"]?.GetValue<bool>()},cancellation));
                case "agentWorkbenchFiles" when request.Id is { } fileKey:
                    return new(true, Data: await managed.WorkbenchAsync(fileKey,"files",request.Args,cancellation));
                case "agentWorkbenchExtensions" when request.Id is { } extKey:
                    return new(true, Data: await managed.WorkbenchAsync(extKey,"extensions",null,cancellation));
                case "agentWorkbenchAttach" when request.Id is { } attachmentKey && request.Args is { } attachArgs:
                    var attachmentPath = attachArgs["path"]?.GetValue<string>() ?? throw new IOException("INVALID_REQUEST");
                    return new(true, Data: await managed.AttachAsync(attachmentKey,attachmentPath,cancellation));
                case "agentWorkbenchProviderReceipt" when request.Id is { } receiptKey && request.Args is { } receiptArgs:
                    return new(true, Data: await managed.ProviderReceiptAsync(receiptKey,receiptArgs,cancellation));
                case "agentWorkbenchSend" or "agentWorkbenchCompose" or "agentWorkbenchProviderCompose" when request.Id is { } sendKey && request.Args is { } sendArgs:
                    return new(true, Data: await managed.SessionSendAsync(sendKey, sendArgs["sessionId"]?.GetValue<string>(),
                        sendArgs["text"]?.GetValue<string>(), sendArgs["requestKey"]?.GetValue<string>(), cancellation,
                        sendArgs["model"]?.GetValue<string>(), sendArgs["effort"]?.GetValue<string>(),sendArgs["accessMode"]?.GetValue<string>(),sendArgs["materials"] as JsonArray,
                        request.Operation == "agentWorkbenchProviderCompose" ? sendArgs : null));
                case "agentSessionList" when request.Id is { } slKey:
                    return new(true, Data: await managed.SessionListAsync(slKey, cancellation));
                case "agentSessionTranscript" when request.Id is { } trKey && request.Args is { } trArgs:
                    return new(true, Data: await managed.SessionTranscriptAsync(trKey,
                        trArgs["sessionId"]?.GetValue<string>(), trArgs, cancellation));
                case "agentSessionSend" when request.Id is { } ssKey && request.Args is { } ssArgs:
                    return new(true, Data: await managed.SessionSendAsync(ssKey,
                        ssArgs["sessionId"]?.GetValue<string>(),
                        ssArgs["text"]?.GetValue<string>(),
                        ssArgs["requestKey"]?.GetValue<string>(), cancellation));
                case "devices":
                    return new(true, Data: LinkProtocol.PhoneList(await OwnerAsync(HttpMethod.Get, "devices", null, cancellation), true));
                case "agentAccess":
                    return await AgentAccessAsync(cancellation);
                case "setPcWorkspace":
                    return await SetPcWorkspaceAsync(request, cancellation);
                case "setAgentControl" when request.Id is { Length: > 0 and < 129 } phoneId &&
                    phoneId.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.') && request.Args is { } control:
                    return new(true, Data: await OwnerAsync(HttpMethod.Put, $"devices/{phoneId}/agent-control", control, cancellation));
                case "workspaceAccess" or "setWorkspaceAccess" or "cancelDiscoveredWorkspace":
                {
                    var capability = await OwnerAsync(HttpMethod.Get, "capabilities", null, cancellation);
                    var source = capability?["localSource"];
                    var deviceRows = await OwnerAsync(HttpMethod.Get, "devices", null, cancellation) as JsonArray;
                    var available = LaunchScopes.FromCatalog(source).ToHashSet();
                    var synced = true;
                    if (request.Operation == "cancelDiscoveredWorkspace" && request.Id is { } pendingKey)
                    {
                        workspaceAccess.SetPending(pendingKey, false);
                        var target = managed.List().FirstOrDefault(row => row.Key == pendingKey);
                        if (target is not null && ScopeFor(target, source, workspaceAccess.Read(deviceRows)) is { } committed)
                            workspaceAccess.Set(committed, false, deviceRows);
                        synced = await SyncWorkspaceAccessAsync(available, deviceRows, cancellation);
                    }
                    if (request.Operation == "setWorkspaceAccess")
                    {
                        var scope = request.Args?["scope"]?.Deserialize<LaunchScope>(LinkProtocol.Json);
                        var permitted = request.Args?["enabled"]?.GetValue<bool>();
                        if (scope is null || permitted is null || (permitted.Value && !available.Contains(scope)))
                            return new(false, "此工作区的 Worker 已离线，请刷新后重试。");
                        workspaceAccess.Set(scope, permitted.Value, deviceRows);
                        synced = await SyncWorkspaceAccessAsync(available, deviceRows, cancellation);
                    }
                    var known = available.Concat(workspaceAccess.Read(deviceRows)).ToHashSet();
                    return new(true, Data: JsonSerializer.SerializeToNode(new
                    {
                        manual = workspaceAccess.Manual, available, selected = workspaceAccess.Read(deviceRows), pending = workspaceAccess.Pending, synced, source,
                        workspaceScopes = managed.List().Select(row => new { row.Key, Scope = ScopeFor(row, source, known) }).Where(row => row.Scope is not null),
                    }, LinkProtocol.Json));
                }
                case "addPhoneWorkspace":
                    workspaceAccess.AddFolder(request.Args?["engine"]?.GetValue<string>() ?? "",
                        request.Args?["directory"]?.GetValue<string>() ?? "");
                    return new(true);
                case "enableDiscoveredWorkspace":
                {
                    var workspaceDirectory = request.Args?["directory"]?.GetValue<string>() ?? "";
                    var discoveredEngine = request.Args?["engine"]?.GetValue<string>() ?? "";
                    var key = managed.IncludeWorkspace(discoveredEngine, workspaceDirectory);
                    workspaceAccess.SetPending(key, true);
                    return new(true);
                }
                case "localScheduleGrant" or "setLocalScheduleGrant":
                    return await LocalScheduleGrantRequests.HandleAsync(request, OwnerAsync, cancellation);
                case "requests":
                    return new(true, Data: LinkProtocol.PhoneList(await OwnerAsync(HttpMethod.Get, "pairing-requests", null, cancellation), false));
                case "approve" or "reject":
                    if (request.Id is not { Length: > 0 and < 129 } id ||
                        id.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not '-' and not '_' and not '.'))
                        return new(false, "配对请求无效");
                    await OwnerAsync(HttpMethod.Post, $"pairing-requests/{id}/decisions",
                        new { approve = request.Operation == "approve" }, cancellation);
                    status = status with { PendingCount = Math.Max(0, status.PendingCount - 1) };
                    return new(true);
                case "revokeDevice" when request.Id is { Length: > 0 and < 129 } deviceId &&
                    deviceId.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.'):
                    await OwnerAsync(HttpMethod.Delete,
                        "devices/" + Uri.EscapeDataString(deviceId), null, cancellation);
                    return new(true);
                case "pairingApproval":
                    // Discovery-pairing approval toggle only — invite/QR
                    // pairing always auto-approves and never reads this.
                    var required = request.Args?["required"]?.GetValue<bool>() == true;
                    var approvalMarker = Path.Combine(LinkProtocol.Root, "pairing-approval");
                    if (required) LinkIdentity.SaveAtomic(approvalMarker, []);
                    await OwnerAsync(HttpMethod.Post, "pairing-approval", new { required }, cancellation);
                    if (!required) File.Delete(approvalMarker);
                    pairingApproval = required;
                    status = status with { PairingApprovalRequired = required };
                    return new(true);
                case "enable" or "disable":
                    var on = request.Operation == "enable";
                    var marker = Path.Combine(LinkProtocol.Root, "disabled");
                    if (!on) LinkIdentity.SaveAtomic(marker, []);
                    await OwnerAsync(HttpMethod.Post, "link-state", new { enabled = on }, cancellation);
                    if (on) File.Delete(marker);
                    enabled = on;
                    status = status with { Enabled = enabled, Message = enabled ? "后台已就绪" : "手机连接已关闭" };
                    return new(true);
                case "invite" when enabled:
                    if (connector.GetSnapshot().SignedIn)
                        return new(false, "已登录会员，请在手机上登录同一账号。");
                    // Same contract as Agent Link Mac: explicit availability-
                    // filtered launch scopes, LAUNCH iff the set is non-empty.
                    var readCapabilities = OwnerAsync(HttpMethod.Get, "capabilities", null, cancellation);
                    var readDevices = OwnerAsync(HttpMethod.Get, "devices", null, cancellation);
                    await Task.WhenAll(readCapabilities, readDevices);
                    var inviteCap = await readCapabilities;
                    var paired = await readDevices as JsonArray;
                    var selected = workspaceAccess.Read(paired);
                    var restricted = phoneGroups.Restricted;
                    var scopes = LaunchScopes.FromCatalog(inviteCap?["localSource"]).Where(scope =>
                        selected.Contains(scope) && !restricted.Contains(scope.ProjectId)).ToArray();
                    if (scopes.Length > LaunchScopes.MaxPerGrant)
                        return new(false, "单台手机的工作区授权过多，请减少选择后重试。");
                    var actions = new List<string> { "OBSERVE", "CONTROL", "INTERACT", "APPROVE" };
                    if (scopes.Length > 0)
                    {
                        actions.AddRange(["LAUNCH", "COLLABORATE", "ADOPT"]);
                        if (inviteCap?["nativeLocalHandoffs"]?.GetValue<bool>() == true &&
                            scopes.Any(scope => scope.EngineId is "pi" or "sage-pi" or "codex"))
                            actions.Add("HANDOFF");
                    }
                    if (request.Args?["createAcs"]?.GetValue<bool>() == true)
                    {
                        if (inviteCap?["acsSessionCreate"]?.GetValue<bool>() != true)
                            return new(false, "当前网关未接入 ACS 会话创建");
                        foreach (var action in new[] { "CREATE", "ASSIGN", "POLICY", "COLLABORATE", "ADOPT", "HANDOFF" })
                            if (!actions.Contains(action)) actions.Add(action);
                    }
                    var invitation = await OwnerAsync(HttpMethod.Post, "pairing-invitations",
                        new { requestId = Guid.NewGuid().ToString("N"),
                            resources = Array.Empty<string>(), launchScopes = scopes, actions }, cancellation);
                    if (invitation is JsonObject payload)
                    {
                        payload.Remove("certificatePem");
                    }
                    return new(true, Data: invitation);
                case "memberLogin":
                    if (!connector.PackagePresent) return new(false, "此安装不包含会员连接组件");
                    connector.RequestLogin();
                    var login = connector.GetSnapshot();
                    return new(true, Data: JsonSerializer.SerializeToNode(new
                    {
                        state = MemberStateName(login.Phase), userCode = login.UserCode, qr = login.Qr,
                    }, LinkProtocol.Json));
                case "memberEmailCode":
                    if (!connector.PackagePresent) return new(false, "此安装不包含会员连接组件");
                    if (request.Args?["email"]?.GetValue<string>() is not { Length: > 0 } email || email.Length > 160)
                        return new(false, "请输入正确的邮箱地址");
                    if (!connector.RequestEmailLogin(email)) return new(false, "操作太频繁，请稍后再试");
                    var emailLogin = connector.GetSnapshot();
                    return new(true, Data: JsonSerializer.SerializeToNode(new
                    {
                        state = MemberStateName(emailLogin.Phase), emailPending = emailLogin.EmailPending,
                    }, LinkProtocol.Json));
                case "memberEmailConfirm":
                    if (!connector.PackagePresent) return new(false, "此安装不包含会员连接组件");
                    if (request.Args?["code"]?.GetValue<string>() is not { Length: > 0 } code)
                        return new(false, "请输入验证码");
                    connector.RequestEmailConfirm(code.Trim());
                    return new(true);
                case "memberCancel":
                    connector.RequestCancel();
                    return new(true);
                case "relayDirectFix":
                    return await RelayDirectFixAsync(cancellation);
                default:
                    return new(false, "操作当前不可用");
            }
        }
        finally { mutations.Release(); }
    }

    /// Direct-route fix: pin /32 host routes for the relay endpoints the
    /// connector actually dials so a system-wide proxy/TUN (mihomo,
    /// Clash, wireguard) cannot detour the lane through a remote exit.
    /// Elevates once via UAC; manages a state file so routes added for a
    /// previous endpoint get removed after a relay-node switch.
    private async Task<LinkReply> RelayDirectFixAsync(CancellationToken cancellation)
    {
        var data = await OwnerAsync(HttpMethod.Get, "relay-endpoints", null, cancellation);
        var ips = ((data?["endpoints"] as JsonArray) ?? new JsonArray())
            .Select(e => e?["host"]?.GetValue<string>())
            .Where(h => !string.IsNullOrWhiteSpace(h))
            .Select(h => h!.Split(':')[0])
            .Where(h => IPAddress.TryParse(h, out var a) && a.AddressFamily == AddressFamily.InterNetwork)
            .Distinct().ToList();
        if (ips.Count == 0) return new(false, "暂无可直连的中继端点，请先登录会员并完成绑定");
        if (PhysicalGateway() is not { } gateway)
            return new(false, "未找到物理网卡默认网关");

        var statePath = Path.Combine(LinkProtocol.Root, "relay-direct-routes.json");
        var previous = new List<string>();
        try
        {
            if (File.Exists(statePath))
                previous = JsonSerializer.Deserialize<List<string>>(File.ReadAllText(statePath)) ?? [];
        }
        catch (Exception error) when (error is IOException or JsonException or UnauthorizedAccessException) { }

        var commands = previous.Where(ip => !ips.Contains(ip))
            .Select(ip => $"route delete -p {ip}")
            .Concat(ips.Select(ip => $"route add -p {ip} mask 255.255.255.255 {gateway}")).ToList();
        try
        {
            var psi = new ProcessStartInfo("cmd.exe", "/c " + string.Join(" & ", commands))
            { Verb = "runas", UseShellExecute = true, CreateNoWindow = true };
            var proc = Process.Start(psi);
            if (proc is null) return new(false, "未能启动提权进程");
            await proc.WaitForExitAsync(cancellation);
            if (proc.ExitCode != 0) return new(false, $"路由写入失败（exit {proc.ExitCode}）");
        }
        catch (Win32Exception error) when (error.NativeErrorCode == 1223)
        {
            return new(false, "已取消提权授权");
        }
        File.WriteAllText(statePath, JsonSerializer.Serialize(ips));
        return new(true, Data: JsonSerializer.SerializeToNode(new { routed = ips, gateway = gateway.ToString() }, LinkProtocol.Json));
    }

    /// First IPv4 gateway of an up, non-tunnel NIC — the TUN/fake-IP
    /// interfaces (mihomo/wintun/…) own the default route but their
    /// gateway sits in 198.18.0.0/15 or shares the adapter name, so
    /// filtering by both keeps us on the physical egress.
    private static IPAddress? PhysicalGateway()
    {
        foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (ni.OperationalStatus != OperationalStatus.Up
                || ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
            var name = (ni.Name + " " + ni.Description).ToLowerInvariant();
            if (name.Contains("tun") || name.Contains("tap") || name.Contains("mihomo")
                || name.Contains("wintun") || name.Contains("wireguard")
                || name.Contains("tailscale") || name.Contains("openvpn")) continue;
            var gateway = ni.GetIPProperties().GatewayAddresses
                .Select(g => g.Address)
                .FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork
                    && !a.ToString().StartsWith("198.18."));
            if (gateway is not null) return gateway;
        }
        return null;
    }

    private async Task<LinkReply> PrepareUpdateAsync(string? operationId, CancellationToken cancellation)
    {
        if (operationId is null || !LinkUpdateTransition.ValidOperationId(operationId))
            return new(false, "INVALID_UPDATE_OPERATION");
        if (!LinkUpdateTransition.Matches(operationId)) return new(false, "UPDATE_LOCK_REQUIRED");
        if (ports is not { } active || status.GatewayPid is not int gatewayPid || gatewayPid <= 0)
            return new(false, "GATEWAY_UNCONFIRMED");
        var hold = updateActivity.Reserve();
        if (hold is null) return new(false, "UPDATE_LOCAL_ACTIVITY");
        var attempted = false;
        try
        {
            if (connector.LoginPending || managed.HasUnregisteredWorker || bundledPi.Starting ||
                bundledPi.Enabled && File.Exists(bundledPi.Card) && !registered.ContainsKey("builtin-sage-pi"))
                return new(false, "UPDATE_LOCAL_ACTIVITY");
            attempted = true;
            var reservation = await GatewayUpdateReservation.AcquireAsync(OwnerAsync, operationId, cancellation);
            if (reservation.Error is { } error) return new(false, error);
            if (!ReferenceEquals(active, ports) || gatewayPid != status.GatewayPid || !LinkUpdateTransition.Matches(operationId))
                return new(false, "GATEWAY_UNCONFIRMED");
            var receipt = new LinkUpdateHandoff(operationId, Environment.ProcessId, gatewayPid, reservation.BootId!,
                reservation.Identity!);
            var reply = new LinkReply(true, Data: JsonSerializer.SerializeToNode(receipt, LinkProtocol.Json));
            preparedUpdate = new(receipt, active, hold);
            return reply;
        }
        finally
        {
            if (preparedUpdate is null)
            {
                try { if (attempted) await ReleaseUpdateAsync(operationId, active); }
                finally { hold.Dispose(); }
            }
        }
    }

    private async Task ReleaseUpdateAsync(string operationId, Ports active)
    {
        if (!ReferenceEquals(active, ports)) return;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        try { await OwnerAsync(HttpMethod.Post, "update-preparation/release", new { operationId }, deadline.Token); }
        catch (Exception error) when (error is IOException or HttpRequestException or JsonException or OperationCanceledException) { }
    }

    public void Dispose()
    {
        screen.Dispose();
        managed.Dispose();
        owner.Dispose();
        scheduleOwner.Dispose();
        mutations.Dispose();
        stop.Dispose();
    }

    private sealed record WorkerCard(string ConnectionId, string Url, string Token, string? DisplayName,
        string? Engine = null, string? ProjectId = null, string? Project = null)
    {
        [System.Text.Json.Serialization.JsonIgnore] internal NativePiWorkbench? Workbench { get; set; }
    }
    private sealed record PreparedUpdate(LinkUpdateHandoff Receipt, Ports? Ports, IDisposable Activity);
}

internal sealed record Ports(int Phone, int Owner, int Relay, int Hooks);
