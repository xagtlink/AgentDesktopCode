using System.ComponentModel;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

/// <summary>
/// Managed cli-bridge registry + supervisor. `agents.json` persists every
/// registered workspace. A shared listener keeps isolated per-workspace
/// ledgers discoverable while execution processes are idle. Older bundles
/// start one bridge per enabled workspace. Both register through the gateway
/// owner API exactly like an external worker card. Spawn env carries PATH so
/// the wrapped CLI keeps its normal toolchain; --executable pins the CLI for
/// machines where PATH probing is unreliable.
/// </summary>
internal sealed class ManagedAgents : IDisposable
{
    private static readonly TimeSpan RespawnCooldown = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan StartupTimeout = TimeSpan.FromSeconds(12);
    private static readonly TimeSpan DetectInterval = TimeSpan.FromSeconds(10);
    private static readonly System.Text.RegularExpressions.Regex EngineShape =
        new("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$");
    private static readonly System.Text.RegularExpressions.Regex AcpShape =
        new("^acp-[a-z0-9][a-z0-9-]{0,60}$");

    internal static bool IsAcpEngine(string engine) => AcpShape.IsMatch(engine);

    internal static bool IsDelegatedEngine(string engine) =>
        engine is "codex" or "claude" or "codex-desktop" or "claude-desktop" or "grok" or "devin" || IsAcpEngine(engine);

    internal sealed record AcpCandidate(string Id, string DisplayName, string ProviderCommand,
        string? ProductId, string? ProviderFingerprint, string? Workspace, JsonObject Raw);

    internal sealed record PreparedRoute(string Key, string Engine, string Project, string ProjectId,
        string? Executable, string? Model, bool SkipPermissions, string? Provider);
    internal sealed record Entry(string Key, string Engine, string Project,
        string? Executable, string? Model, bool SkipPermissions, bool Enabled,
        // "cc" forces the cc-switch proxy route, "official" forces the
        // engine's own login/config; null = auto (cc when attached).
        string? Provider = null, bool WorkspaceOnly = false)
    {
        [System.Text.Json.Serialization.JsonIgnore]
        internal string? RouteProjectId { get; init; }
    }
    private sealed record Registry(List<Entry> Agents, List<string>? DisabledStores = null);

    private sealed class Child
    {
        internal OwnedProcess? Process;
        internal bool Pooled;
        internal string? Lease;
        internal int Port;
        internal string Token = "";
        internal string? StoreId;
        internal bool Registered;
        internal DateTimeOffset NextSpawn;
        internal string? Detail;
        internal CcSwitch.Route? CcRoute;
        internal string? AcpProvider;
        internal string? AcpFingerprint;
    }

    private OwnedProcess? pool;
    private readonly SemaphoreSlim poolPipe = new(1,1);
    private sealed record PoolCommand(string Key, object? Add, string? Lease);
    private sealed record Launch(Entry Entry, Child Child, AcpCandidate? Acp, ProcessStartInfo Info,
        int Port, PoolCommand? Command);

    // One job owns the pool and all its descendants. The host sends each
    // route's original allowlisted environment over an inherited pipe.
    private async Task<(OwnedProcess Process, Dictionary<string, int> Ports)> PoolAsync(IEnumerable<PoolCommand> commands)
    {
        await poolPipe.WaitAsync();
        try
        {
            if (pool == null || pool.Process.HasExited)
            {
                if (pool != null)
                {
                    foreach (var row in children.Values.Where(c => c.Pooled && c.Process == pool))
                    {
                        row.Process = null;
                        row.Registered = false;
                    }
                    pool.Dispose();
                    pool = null;
                }
                var info = LinkHost.ProcessInfo(nodeExe, LinkProtocol.Root);
                info.ArgumentList.Add(Path.Combine(Path.GetDirectoryName(bridge)!, "adapters", "pool-stdio.mjs"));
                info.StandardInputEncoding = new System.Text.UTF8Encoding(false);
                info.StandardOutputEncoding = System.Text.Encoding.UTF8;
                var process = new OwnedProcess(info, signalStart:false);
                pool = process;
                _ = process.Process.StandardError.BaseStream.CopyToAsync(Stream.Null);
            }
            var pipe = pool.Process;
            var pending = new Dictionary<string, string>();
            var ports = new Dictionary<string, int>();
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
            // Each line is still a standalone request for older, sequential
            // supervisors. Newer ones may reply in any order.
            foreach (var (key, add, lease) in commands)
            {
                var id = Guid.NewGuid().ToString("N");
                pending.Add(id, key);
                var line = JsonSerializer.Serialize(new { id, key, add, lease });
                await pipe.StandardInput.WriteLineAsync(line.AsMemory(), timeout.Token);
            }
            await pipe.StandardInput.FlushAsync(timeout.Token);
            while (pending.Count > 0)
            {
                var line = await pipe.StandardOutput.ReadLineAsync(timeout.Token) ?? throw new IOException("执行服务已退出");
                var result = JsonNode.Parse(line);
                if ((string?)result?["id"] is not string id || !pending.Remove(id, out var key)) continue;
                if ((bool?)result?["ok"] == true && result?["port"]?.GetValue<int>() is int port &&
                    port is >= 1 and <= 65535) ports.Add(key, port);
            }
            return (pool, ports);
        }
        catch (OperationCanceledException error) { throw new IOException("执行服务启动超时",error); }
        finally { poolPipe.Release(); }
    }

    private readonly string file;
    private readonly string stateRoot;
    private readonly string discoveryFile;
    private readonly string configFile;
    private readonly string nodeExe;
    private readonly string bridge;
    private readonly string botHookPython;
    private readonly Func<HttpMethod, string, object?, CancellationToken, Task<JsonNode?>> owner;
    private readonly HttpClient probe = new(new SocketsHttpHandler { UseProxy = false })
        { Timeout = TimeSpan.FromSeconds(2) };
    // Session list/transcript/send calls go through the child's authenticated
    // loopback API — 8s covers the transcript long-poll (wait ≤ 5s) inside the
    // pipe's 10s deadline.
    private readonly HttpClient sessionClient = new(new SocketsHttpHandler { UseProxy = false })
        { Timeout = TimeSpan.FromSeconds(8) };
    private readonly Dictionary<string, Child> children = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string?> savedStoreIds = new(StringComparer.Ordinal);
    private readonly Dictionary<string, (CcSwitch.Route? Route, DateTimeOffset Expires)> routeViews = new();
    private List<Entry> entries = [];
    private List<Entry> dynamicEntries = [];
    private bool gatewayUp;
    private DateTimeOffset detectAt = DateTimeOffset.MinValue;
    private string? detectSignature;
    private readonly HashSet<string> detectedStores = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> seedStores = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> nativeTransports = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, string> seedWorkspaces = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, string> detectedBins = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, AcpCandidate> acpCandidates = new(StringComparer.Ordinal);
    private readonly HashSet<string> disabledStores = new(StringComparer.OrdinalIgnoreCase);

    internal ManagedAgents(string installRoot,
        Func<HttpMethod, string, object?, CancellationToken, Task<JsonNode?>> owner)
    {
        this.owner = owner;
        file = Path.Combine(LinkProtocol.Root, "agents.json");
        stateRoot = Path.Combine(LinkProtocol.Root, "agents");
        discoveryFile = Path.Combine(LinkProtocol.Root, "acp-discovery.json");
        configFile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            ".agent-gateway", "acp-providers.json");
        nodeExe = Path.Combine(installRoot, "runtime", "gateway-node.exe");
        bridge = Path.Combine(installRoot, "components", "cli-bridge", "cli-bridge.mjs");
        botHookPython = Path.Combine(installRoot, "runtime", "python", "python.exe");
        try
        {
            if (File.Exists(file))
            {
                var registry = JsonSerializer.Deserialize<Registry>(File.ReadAllBytes(file), LinkProtocol.Json);
                entries = registry?.Agents ?? [];
                if (registry?.DisabledStores is { } gone)
                    disabledStores.UnionWith(gone);
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            entries = [];
        }
        LoadDiscovery();
    }

    private void LoadDiscovery()
    {
        try
        {
            if (!File.Exists(discoveryFile)) return;
            if (JsonNode.Parse(File.ReadAllText(discoveryFile)) is not JsonArray rows) return;
            foreach (var row in rows.OfType<JsonObject>())
            {
                var candidate = ParseCandidate(row);
                if (candidate is not null) acpCandidates[candidate.Id] = candidate;
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
    }

    private static AcpCandidate? ParseCandidate(JsonObject row)
    {
        var id = row["id"]?.GetValue<string>();
        var command = row["providerCommand"]?.GetValue<string>();
        if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(command)) return null;
        return new(id, row["displayName"]?.GetValue<string>() ?? id, command,
            row["productId"]?.GetValue<string>(), row["providerFingerprint"]?.GetValue<string>(),
            row["workspace"]?.GetValue<string>(), row);
    }

    private bool TryGetAcpCandidate(string engine, out AcpCandidate candidate) =>
        acpCandidates.TryGetValue(engine, out candidate!);

    private bool AcpAvailable(string engine) =>
        acpCandidates.TryGetValue(engine, out var candidate) &&
        Path.IsPathFullyQualified(candidate.ProviderCommand) && File.Exists(candidate.ProviderCommand);

    internal bool CanSeedPhoneCli(string engine) =>
        engine is "codex" or "claude" && !disabledStores.Contains(engine) &&
        !entries.Any(row => row.Engine == engine) && IsEngineAvailable(engine);

    internal bool IsEngineAvailable(string engine)
    {
        if (!IsDelegatedEngine(engine)) return false;
        if (engine == "devin" && DevinLocal.FindExecutable() is null) return false;
        if (IsAcpEngine(engine)) return AcpAvailable(engine);
        if (entries.Any(e => e.Enabled && string.Equals(e.Engine, engine, StringComparison.OrdinalIgnoreCase)
            && (e.Executable is not null || e.Engine == "devin" || detectedStores.Contains(e.Engine))))
            return true;
        if (detectedStores.Contains(engine) || detectedBins.ContainsKey(engine)) return true;
        if (engine is "claude-desktop" or "codex-desktop") return false;
        return FindExecutable(engine) is not null;
    }

    internal IReadOnlyList<ManagedAgent> List() => entries
        .Select(e => ToView(e, children.GetValueOrDefault(e.Key))).ToArray();

    internal static string WorkspaceProjectId(string engine, string project) =>
        PhoneWorkspaceGroups.WorkspaceId(engine, project);

    internal static string WorkspaceRouteKey(string engine, string project)
    {
        var hash = System.Security.Cryptography.SHA256.HashData(
            System.Text.Encoding.UTF8.GetBytes(engine + "\0" + project));
        return "route-" + Convert.ToHexStringLower(hash)[..20];
    }

    internal static string EntryProjectId(Entry entry) => entry.RouteProjectId ?? ProjectId(entry.Project);

    internal bool SetPreparedRoutes(IEnumerable<PreparedRoute> routes)
    {
        var persistent = entries.Select(entry => entry.Key).ToHashSet(StringComparer.Ordinal);
        var next = routes.Where(route => !persistent.Contains(route.Key))
            .Select(route => new Entry(route.Key, route.Engine, route.Project,
                route.Executable, route.Model, route.SkipPermissions, true, route.Provider)
            { RouteProjectId = route.ProjectId }).ToList();
        var same = next.Count == dynamicEntries.Count && next.Zip(dynamicEntries).All(pair =>
            pair.First.Key == pair.Second.Key && pair.First.Engine == pair.Second.Engine &&
            pair.First.Project == pair.Second.Project && pair.First.RouteProjectId == pair.Second.RouteProjectId &&
            pair.First.Executable == pair.Second.Executable && pair.First.Model == pair.Second.Model &&
            pair.First.SkipPermissions == pair.Second.SkipPermissions && pair.First.Provider == pair.Second.Provider);
        if (same) return false;
        dynamicEntries = next;
        return true;
    }

    private Entry FindEntry(string key) => entries.FirstOrDefault(e => e.Key == key)
        ?? dynamicEntries.FirstOrDefault(e => e.Key == key)
        ?? throw new IOException("未找到该 Agent 注册");

    internal object DiscoveryView()
    {
        var registered = entries.Where(e => e.Enabled).Select(e => e.Engine)
            .ToHashSet(StringComparer.Ordinal);
        return new
        {
            registered = registered.Order(StringComparer.Ordinal).ToArray(),
            candidates = acpCandidates.Values.Select(c => new
            {
                id = c.Id, displayName = c.DisplayName, providerCommand = c.ProviderCommand,
                productId = c.ProductId, workspace = c.Workspace, available = AcpAvailable(c.Id),
            }).ToArray(),
        };
    }

    private ManagedAgent ToView(Entry e, Child? c)
    {
        var available = e.Executable is not null ? RouteView(e.Engine) : null;
        var running = c?.Process is { Process.HasExited: false };
        var detail = e.Enabled ? c?.Detail : "已停用";
        if (c?.CcRoute is { Proxied: true, RouteName: { } routeName })
            detail = (detail ?? "就绪") + " · cc:" + routeName;
        return new(e.Key, e.Engine, e.Project, e.Executable, e.Model, e.SkipPermissions, e.Enabled,
            running, running ? "managed-" + e.Key : null, detail,
            c?.CcRoute?.RouteName,
            available?.Models ?? c?.CcRoute?.Models, e.Provider, RouteAvailable(available), c?.StoreId ?? ReadStoreId(e.Key));
    }

    private string? ReadStoreId(string key)
    {
        if (savedStoreIds.TryGetValue(key, out var cached)) return cached;
        try
        {
            using var ledger = File.OpenRead(Path.Combine(stateRoot, key, "ledger.json"));
            using var reader = new StreamReader(ledger);
            var head = new char[512];
            var count = reader.ReadBlock(head);
            // Worker ledger headers put the stable store ID before task data.
            var match = System.Text.RegularExpressions.Regex.Match(new string(head, 0, count),
                @"""storeId""\s*:\s*""([A-Za-z0-9._-]{1,128})""");
            return savedStoreIds[key] = match.Success ? match.Groups[1].Value : null;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return null; }
    }

    private CcSwitch.Route? RouteView(string engine)
    {
        if (!CcSwitch.SupportsRouting(engine)) return null;
        var now = DateTimeOffset.UtcNow;
        if (routeViews.TryGetValue(engine, out var cached) && cached.Expires > now) return cached.Route;
        var route = CcSwitch.Resolve(engine);
        routeViews[engine] = (route, now.AddSeconds(10));
        return route;
    }

    private static bool RouteAvailable(CcSwitch.Route? route) => route is { BaseUrl: not null, Token: not null };

    internal Entry Add(string engine, string? executable, string project,
        string? model, bool skipPermissions, bool enabled = true, bool workspaceOnly = false)
    {
        if (!EngineShape.IsMatch(engine)) throw new IOException("引擎名无效：" + engine);
        project = Path.GetFullPath(project);
        if (project.StartsWith(@"\\") || project.Length > 1024 || !Directory.Exists(project))
            throw new IOException("工作区目录不存在：" + project);
        // Store engines wrap no CLI — they serve a vendor session db read-only.
        // "devin" stays a backstop literal for adds that race the first detect.
        var isAcp = IsAcpEngine(engine);
        var storeOnly = !isAcp && (engine == "devin" || detectedStores.Contains(engine));
        if (isAcp)
        {
            if (!AcpAvailable(engine))
                throw new IOException("ACP Agent 未安装或检测失败，请重新扫描。");
            executable = nodeExe;
        }
        else executable = storeOnly ? null
            : string.IsNullOrWhiteSpace(executable)
                ? detectedBins.GetValueOrDefault(engine)
                    ?? entries.Where(e => e.Enabled && string.Equals(e.Engine, engine, StringComparison.OrdinalIgnoreCase))
                        .Select(e => e.Executable).FirstOrDefault(path => path is not null && File.Exists(path))
                    ?? FindExecutable(engine)
                : Path.GetFullPath(executable);
        if (!storeOnly && !isAcp && (executable is null || !File.Exists(executable)))
            throw new IOException($"未找到 {engine} 可执行文件，请手动指定路径");
        ValidateModel(engine, model);
        var entry = new Entry(engine + "-" + Convert.ToHexStringLower(
            System.Security.Cryptography.RandomNumberGenerator.GetBytes(4)),
            engine, project, executable, string.IsNullOrWhiteSpace(model) ? null : model.Trim(),
            skipPermissions, enabled, WorkspaceOnly: workspaceOnly);
        var next = entries.Select(e => enabled && e.Enabled && SameEngine(e, entry)
            ? e with { Enabled = false } : e).Append(entry).ToList();
        foreach (var displaced in entries.Where(e => enabled && e.Enabled && SameEngine(e, entry)))
            EnsureIdle(displaced);
        var tombstones = disabledStores.Where(e => !string.Equals(e, engine, StringComparison.OrdinalIgnoreCase)).ToList();
        Persist(next, tombstones);
        entries = next;
        disabledStores.Remove(engine);
        return entry;
    }

    internal async Task UpdateAsync(string key, JsonNode args, CancellationToken cancellation)
    {
        var index = IndexOf(key);
        var previous = entries[index];
        var entry = previous;
        if (args["skipPermissions"] is { } skip)
        {
            var on = skip.GetValue<bool>();
            entry = entry with { SkipPermissions = on };
        }
        if (args["project"]?.GetValue<string>() is { Length: > 0 } project)
        {
            var full = Path.GetFullPath(project);
            if (full.StartsWith(@"\\") || full.Length > 1024 || !Directory.Exists(full))
                throw new IOException("工作区目录不存在或不可用：" + project);
            entry = entry with { Project = full };
        }
        if (args["executable"]?.GetValue<string>() is { Length: > 0 } executable)
        {
            if (IsAcpEngine(entry.Engine)) throw new IOException("ACP Agent 可执行文件由本机发现结果管理。");
            var full = Path.GetFullPath(executable);
            if (previous.Executable is null || !File.Exists(full)) throw new IOException("可执行文件不可用：" + executable);
            entry = entry with { Executable = full };
        }
        if (args.AsObject().ContainsKey("model"))
        {
            var value = args["model"]?.GetValue<string>();
            ValidateModel(entry.Engine, value);
            var trimmed = string.IsNullOrWhiteSpace(value) ? null : value.Trim();
            entry = entry with { Model = trimmed };
        }
        if (args.AsObject().ContainsKey("provider"))
        {
            var value = args["provider"]?.GetValue<string>();
            if (value is not (null or "cc" or "official")) throw new IOException("provider 只能是 cc/official");
            if (value == "cc" && value != previous.Provider
                && (!CcSwitch.SupportsRouting(entry.Engine) || !RouteAvailable(CcSwitch.Resolve(entry.Engine))))
                throw new IOException("请先在 CC Switch 启用此引擎的本机路由。");
            entry = entry with { Provider = value };
        }
        var restart = entry != previous;
        var enableRequested = args["enabled"]?.GetValue<bool>();
        if (enableRequested is { } enabled) entry = entry with { Enabled = enabled };
        if (enableRequested == true && !previous.Enabled && IsAcpEngine(entry.Engine) && !AcpAvailable(entry.Engine))
            throw new IOException("ACP Agent 未安装或检测失败，请重新扫描。");
        var next = entries.Select(e => e.Key == key ? entry
            : enableRequested == true && e.Enabled && SameEngine(e, entry) ? e with { Enabled = false } : e).ToList();
        var stopping = entries.Where(e => e.Enabled && (e.Key == key
            ? restart || !entry.Enabled : enableRequested == true && SameEngine(e, entry))).ToArray();
        if (entries.SequenceEqual(next)) return;
        foreach (var affected in stopping) EnsureIdle(affected);
        cancellation.ThrowIfCancellationRequested();
        Persist(next, [.. disabledStores]);
        entries = next;
        foreach (var affected in stopping)
            if (children.TryGetValue(affected.Key, out var child))
                await StopChildAsync(affected.Key, child, unregister: true);
    }

    internal async Task RemoveAsync(string key, CancellationToken cancellation)
    {
        var removed = entries[IndexOf(key)];
        EnsureIdle(removed);
        var next = entries.Where(e => e.Key != key).ToList();
        // Removing a store row means "don't auto-seed it again" — tombstone the
        // engine so DetectOnceAsync stays honest across restarts.
        var excluded = disabledStores.ToList();
        if (removed.Executable is null && !disabledStores.Contains(removed.Engine)) excluded.Add(removed.Engine);
        cancellation.ThrowIfCancellationRequested();
        Persist(next, excluded);
        entries = next;
        disabledStores.UnionWith(excluded);
        if (children.TryGetValue(key, out var child))
            await StopChildAsync(key, child, unregister: true);
    }

    private int IndexOf(string key)
    {
        var index = entries.FindIndex(e => e.Key == key);
        if (index < 0) throw new IOException("未找到该 Agent 注册：" + key);
        return index;
    }

    private static bool SameEngine(Entry one, Entry other) =>
        !one.WorkspaceOnly && !other.WorkspaceOnly &&
        string.Equals(one.Engine, other.Engine, StringComparison.OrdinalIgnoreCase);

    internal string IncludeWorkspace(string engine, string project)
    {
        if (!(IsDelegatedEngine(engine) || engine == "opencode"))
            throw new IOException("此 Agent 暂无可自动配置的 Windows Worker。");
        if (!Path.IsPathFullyQualified(project)) throw new IOException("工作区目录无效。");
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(project));
        var matching = entries.FirstOrDefault(row => row.Engine == engine &&
            string.Equals(Path.TrimEndingDirectorySeparator(row.Project), full, StringComparison.OrdinalIgnoreCase));
        if (matching is { Enabled: true }) return matching.Key;
        if (IsAcpEngine(engine) && !AcpAvailable(engine))
            throw new IOException("ACP Agent 未安装或检测失败，请重新扫描。");
        if ((engine is "claude-desktop" or "codex-desktop") && !detectedStores.Contains(engine))
            throw new IOException("请先在电脑上启用此目录的桌面 Agent。");
        if (matching is not null && matching.Executable is null)
        {
            var next = entries.Select(row => row.Key == matching.Key ? row with { Enabled = true } : row).ToList();
            Persist(next, [.. disabledStores]);
            entries = next;
            return matching.Key;
        }
        return Add(engine, null, full, null, skipPermissions: false, workspaceOnly: true).Key;
    }

    private static void ValidateModel(string engine, string? model)
    {
        if (model is null) return;
        if (IsAcpEngine(engine))
        {
            if (model.Length > 300 || model.Any(c => c < 0x20 || c == 0x7f))
                throw new IOException("模型名无效");
            return;
        }
        if (model.Length > 128 || model.Any(c => c is '\r' or '\n'))
            throw new IOException("模型名无效");
    }

    private void EnsureIdle(Entry entry)
    {
        if (!children.TryGetValue(entry.Key, out var child) || child.Process is not { Process.HasExited: false }) return;
        var ledger = Path.Combine(stateRoot, entry.Key, "ledger.json");
        using var stream = File.OpenRead(ledger);
        using var data = JsonDocument.Parse(stream);
        var tasks = data.RootElement.GetProperty("tasks");
        var activeTask = tasks.EnumerateObject().Any(task =>
            task.Value.TryGetProperty("quiescent", out var idle) && idle.ValueKind == JsonValueKind.False
            || task.Value.GetProperty("state").GetString() is not ("SUCCEEDED" or "FAILED" or "CANCELLED" or "PAUSED"));
        var activeQuestion = data.RootElement.TryGetProperty("sessionQuestions", out var questions)
            && questions.EnumerateObject().Any(q => q.Value.GetProperty("state").GetString() == "RUNNING");
        if (activeTask || activeQuestion) throw new IOException("此工作区有任务正在执行，完成后再应用配置。");
    }

    private void Save() => Persist(entries, [.. disabledStores]);

    private void Persist(List<Entry> next, List<string> excluded)
    {
        Directory.CreateDirectory(LinkProtocol.Root);
        LinkIdentity.SaveAtomic(file, JsonSerializer.SerializeToUtf8Bytes(
            new Registry(next, excluded), LinkProtocol.Json));
    }

    /// <summary>Gateway (re)started: all owner-side registrations are gone —
    /// re-register on the next reconcile. Bridge processes keep running.</summary>
    internal void GatewayRestarted()
    {
        gatewayUp = true;
        foreach (var child in children.Values) child.Registered = false;
    }

    internal void GatewayStopped() => gatewayUp = false;

    // A live managed worker which has not registered has no gateway reservation.
    internal bool HasUnregisteredWorker => children.Values.Any(
        child => !child.Registered && child.Process is { Process.HasExited: false });

    internal Task StopForUpdateAsync() => Task.WhenAll(children.Values.Select(c => c.Process).Append(pool)
        .OfType<OwnedProcess>().Distinct().Select(p => p.StopForUpdateAsync(requireCleanExit: false)));

    // Proxy environment belongs to the long-lived bridge. Only retire one
    // after that exact worker has atomically fenced new writes and reported idle.
    private async Task<bool> ReserveRouteRefreshAsync(Entry entry, Child child, CancellationToken cancellation)
    {
        if (entry.Executable == null || entry.Provider == "official" || !CcSwitch.SupportsRouting(entry.Engine)
            || child.StoreId == null) return false;
        var route = CcSwitch.Resolve(entry.Engine);
        if (route == null && entry.Provider == "cc" || route != null && !RouteAvailable(route)) return false;
        if (route?.BaseUrl == child.CcRoute?.BaseUrl && route?.Token == child.CcRoute?.Token
            && RouteRevision(entry,route) == RouteRevision(entry,child.CcRoute)) return false;
        try
        {
            var operationId = Guid.NewGuid().ToString("N");
            using var request = BridgeRequest(child,HttpMethod.Post,"local/v1/update-reservation");
            request.Content = System.Net.Http.Json.JsonContent.Create(new {operationId});
            using var response = await sessionClient.SendAsync(request,cancellation);
            if (!response.IsSuccessStatusCode) return false;
            var lease = await BridgeJsonAsync(response,cancellation);
            var held = (string?)lease?["state"] == "held" && (string?)lease?["operationId"] == operationId &&
                (string?)lease?["storeId"] == child.StoreId;
            if (held) child.Lease = operationId;
            return held;
        }
        catch (Exception error) when (error is HttpRequestException or IOException or JsonException) { return false; }
    }

    private async Task<bool> ReserveAcpRefreshAsync(Entry entry, Child child, CancellationToken cancellation)
    {
        if (!IsAcpEngine(entry.Engine) || !TryGetAcpCandidate(entry.Engine, out var candidate)
            || child.StoreId is not { Length: > 0 }) return false;
        if (candidate.ProviderCommand == child.AcpProvider
            && candidate.ProviderFingerprint == child.AcpFingerprint) return false;
        try
        {
            var operationId = Guid.NewGuid().ToString("N");
            using var request = BridgeRequest(child, HttpMethod.Post, "local/v1/update-reservation");
            request.Content = System.Net.Http.Json.JsonContent.Create(new { operationId });
            using var response = await sessionClient.SendAsync(request, cancellation);
            if (!response.IsSuccessStatusCode) return false;
            var lease = await BridgeJsonAsync(response, cancellation);
            var held = (string?)lease?["state"] == "held" && (string?)lease?["operationId"] == operationId
                && (string?)lease?["storeId"] == child.StoreId;
            if (held) child.Lease = operationId;
            return held;
        }
        catch (Exception error) when (error is HttpRequestException or IOException or JsonException) { return false; }
    }

    internal async Task ReconcileAsync(CancellationToken cancellation,
        IReadOnlySet<string>? inactivePrivate = null)
    {
        if (!gatewayUp || WindowsSession.IsEnding) return;
        await DetectOnceAsync(cancellation);
        var enabled = entries.Where(e => e.Enabled && !(e.WorkspaceOnly &&
            inactivePrivate?.Contains(WorkspaceProjectId(e.Engine, e.Project)) == true)).ToArray();
        var wanted = new HashSet<string>(enabled.Select(e => e.Key), StringComparer.Ordinal);
        wanted.UnionWith(dynamicEntries.Select(e => e.Key));
        foreach (var (key, child) in children.ToArray())
        {
            if (wanted.Contains(key)) continue;
            try { await StopChildAsync(key, child, unregister: true); }
            catch (IOException) when (child.Pooled) { /* Busy. Retry without delaying other workspaces. */ }
        }
        var pooled = File.Exists(Path.Combine(Path.GetDirectoryName(bridge)!, "adapters", "pool-stdio.mjs"));
        var launches = new List<Launch>(3);
        foreach (var entry in enabled.Concat(dynamicEntries))
        {
            cancellation.ThrowIfCancellationRequested();
            var child = children.GetValueOrDefault(entry.Key) ?? (children[entry.Key] = new Child());
            if (child.Process is { Process.HasExited: false })
            {
                if (!await ReserveRouteRefreshAsync(entry,child,cancellation)
                    && !await ReserveAcpRefreshAsync(entry, child, cancellation))
                {
                    if (!child.Registered) await RegisterAsync(entry, child, cancellation);
                    continue;
                }
                await StopChildAsync(entry.Key,child,unregister:true);
                children[entry.Key] = child = new Child();
            }
            if (DateTimeOffset.UtcNow < child.NextSpawn) continue;
            if (child.Process is { } stale) { if (!child.Pooled) stale.Dispose(); child.Process = null; }
            try { launches.Add(PrepareLaunch(entry, child, pooled)); }
            catch (Exception error) when (LaunchError(error, cancellation))
            {
                Failed(child, error);
                continue;
            }
            if (!pooled || launches.Count == 3)
            {
                await StartBatchAsync(launches, cancellation);
                launches.Clear();
            }
        }
        if (launches.Count > 0) await StartBatchAsync(launches, cancellation);
    }

    private static bool LaunchError(Exception error, CancellationToken cancellation) =>
        error is IOException or Win32Exception or InvalidOperationException or HttpRequestException or
            TimeoutException or JsonException || error is OperationCanceledException && !cancellation.IsCancellationRequested;

    private static void Failed(Child child, Exception error)
    {
        child.Detail = "启动失败：" + error.Message;
        child.NextSpawn = DateTimeOffset.UtcNow + RespawnCooldown;
    }

    /// Bridge-declared discovery (worker-adapter/1 §detect): `cli-bridge.mjs
    /// detect` reports what every loaded adapter can see — a resolved binary
    /// for spawn engines, existing data dirs for stores, auto-discovered ACP
    /// providers. Throttled after success; a changed registration set bypasses
    /// the throttle and failures retry on the next refresh.
    private string ConfigStamp()
    {
        try
        {
            var info = new FileInfo(configFile);
            return info.Exists ? $"{info.Length}:{info.LastWriteTimeUtc.Ticks}" : "-";
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return "-"; }
    }

    private async Task DetectOnceAsync(CancellationToken cancellation)
    {
        if (!File.Exists(nodeExe) || !File.Exists(bridge)) return;
        var registered = entries.Where(e => e.Enabled).Select(e => e.Engine)
            .Where(e => !string.IsNullOrEmpty(e))
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();
        var signature = string.Join(",", registered) + "|" + ConfigStamp();
        var now = DateTimeOffset.UtcNow;
        if (signature == detectSignature && now - detectAt < DetectInterval) return;
        try
        {
            var launch = LinkHost.ProcessInfo(nodeExe, LinkProtocol.Root);
            launch.Environment["PATH"] = Environment.GetEnvironmentVariable("PATH") ?? "";
            launch.Environment["PATHEXT"] = Environment.GetEnvironmentVariable("PATHEXT") ?? "";
            launch.Environment["ComSpec"] = Environment.GetEnvironmentVariable("ComSpec") ?? "";
            launch.Environment["XAGT_ACP_REGISTERED_ENGINES"] = string.Join(",", registered);
            launch.ArgumentList.Add(bridge);
            // Node emits UTF-8 even on hosts with a legacy console code page.
            launch.StandardOutputEncoding = System.Text.Encoding.UTF8;
            launch.ArgumentList.Add("detect");
            using var process = WindowsSession.StartChild(launch);
            if (process is null) return;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
            timeout.CancelAfter(TimeSpan.FromSeconds(10));
            var stdoutTask = process.StandardOutput.ReadToEndAsync(timeout.Token);
            var stderrTask = process.StandardError.ReadToEndAsync(timeout.Token);
            try { await process.WaitForExitAsync(timeout.Token); }
            catch (OperationCanceledException) when (!cancellation.IsCancellationRequested)
            {
                try { process.Kill(); } catch (Exception error) when (error is InvalidOperationException or Win32Exception) { }
                return;
            }
            var stdout = await stdoutTask;
            _ = await stderrTask;
            if (process.ExitCode != 0) return;
            var engines = JsonNode.Parse(stdout)?["engines"] as JsonArray ?? [];
            var nextStores = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var nextSeeds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var nextTransports = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var nextSeedWorkspaces = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var nextBins = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var nextCandidates = new Dictionary<string, AcpCandidate>(StringComparer.Ordinal);
            foreach (var node in engines)
            {
                if (node is not JsonObject row) continue;
                var id = row["id"]?.GetValue<string>();
                if (string.IsNullOrWhiteSpace(id)) continue;
                if ((IsAcpEngine(id) || (bool?)row["autoDiscovered"] == true) &&
                    row["providerCommand"] is JsonValue)
                {
                    if ((bool?)row["autoDiscovered"] == true && id == "acp-gemini" &&
                        registered.Contains("gemini") && !registered.Contains("acp-gemini"))
                        continue;
                    if (ParseCandidate(row) is not { } candidate) continue;
                    nextCandidates[id] = candidate;
                    nextTransports.Add(id);
                    continue;
                }
                var hasData = row["dataDirs"] is JsonArray { Count: > 0 };
                var binPath = row["binPath"] is JsonValue value ? value.GetValue<string>() : null;
                if ((bool?)row["nativeTransport"] == true) nextTransports.Add(id);
                if (row["workspace"] is JsonValue workspaceValue)
                {
                    var workspace = workspaceValue.GetValue<string>();
                    if (Path.IsPathFullyQualified(workspace)) nextSeedWorkspaces[id] = workspace;
                }
                var kind = row["kind"]?.GetValue<string>();
                if ((kind is "store" or "both") && hasData)
                {
                    nextStores.Add(id);
                    nextSeeds.Add(id);
                }
                if ((kind is "both" or "spawn") && !string.IsNullOrWhiteSpace(binPath))
                    nextBins[id] = binPath;
            }
            detectedStores.Clear();
            detectedStores.UnionWith(nextStores);
            seedStores.Clear();
            seedStores.UnionWith(nextSeeds);
            nativeTransports.Clear();
            nativeTransports.UnionWith(nextTransports);
            seedWorkspaces.Clear();
            foreach (var (id, workspace) in nextSeedWorkspaces) seedWorkspaces[id] = workspace;
            detectedBins.Clear();
            foreach (var (id, bin) in nextBins) detectedBins[id] = bin;
            acpCandidates.Clear();
            foreach (var (id, candidate) in nextCandidates) acpCandidates[id] = candidate;
            Directory.CreateDirectory(LinkProtocol.Root);
            LinkIdentity.SaveAtomic(discoveryFile, JsonSerializer.SerializeToUtf8Bytes(
                acpCandidates.Values.Select(c => c.Raw).ToArray(), LinkProtocol.Json));
            detectAt = DateTimeOffset.UtcNow;
            detectSignature = signature;
            var seeded = false;
            foreach (var id in seedStores)
            {
                if (disabledStores.Contains(id) || entries.Any(e => e.Engine == id)) continue;
                var project = seedWorkspaces.TryGetValue(id, out var workspace) && Directory.Exists(workspace)
                    ? workspace : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                entries.Add(new Entry(id + "-" + Convert.ToHexStringLower(
                    System.Security.Cryptography.RandomNumberGenerator.GetBytes(4)),
                    id, project, null, null, false, Enabled: true));
                seeded = true;
            }
            if (seeded) Save();
        }
        catch (Exception error) when (error is IOException or Win32Exception or JsonException
            or InvalidOperationException || error is OperationCanceledException && !cancellation.IsCancellationRequested)
        {
            // node/bridge missing or malformed output — keep the last
            // successful discovery fallback and retry on the next refresh.
        }
    }

    private Launch PrepareLaunch(Entry entry, Child child, bool pooled)
    {
        if (!File.Exists(nodeExe)) throw new IOException("安装缺少 gateway-node.exe");
        if (!File.Exists(bridge)) throw new IOException("安装缺少 cli-bridge 组件");
        AcpCandidate? acp = null;
        if (IsAcpEngine(entry.Engine))
        {
            if (!AcpAvailable(entry.Engine) || !TryGetAcpCandidate(entry.Engine, out acp))
                throw new IOException("ACP Agent 未安装或检测失败，请重新扫描。");
        }
        var port = pooled ? 0 : FreePort();
        child.Token = Convert.ToHexStringLower(
            System.Security.Cryptography.RandomNumberGenerator.GetBytes(24));
        var launch = LinkHost.ProcessInfo(nodeExe, entry.Project);
        var path = Environment.GetEnvironmentVariable("PATH") ?? "";
        if (acp is not null)
        {
            var directories = new[] { Path.GetDirectoryName(acp.ProviderCommand), Path.GetDirectoryName(nodeExe) }
                .Where(d => !string.IsNullOrWhiteSpace(d)).ToArray();
            if (directories.Length > 0)
                path = string.Join(Path.PathSeparator, directories.Append(path));
        }
        launch.Environment["PATH"] = path;
        launch.Environment["PATHEXT"] = Environment.GetEnvironmentVariable("PATHEXT") ?? "";
        launch.Environment["ComSpec"] = Environment.GetEnvironmentVariable("ComSpec") ?? "";
        launch.Environment["WORKER_LOCAL_TOKEN"] = child.Token;
        if (entry.Engine == "devin" && DevinLocal.FindExecutable() is { } devin)
            launch.Environment["XAGT_DEVIN_DESKTOP_BIN"] = devin;
        if (acp is not null)
        {
            launch.Environment["XAGT_ACP_APPROVED_PROJECT"] = entry.Project;
            launch.Environment["XAGT_ACP_STATE_ROOT"] = Path.Combine(LinkProtocol.Root, "acp-state");
        }
        if (File.Exists(botHookPython))
            launch.Environment["AGENT_LINK_PYTHON"] = botHookPython;
        else if (Environment.GetEnvironmentVariable("AGENT_LINK_PYTHON") is { Length: > 0 } configuredPython)
            launch.Environment["AGENT_LINK_PYTHON"] = configuredPython;
        // Provider auth for spawned CLIs: file-based login (~/.claude,
        // ~/.codex) rides on the whitelisted profile vars above; API-key style
        // auth needs the actual env values through.
        foreach (var name in new[] { "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CC_SWITCH_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME" })
            if (Environment.GetEnvironmentVariable(name) is { } secret)
                launch.Environment[name] = secret;
        // "official" skips cc entirely; auto/cc resolve the attach state —
        // a proxied route wins over ambient env for metering/failover.
        // A store child spawns no CLI itself but side questions may spawn any
        // engine — hand it every attached engine's proxy env up front.
        if (entry.Executable is null)
        {
            child.CcRoute = null;
            foreach (var qe in new[] { "claude", "codex" })
                if (CcSwitch.Resolve(qe) is { } qRoute) CcSwitch.Apply(qRoute, qe, launch);
        }
        else
        {
            child.CcRoute = entry.Provider == "official" ? null : CcSwitch.Resolve(entry.Engine);
            if ((entry.Provider == "cc" || child.CcRoute != null) && !RouteAvailable(child.CcRoute))
                throw new IOException("CC_ROUTE_UNAVAILABLE");
            launch.Environment["XAGT_CC_MODE"] = entry.Provider == "official" ? "official" : child.CcRoute == null ? "direct" : "proxy";
            if (entry.Provider == "cc") launch.Environment["XAGT_CC_FORCED"] = "1";
            if (child.CcRoute is { } ccRoute) CcSwitch.Apply(ccRoute, entry.Engine, launch);
        }
        // The project id crosses the wire inside scope grants where only the
        // gateway's id shape is legal — a basename that isn't (e.g. a
        // non-ASCII profile dir like %USERPROFILE%) is hashed instead so the
        // backend stays reachable instead of being silently dropped.
        var projectId = EntryProjectId(entry);
        var projectName = Path.GetFileName(entry.Project.TrimEnd(Path.DirectorySeparatorChar)) ?? "workspace";
        launch.ArgumentList.Add(bridge);
        launch.ArgumentList.Add("serve");
        launch.ArgumentList.Add("--engine"); launch.ArgumentList.Add(entry.Engine);
        launch.ArgumentList.Add("--state"); launch.ArgumentList.Add(Path.Combine(stateRoot, entry.Key));
        if (!pooled) { launch.ArgumentList.Add("--port"); launch.ArgumentList.Add(port.ToString()); }
        launch.ArgumentList.Add("--project"); launch.ArgumentList.Add(entry.Project);
        if (entry.RouteProjectId is null && new PhoneWorkspaceGroups(LinkProtocol.Root).Policies.Values.SelectMany(r=>r)
            .Any(r=>r.System && string.Equals(r.Path,entry.Project,StringComparison.OrdinalIgnoreCase)))
        {
            launch.ArgumentList.Add("--phone-default"); launch.ArgumentList.Add("1");
        }
        launch.ArgumentList.Add("--project-id"); launch.ArgumentList.Add(projectId);
        launch.ArgumentList.Add("--project-name"); launch.ArgumentList.Add(projectName);
        if (entry.Executable is { } exe)
        {
            launch.ArgumentList.Add("--executable"); launch.ArgumentList.Add(exe);
        }
        launch.ArgumentList.Add("--skip-permissions"); launch.ArgumentList.Add(entry.SkipPermissions ? "on" : "off");
        var model = entry.Model
            ?? (child.CcRoute is { Proxied: true } ? child.CcRoute.Models?.FirstOrDefault() : null);
        if (model is { }) { launch.ArgumentList.Add("--model"); launch.ArgumentList.Add(model); }
        var command = !pooled ? null : new PoolCommand(entry.Key, new {
            args = launch.ArgumentList.Skip(1).ToArray(), state = Path.Combine(stateRoot,entry.Key),
            cwd = launch.WorkingDirectory, env = launch.Environment.Where(pair => pair.Value != null)
                .ToDictionary(pair => pair.Key,pair => pair.Value),
            engine = entry.Engine, project = entry.Project, fingerprint = acp?.ProviderFingerprint
        }, null);
        return new(entry, child, acp, launch, port, command);
    }

    private async Task StartBatchAsync(List<Launch> launches, CancellationToken cancellation)
    {
        OwnedProcess? supervisor = null;
        Dictionary<string, int>? ports = null;
        if (launches[0].Command != null)
        {
            try { (supervisor, ports) = await PoolAsync(launches.Select(row => row.Command!)); }
            catch (Exception error) when (LaunchError(error, cancellation))
            {
                foreach (var row in launches) Failed(row.Child, error);
                return;
            }
        }
        foreach (var row in launches)
        {
            try
            {
                var port = row.Port;
                if (ports != null && !ports.TryGetValue(row.Entry.Key, out port))
                    throw new IOException("执行服务忙，稍后重试");
                await ConnectAsync(row, supervisor, port, cancellation);
            }
            catch (Exception error) when (LaunchError(error, cancellation)) { Failed(row.Child, error); }
        }
    }

    private async Task ConnectAsync(Launch row, OwnedProcess? supervisor, int port, CancellationToken cancellation)
    {
        var (entry, child, acp, launch, _, _) = row;
        var owned = supervisor ?? new OwnedProcess(launch, signalStart:false);
        if (supervisor == null)
        {
            _ = owned.Process.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
            _ = owned.Process.StandardError.BaseStream.CopyToAsync(Stream.Null);
        }
        child.Pooled = supervisor != null;
        child.Lease = null;
        child.Process = owned;
        child.Port = port;
        child.Registered = false;
        child.AcpProvider = acp?.ProviderCommand;
        child.AcpFingerprint = acp?.ProviderFingerprint;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(StartupTimeout);
        while (true)
        {
            if (owned.Process.HasExited) throw new IOException("进程已退出（" + owned.Process.ExitCode + "）");
            try
            {
                using var request = new HttpRequestMessage(HttpMethod.Get,
                    $"http://127.0.0.1:{port}/local/v1/identity");
                request.Headers.Authorization = new("Bearer", child.Token);
                using var response = await probe.SendAsync(request, timeout.Token);
                if (response.IsSuccessStatusCode)
                {
                    var view = JsonNode.Parse(await response.Content.ReadAsStringAsync(timeout.Token));
                    child.StoreId = view?["storeId"]?.GetValue<string>();
                    savedStoreIds[entry.Key] = child.StoreId;
                    break;
                }
            }
            catch (HttpRequestException) { }
            await Task.Delay(300, timeout.Token);
        }
        await RegisterAsync(entry, child, cancellation);
    }

    private async Task RegisterAsync(Entry entry, Child child, CancellationToken cancellation)
    {
        try { await owner(HttpMethod.Delete, "worker-registrations/managed-" + entry.Key, null, cancellation); }
        catch (Exception error) when (error is HttpRequestException or IOException or InvalidOperationException) { }
        var projectId = Path.GetFileName(entry.Project.TrimEnd(Path.DirectorySeparatorChar)) ?? "workspace";
        await owner(HttpMethod.Post, "worker-registrations", new
        {
            connectionId = "managed-" + entry.Key,
            url = $"http://127.0.0.1:{child.Port}/",
            token = child.Token,
            displayName = DisplayName(entry.Engine) + " · " + projectId,
        }, cancellation);
        child.Registered = true;
        child.Detail = null;
    }

    private async Task StopChildAsync(string key, Child child, bool unregister)
    {
        if (child.Pooled && child.Process is { Process.HasExited: false })
        {
            var (_, ports) = await PoolAsync([new(key, null, child.Lease)]);
            if (!ports.ContainsKey(key)) throw new IOException("执行服务忙，稍后重试");
        }
        children.Remove(key);
        if (unregister && child.Registered)
        {
            try { await owner(HttpMethod.Delete, "worker-registrations/managed-" + key, null, CancellationToken.None); }
            catch (Exception error) when (error is HttpRequestException or IOException or InvalidOperationException) { }
        }
        if (!child.Pooled && child.Process is { } owned)
        {
            try { await owned.StopAsync(TimeSpan.FromSeconds(4)); }
            catch (Exception error) when (error is IOException or Win32Exception or InvalidOperationException) { }
            owned.Dispose();
        }
        child.Process = null;
        child.Registered = false;
    }

    /// <summary>Adopt a vendor-CLI session into this managed workspace: creates
    /// a quiescent task bound to the session id via the bridge's adoptSessionId —
    /// imported messages show on the phone and the first new message resumes the
    /// session through `exec resume` / `--resume`.</summary>
    internal async Task<JsonNode?> AdoptAsync(string key, string? file, string? title,
        CancellationToken cancellation)
    {
        var entry = FindEntry(key);
        var child = children.GetValueOrDefault(key);
        if (!entry.Enabled || child?.Process is not { Process.HasExited: false })
            throw new IOException("工作区未运行——先启用它再接管会话");
        if (file is not { Length: > 0 }) throw new IOException("缺少会话文件");
        var full = Path.GetFullPath(file);
        if (!full.StartsWith(HistoryRoot(entry.Engine) + Path.DirectorySeparatorChar,
            StringComparison.OrdinalIgnoreCase))
            throw new IOException("会话文件不在引擎目录内");
        var match = System.Text.RegularExpressions.Regex.Match(Path.GetFileName(full),
            "([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})");
        if (!match.Success) throw new IOException("无法从会话文件解析会话 ID");
        using var request = new HttpRequestMessage(HttpMethod.Post,
            $"http://127.0.0.1:{child.Port}/local/v1/tasks");
        request.Headers.Authorization = new("Bearer", child.Token);
        request.Content = System.Net.Http.Json.JsonContent.Create(new
        {
            requestKey = "adopt-" + entry.Key + "-"
                + Convert.ToHexStringLower(System.Security.Cryptography.RandomNumberGenerator.GetBytes(4)),
            projectId = EntryProjectId(entry),
            engineId = entry.Engine,
            instruction = "接管会话：" + (title is { Length: > 0 } t ? t[..Math.Min(60, t.Length)] : match.Groups[1].Value[..8]),
            adoptSessionId = match.Groups[1].Value,
        });
        using var response = await probe.SendAsync(request, cancellation);
        var text = await response.Content.ReadAsStringAsync(cancellation);
        if (!response.IsSuccessStatusCode)
        {
            var code = JsonNode.Parse(text)?["code"]?.GetValue<string>();
            throw new IOException(code is "ADOPT_WRONG_PROJECT"
                ? "此会话属于别的工作区目录，先把工作区切到会话所在项目"
                : code ?? $"HTTP {(int)response.StatusCode}");
        }
        return JsonNode.Parse(text);
    }

    /// <summary>Shared-session surface: the running bridge's project-scoped
    /// session list (same rows the phone sees — cwd inside the workspace,
    /// live badges) via GET /local/v1/history?engine&projectId.</summary>
    internal async Task<JsonNode?> SessionListAsync(string key, CancellationToken cancellation)
    {
        var (entry, child) = Running(key);
        using var request = BridgeRequest(child, HttpMethod.Get,
            $"local/v1/history?engine={Uri.EscapeDataString(entry.Engine)}"
            + $"&projectId={Uri.EscapeDataString(EntryProjectId(entry))}&limit=30&providerBindings=1");
        using var response = await sessionClient.SendAsync(request, cancellation);
        var history = await BridgeJsonAsync(response, cancellation);
        if (history?["items"] is not JsonArray sessions) return history;
        using var attention = BridgeRequest(child, HttpMethod.Get,
            $"local/v1/workbench/attention?engine={Uri.EscapeDataString(entry.Engine)}&projectId={Uri.EscapeDataString(EntryProjectId(entry))}");
        using var active = await sessionClient.SendAsync(attention, cancellation);
        if (active.IsSuccessStatusCode && (await BridgeJsonAsync(active, cancellation))?["items"] is JsonArray waiting)
            foreach (var row in waiting.OfType<JsonObject>())
            {
                if (row["id"]?.GetValue<string>() is not { } sessionId) continue;
                var known = sessions.FirstOrDefault(s => (string?)s?["id"] == sessionId);
                if (known is null) sessions.Add(row.DeepClone());
                else known["runState"] = "WAITING_INPUT";
            }
        return history;
    }

    /// <summary>One page of a session's normalized transcript —
    /// `worker-vendor-transcript/1`. `after`+`wait`+`liveSeq` turn the call
    /// into the bridge's long-poll; `wait` is clamped so the whole
    /// App→Host→bridge hop stays inside the 10s pipe deadline.</summary>
    internal async Task<JsonNode?> SessionTranscriptAsync(string key, string? sessionId,
        JsonNode args, CancellationToken cancellation)
    {
        var (entry, child) = Running(key);
        if (sessionId is not { Length: > 0 and < 129 })
            throw new IOException("缺少会话 ID");
        var query = $"engine={Uri.EscapeDataString(entry.Engine)}"
            + $"&projectId={Uri.EscapeDataString(EntryProjectId(entry))}&limit=20";
        var before = args["before"]?.GetValue<string>();
        var after = args["after"]?.GetValue<string>();
        if (before is { Length: > 0 }) query += "&before=" + Uri.EscapeDataString(before);
        else if (after is { Length: > 0 }) query += "&after=" + Uri.EscapeDataString(after);
        if (after is { Length: > 0 } && args["wait"]?.GetValue<int>() is { } wait)
            query += "&wait=" + Math.Clamp(wait, 1, 5);
        if (args["liveSeq"]?.GetValue<int>() is { } liveSeq)
            query += "&liveSeq=" + liveSeq;
        using var request = BridgeRequest(child, HttpMethod.Get,
            $"local/v1/history/sessions/{Uri.EscapeDataString(sessionId)}?{query}");
        using var response = await sessionClient.SendAsync(request, cancellation);
        return await BridgeJsonAsync(response, cancellation);
    }

    /// <summary>Phone-parity send: the shared-session launch contract —
    /// POST /local/v1/tasks {sharedSession:true, adoptSessionId}. With a
    /// sessionId the bridge adopts it (injects into a managed TUI when the
    /// session's window is open, otherwise spawns the engine's resume);
    /// without one it launches a fresh session — that's the "new session"
    /// path. Errors surface as the bridge's {code}.</summary>
    private static string RouteRevision(Entry entry, CcSwitch.Route? route)
    {
        // A proxy credential is compared locally only. Never use it in the public fingerprint.
        var data = JsonSerializer.SerializeToUtf8Bytes(new {entry.Key, entry.Project, entry.Engine, entry.Provider,
            mode = route?.Proxied, route?.RouteName, route?.Models});
        return Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(data));
    }

    private static async Task ValidateRoute(Entry entry, Child child, JsonNode? args, CancellationToken cancellation)
    {
        if (!CcSwitch.SupportsRouting(entry.Engine) || entry.Executable is null) return;
        var pin = args?["workbenchProvider"]?["ref"]?.GetValue<string>();
        if (pin is not null && pin != "follow")
        {
            if (entry.Provider != null) throw new IOException("CC_POLICY_CONFLICT");
            if (args?["model"]?.GetValue<string>() is not {Length: > 0}) throw new IOException("MODEL_REF_REQUIRED");
            return;
        }
        var current = entry.Provider == "official" ? null : CcSwitch.Resolve(entry.Engine);
        if ((entry.Provider == "cc" || current != null) && !RouteAvailable(current)) throw new IOException("CC_ROUTE_UNAVAILABLE");
        if (current?.BaseUrl != child.CcRoute?.BaseUrl || current?.Token != child.CcRoute?.Token ||
            RouteRevision(entry,current) != RouteRevision(entry,child.CcRoute)) throw new IOException("MODEL_OVERRIDE_REQUIRES_IDLE");
        if (args != null && (string?)args["hostRouteRevision"] != RouteRevision(entry,current))
            throw new IOException("CC_PROVIDER_CHANGED");
        if (current?.BaseUrl is { } address)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
            timeout.CancelAfter(750);
            using var client = new TcpClient();
            var uri = new Uri(address);
            try { await client.ConnectAsync(uri.Host,uri.Port,timeout.Token); }
            catch (Exception ex) when (ex is SocketException or OperationCanceledException)
            { throw new IOException("CC_ROUTE_UNAVAILABLE"); }
        }
    }

    private static void RequireStore(Entry entry, Child child, JsonNode args)
    {
        if (!CcSwitch.SupportsRouting(entry.Engine) || entry.Executable == null) throw new IOException("CC_UNSUPPORTED");
        if (child.StoreId == null || child.StoreId != (string?)args["backendStoreId"])
            throw new IOException("STORE_IDENTITY_CHANGED");
        if (args["requestKey"]?.GetValue<string>() is not { } requestKey || !EngineShape.IsMatch(requestKey))
            throw new IOException("INVALID_REQUEST");
    }

    internal async Task<JsonNode?> ProviderReceiptAsync(string key, JsonNode args, CancellationToken cancellation)
    {
        var (entry,child) = Running(key);
        RequireStore(entry,child,args);
        var requestKey = (string)args["requestKey"]!;
        using var request = BridgeRequest(child,HttpMethod.Get,"local/v1/task-requests/"+requestKey);
        using var response = await sessionClient.SendAsync(request,cancellation);
        var receipt = await BridgeJsonAsync(response,cancellation);
        if ((string?)receipt?["requestKey"] != requestKey || (string?)receipt?["taskId"] is not { Length: > 0 } id)
            throw new IOException("LINK_PROTOCOL");
        if (!EngineShape.IsMatch(id)) throw new IOException("LINK_PROTOCOL");
        using var taskRequest = BridgeRequest(child,HttpMethod.Get,"local/v1/tasks/"+id);
        using var details = await sessionClient.SendAsync(taskRequest,cancellation);
        var task = await BridgeJsonAsync(details,cancellation);
        if ((string?)task?["storeId"] != child.StoreId || (string?)task?["taskId"] != id)
            throw new IOException("STORE_IDENTITY_CHANGED");
        var state = (string?)task?["state"] is "FAILED" or "CANCELLED" ? "FAILED" : (string?)receipt?["state"];
        return new JsonObject {["requestKey"]=requestKey,["taskId"]=id,["state"]=state};
    }

    internal async Task<JsonNode?> SessionSendAsync(string key, string? sessionId,
        string? instruction, string? requestKey, CancellationToken cancellation, string? model = null, string? effort = null, string? accessMode = null, JsonArray? materials = null, JsonNode? providerArgs = null)
    {
        var (entry, child) = Running(key);
        if (sessionId is { Length: >= 129 })
            throw new IOException("会话 ID 无效");
        if (instruction is not { Length: > 0 } text || text.Trim().Length == 0)
            throw new IOException("消息内容为空");
        if (System.Text.Encoding.UTF8.GetByteCount(text) > 16384)
            throw new IOException("消息太长");
        var key0 = requestKey is { Length: > 0 and < 129 } ? requestKey
            : "link-" + Convert.ToHexStringLower(System.Security.Cryptography.RandomNumberGenerator.GetBytes(8));
        var body = new JsonObject
        {
            ["requestKey"] = key0,
            ["projectId"] = EntryProjectId(entry),
            ["engineId"] = entry.Engine,
            ["instruction"] = text,
            ["sharedSession"] = true,
        };
        if (accessMode != null)
        {
            if (accessMode is not ("workspace" or "phone" or "open")) throw new IOException("INVALID_REQUEST");
            body["workbenchPolicy"] = true;
            body["accessMode"] = accessMode;
        }
        if (materials != null) body["materials"] = materials.DeepClone();
        if (model != null) body["model"] = model;
        if (effort != null) body["effort"] = effort;
        if (sessionId is { Length: > 0 }) body["adoptSessionId"] = sessionId;
        if (providerArgs != null)
        {
            RequireStore(entry, child, providerArgs);
            if (providerArgs["workbenchProvider"] is not JsonObject pin || accessMode == null ||
                pin.Count != 2 || pin["ref"] == null || pin["revision"] == null) throw new IOException("INVALID_PROVIDER");
            body["workbenchProvider"] = pin.DeepClone();
        }
        await ValidateRoute(entry,child,providerArgs,cancellation);
        var current = Running(key);
        if (current.Child != child || current.Entry != entry) throw new IOException("LOCAL_SOURCE_IDENTITY_CHANGED");
        if (providerArgs != null) RequireStore(entry,child,providerArgs);
        using var request = BridgeRequest(child, HttpMethod.Post, providerArgs != null ? "local/v1/provider-tasks" : "local/v1/tasks");
        request.Headers.Add("Idempotency-Key", key0);
        request.Content = System.Net.Http.Json.JsonContent.Create(body);
        using var response = await sessionClient.SendAsync(request, cancellation);
        return await BridgeJsonAsync(response, cancellation);
    }

    internal async Task<JsonNode?> WorkbenchAsync(string key, string operation, JsonNode? args, CancellationToken cancellation)
    {
        var (entry, child) = Running(key);
        var query = $"?engine={Uri.EscapeDataString(entry.Engine)}&projectId={Uri.EscapeDataString(EntryProjectId(entry))}";
        var path = "local/v1/workbench/" + operation;
        if (operation == "files")
        {
            var needle = args?["query"]?.GetValue<string>();
            if (string.IsNullOrWhiteSpace(needle) || needle.Length > 256) throw new IOException("INVALID_REQUEST");
            path = "local/v1/projects/" + Uri.EscapeDataString(EntryProjectId(entry)) + "/file-search";
            query += "&q=" + Uri.EscapeDataString(needle);
            if (args?["sessionId"]?.GetValue<string>() is { Length: > 0 } sid) query += "&sessionId="+Uri.EscapeDataString(sid);
        }
        else if (operation is not ("capabilities" or "extensions"))
        {
            if (args?["sessionId"]?.GetValue<string>() is not { Length: > 0 and < 129 } id
                || !System.Text.RegularExpressions.Regex.IsMatch(id, @"^[\w-][\w.-]*$"))
                throw new IOException("INVALID_REQUEST");
            path += "/" + Uri.EscapeDataString(id);
        }
        if (operation == "review" && args?["turnId"]?.GetValue<string>() is { Length: > 0 and < 129 } turn)
            query += "&turnId=" + Uri.EscapeDataString(turn);
        if (operation == "run" && args?["taskId"]?.GetValue<string>() is { Length: > 0 and < 129 } task)
            query += "&taskId=" + Uri.EscapeDataString(task);
        using var request = BridgeRequest(child, operation == "action" ? HttpMethod.Post : HttpMethod.Get, path + query);
        if (operation == "action") request.Content = System.Net.Http.Json.JsonContent.Create(args);
        using var response = await sessionClient.SendAsync(request, cancellation);
        var result = await BridgeJsonAsync(response, cancellation);
        if (operation == "capabilities" && result is JsonObject cap)
        {
            cap["desktopComposer"] = true;
            if (cap["providerTasksVersion"]?.GetValue<int>() == 1 && cap["ccSwitch"] is JsonObject cc &&
                entry.Executable != null && CcSwitch.SupportsRouting(entry.Engine) && child.StoreId != null)
            {
                var route = entry.Provider == "official" ? null : CcSwitch.Resolve(entry.Engine);
                var mode = route == null ? "direct" : !RouteAvailable(route) ? "unknown" :
                    route.RouteName == "aggregate" ? "aggregate" : "proxy";
                cap["providerComposeVersion"]=1;
                cap["backendStoreId"]=child.StoreId;
                cap["routeMode"]=mode;
                cap["hostRouteRevision"]=RouteRevision(entry,route);
                if (entry.Provider != null || mode == "unknown") cc["providers"]=new JsonArray();
                if (mode != "direct" || entry.Provider=="official") cc.Remove("current");
                if (entry.Provider=="official") cc.Remove("error");
                if (route?.BaseUrl != child.CcRoute?.BaseUrl || route?.Token != child.CcRoute?.Token ||
                    RouteRevision(entry,route) != RouteRevision(entry,child.CcRoute))
                    cc["error"]="MODEL_OVERRIDE_REQUIRES_IDLE";
                if (entry.Provider=="cc" && route==null || mode=="unknown") cc["error"]="CC_ROUTE_UNAVAILABLE";
                if (JsonSerializer.SerializeToUtf8Bytes(cap,LinkProtocol.Json).Length > 129000)
                {
                    cc["providers"]=new JsonArray();
                    cap["models"]=new JsonArray();
                    cap["catalogTruncated"]=true;
                    cc["error"]="CC_CATALOG_TOO_LARGE";
                }
            }
            else cap.Remove("ccSwitch");
        }
        return result;
    }

    internal async Task<JsonNode?> CreateStudioJobAsync(string key, string kind, JsonNode args, CancellationToken cancellation)
    {
        var (entry, child) = Running(key);
        if (child.StoreId is not { Length: > 0 } store) throw new IOException("WORKSPACE_OFFLINE");
        var project = EntryProjectId(entry);
        var target = new JsonObject { ["backendStoreId"]=store, ["projectId"]=project, ["engineId"]=entry.Engine };
        var instruction = args["instruction"]?.GetValue<string>();
        var requestKey = args["requestKey"]?.GetValue<string>();
        if (string.IsNullOrWhiteSpace(instruction) || instruction.Length>10000 || string.IsNullOrWhiteSpace(requestKey)) throw new IOException("INVALID_REQUEST");
        if (kind == "bot")
        {
            if(entry.Engine!="codex") throw new IOException("BOT_COORDINATOR_UNSUPPORTED");
            using var check=BridgeRequest(child,HttpMethod.Post,"local/v1/task-preflights");
            check.Content=System.Net.Http.Json.JsonContent.Create(new {projectId=project,engineId=entry.Engine});
            using var reply=await sessionClient.SendAsync(check,cancellation);
            var spec=await BridgeJsonAsync(reply,cancellation);
            target["optionsRevision"]=spec?["optionsRevision"]?.DeepClone();
            target["requestKey"]=requestKey; target["instruction"]=instruction; target["accessMode"]="workspace";
            return await owner(HttpMethod.Post,"workbench-bots",new {deviceId=args["deviceId"]?.GetValue<string>(),request=target},cancellation);
        }
        return await owner(HttpMethod.Post,"local-schedules",new {requestKey,instruction,target,
            timezone=args["timezone"]?.GetValue<string>(),schedule=args["schedule"]},cancellation);
    }

    internal async Task<JsonNode?> AttachAsync(string key, string path, CancellationToken cancellation)
    {
        var (entry, child) = Running(key);
        if (!Path.IsPathFullyQualified(path) || path.StartsWith(@"\\", StringComparison.Ordinal)) throw new IOException("INVALID_REQUEST");
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        var length = file.Length;
        if (length <= 0 || length > 20 * 1024 * 1024) throw new IOException("MATERIAL_TOO_LARGE");
        var hash = Convert.ToHexStringLower(await System.Security.Cryptography.SHA256.HashDataAsync(file,cancellation));
        file.Position = 0;
        var upload = Guid.NewGuid().ToString("N");
        var name = Path.GetFileName(path);
        var mime = Path.GetExtension(path).ToLowerInvariant() switch { ".png" => "image/png", ".jpg" or ".jpeg" => "image/jpeg", ".webp" => "image/webp", _ => "application/octet-stream" };
        async Task<JsonNode> Post(string tail, object body)
        {
            using var req = BridgeRequest(child,HttpMethod.Post,"local/v1/material-uploads"+tail);
            req.Content = System.Net.Http.Json.JsonContent.Create(body);
            using var reply = await sessionClient.SendAsync(req,cancellation);
            var r = await BridgeJsonAsync(reply,cancellation) ?? throw new IOException("LINK_PROTOCOL");
            if (r["uploadKey"]?.GetValue<string>() != upload || r["sha256"]?.GetValue<string>() != hash) throw new IOException("LINK_PROTOCOL");
            return r;
        }
        await Post("",new {uploadKey=upload,name,mediaType=mime,sizeBytes=length,sha256=hash,target=new {projectId=EntryProjectId(entry),engineId=entry.Engine}});
        try
        {
            var buf = new byte[196608]; int n; long offset=0;
            while ((n=await file.ReadAsync(buf,cancellation)) > 0)
            {
                var digest=Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(buf.AsSpan(0,n)));
                var r=await Post($"/{upload}/chunks/{offset}",new {chunkDigest=digest,dataBase64=Convert.ToBase64String(buf,0,n)});
                offset+=n; if(r["nextOffset"]?.GetValue<long>()!=offset) throw new IOException("LINK_PROTOCOL");
            }
            var seal=await Post($"/{upload}/seal",new {sha256=hash});
            if(seal["state"]?.GetValue<string>()!="SEALED") throw new IOException("LINK_PROTOCOL");
            return new JsonObject {["name"]=name,["materialRef"]=seal["materialRef"]?.DeepClone(),["sha256"]=hash};
        }
        catch { try { await Post($"/{upload}/cancel", new {}); } catch (Exception) {} throw; }
    }

    private (Entry Entry, Child Child) Running(string key)
    {
        var entry = FindEntry(key);
        var child = children.GetValueOrDefault(key);
        if (!entry.Enabled || child?.Process is not { Process.HasExited: false })
            throw new IOException("工作区未运行——先启用它再打开会话");
        return (entry, child);
    }

    private static HttpRequestMessage BridgeRequest(Child child, HttpMethod method, string path)
    {
        var request = new HttpRequestMessage(method, $"http://127.0.0.1:{child.Port}/{path}");
        request.Headers.Authorization = new("Bearer", child.Token);
        if (child.StoreId != null) request.Headers.Add("X-Worker-Local-Store",child.StoreId);
        return request;
    }

    private static async Task<JsonNode?> BridgeJsonAsync(HttpResponseMessage response,
        CancellationToken cancellation)
    {
        var text = await response.Content.ReadAsStringAsync(cancellation);
        if (!response.IsSuccessStatusCode)
            throw new IOException(JsonNode.Parse(text)?["code"]?.GetValue<string>()
                ?? $"HTTP {(int)response.StatusCode}");
        return string.IsNullOrWhiteSpace(text) ? null : JsonNode.Parse(text);
    }

    /// <summary>Local vendor-CLI session history: the bundled cli-bridge's
    /// `history` subcommand scans the engine's session root (read-only) and
    /// emits one JSON document. The file arg must stay inside that root.</summary>
    internal async Task<JsonNode?> HistoryListAsync(string engine, CancellationToken cancellation) =>
        await RunHistoryAsync(engine, null, cancellation);

    internal async Task<JsonNode?> HistoryReadAsync(string engine, string? file, CancellationToken cancellation)
    {
        if (file is not { Length: > 0 }) throw new IOException("缺少会话文件");
        var root = HistoryRoot(engine);
        var full = Path.GetFullPath(file);
        if (!full.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            throw new IOException("会话文件不在引擎目录内");
        return await RunHistoryAsync(engine, full, cancellation);
    }

    private static string HistoryRoot(string engine) => engine switch
    {
        "codex" => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            ".codex", "sessions"),
        "claude" => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            ".claude", "projects"),
        _ => throw new IOException("不支持查看历史的引擎：" + engine),
    };

    private async Task<JsonNode?> RunHistoryAsync(string engine, string? file, CancellationToken cancellation)
    {
        var root = HistoryRoot(engine);
        if (!File.Exists(nodeExe) || !File.Exists(bridge))
            throw new IOException("安装缺少 cli-bridge 组件");
        var launch = LinkHost.ProcessInfo(nodeExe,
            Directory.Exists(root) ? root : LinkProtocol.Root);
        launch.ArgumentList.Add(bridge);
        launch.StandardOutputEncoding = System.Text.Encoding.UTF8;
        launch.ArgumentList.Add("history");
        launch.ArgumentList.Add("--engine"); launch.ArgumentList.Add(engine);
        launch.ArgumentList.Add("--root"); launch.ArgumentList.Add(root);
        launch.ArgumentList.Add("--limit"); launch.ArgumentList.Add(file is null ? "10" : "60");
        if (file is not null) { launch.ArgumentList.Add("--file"); launch.ArgumentList.Add(file); }
        using var process = WindowsSession.StartChild(launch) ?? throw new IOException("读取进程启动失败");
        _ = process.StandardError.BaseStream.CopyToAsync(Stream.Null);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(TimeSpan.FromSeconds(15));
        try
        {
            var output = process.StandardOutput.ReadToEndAsync(timeout.Token);
            await process.WaitForExitAsync(timeout.Token);
            var text = await output;
            return string.IsNullOrWhiteSpace(text) ? null : JsonNode.Parse(text);
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(); } catch (Exception error) when (error is InvalidOperationException or Win32Exception) { }
            throw;
        }
    }

    internal async Task<(bool Ok, string? Detail)> TestAsync(string key)
    {
        var entry = FindEntry(key);
        var child = children.GetValueOrDefault(key);
        if (child?.Process is not { Process.HasExited: false })
            return (false, "未运行——先启用此工作区");
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get,
                $"http://127.0.0.1:{child.Port}/local/v1/identity");
            request.Headers.Authorization = new("Bearer", child.Token);
            using var response = await probe.SendAsync(request, CancellationToken.None);
            response.EnsureSuccessStatusCode();
            var body = await response.Content.ReadAsStringAsync();
            return (true, body.Length > 512 ? body[..512] : body);
        }
        catch (Exception error) when (error is HttpRequestException or IOException or OperationCanceledException)
        {
            return (false, "引擎不可达：" + error.Message);
        }
    }

    /// <summary>Resolve a CLI name to an absolute executable using the host's
    /// own PATH plus vendor install locations the CLI never adds itself to.</summary>
    internal static string? FindExecutable(string engine)
    {
        foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "")
            .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            foreach (var ext in new[] { ".exe", ".cmd", ".bat" })
            {
                var candidate = Path.Combine(dir, engine + ext);
                if (File.Exists(candidate)) return candidate;
            }
        }
        if (engine == "claude")
        {
            var p = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                ".local", "bin", "claude.exe");
            if (File.Exists(p)) return p;
        }
        if (engine == "codex")
        {
            var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "OpenAI", "Codex", "bin");
            if (Directory.Exists(root))
                foreach (var dir in Directory.EnumerateDirectories(root).OrderBy(d => d))
                {
                    var p = Path.Combine(dir, "codex.exe");
                    if (File.Exists(p)) return p;
                }
        }
        if (engine == "opencode")
        {
            // The desktop app bundles resources\opencode-cli.exe under
            // @opencode-* folders, including updater's .update-<hash> twins —
            // newest folder name first so an update-in-place wins.
            var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Programs");
            if (Directory.Exists(root))
                foreach (var dir in Directory.EnumerateDirectories(root, "@opencode*")
                             .OrderByDescending(d => d))
                {
                    var p = Path.Combine(dir, "resources", "opencode-cli.exe");
                    if (File.Exists(p)) return p;
                }
        }
        return null;
    }

    internal string DisplayName(string engine)
    {
        if (AcpShape.IsMatch(engine))
        {
            if (TryGetAcpCandidate(engine, out var candidate) && !string.IsNullOrWhiteSpace(candidate.DisplayName))
                return candidate.DisplayName;
            return engine switch
            {
                "acp-grok-cli" or "acp-cursor" => "Grok Build CLI",
                "acp-gemini" => "Gemini CLI",
                _ => engine,
            };
        }
        return engine switch
        {
            "claude" => "Claude",
            "codex" => "Codex",
            "pi" => "Sage Pi",
            "devin" => "Devin",
            "opencode" => "OpenCode",
            "claude-desktop" => "Claude Code Desktop",
            "codex-desktop" => "Codex Desktop",
            "grok" => "Grok Build Desktop",
            "gemini" => "Gemini CLI",
            _ => engine,
        };
    }

    /// Wire-safe project id: the directory basename when it already matches
    /// the gateway's id shape, otherwise a stable hash of the full path so a
    /// non-ASCII basename (e.g. the profile dir under a CJK username) cannot
    /// make the backend's scope grants unwritable.
    internal static string ProjectId(string project)
    {
        var name = Path.GetFileName(project.TrimEnd(Path.DirectorySeparatorChar));
        if (!string.IsNullOrEmpty(name) && System.Text.RegularExpressions.Regex.IsMatch(
                name, @"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"))
            return name;
        var hash = System.Security.Cryptography.SHA256.HashData(
            System.Text.Encoding.UTF8.GetBytes(Path.GetFullPath(project)));
        return "project-" + Convert.ToHexStringLower(hash)[..12];
    }

    private static int FreePort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }

    public void Dispose()
    {
        foreach (var (key, child) in children.ToArray())
        {
            children.Remove(key);
            if (!child.Pooled && child.Process is { } owned)
            {
                try { owned.Process.Kill(); } catch (Exception error) when (error is InvalidOperationException or Win32Exception) { }
                owned.Dispose();
            }
        }
        pool?.Dispose();
        probe.Dispose();
        sessionClient.Dispose();
    }
}
