using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using static AgentLink.ConnectionProbe;
using static AgentLink.ClashProfile;

namespace AgentLink;

internal sealed record DirectPlan(Site[] Sites, bool Restore, string Version, bool Active,
    int?[] Before, int?[] Physical, ClashClient Client, bool Tun, bool HandlesProxy, Route Path, bool SwitchMode = false)
{
    internal string Preview => string.Join(Environment.NewLine, Sites.Select(Rule));
}

internal enum DirectOutcome { Applied, Restored, Changed, RolledBack, RecoveryRequired }

internal static class ClashOptimizer
{
    private sealed record Backup(string Owner, Site[] Sites, string? Original, int?[] Before, int?[] Physical,
        Route Path = Route.Default, bool Global = false);
    private sealed record Source(ClashClient Client, string Id, string OverlayPath, string? Overlay,
        string RuntimePath, string Runtime, string BackupPath, Backup? Saved, ClashSparkle? Registration)
    {
        public string Version => Convert.ToHexString(SHA256.HashData(Utf8.GetBytes(
            string.Join('\0', Id, OverlayPath, JsonSerializer.Serialize(Overlay), RuntimePath, Runtime, Registration?.Registry, Registration?.Profiles, JsonSerializer.Serialize(Saved)))));
    }

    private static string WithRules(ClashClient client, string? original, Site[] sites)
    {
        if (client.Kind == ClashKind.Sparkle)
        {
            if (original != null) throw new InvalidDataException();
            return Add("+rules: []\n", "+rules", sites);
        }
        var text = original ?? "prepend: []\nappend: []\ndelete: []\n";
        if (!Map(text).Children.ContainsKey("prepend")) text = "prepend: []\n" + text;
        return Add(text, "prepend", sites);
    }

    private static Source Load(ClashClient client, string backups)
    {
        var (id, path, runtime) = client.Paths();
        var backup = Path.Combine(backups, Path.GetFileName(path) + ".json");
        var original = client.Kind != ClashKind.Verge && !File.Exists(path) ? null : Read(path);
        var saved = File.Exists(backup) ? JsonSerializer.Deserialize<Backup>(Read(backup))
            ?? throw new InvalidDataException() : null;
        if (saved != null && (saved.Owner != id || saved.Sites is not { Length: 1 or 2 } ||
            saved.Before is not { Length: 2 } || saved.Physical is not { Length: 2 } ||
            saved.Sites.Any(s => !Enum.IsDefined(s)) || saved.Sites.Distinct().Count() != saved.Sites.Length ||
            (saved.Original == null && client.Kind == ClashKind.Verge) || saved.Path is not (Route.Default or Route.Proxy) ||
            (original != saved.Original && WithRules(client, saved.Original, saved.Sites) != original)))
            throw new InvalidDataException();
        return new(client, id, path, original, runtime, Read(runtime), backup, saved, client.Kind == ClashKind.Sparkle
            ? ClashSparkle.Prepare(client.DirectoryPath, id, saved != null) : null);
    }

    internal static Site[] Recommend(int?[] before, int?[] physical) => Enum.GetValues<Site>().Where(s =>
        physical[(int)s] is int direct && (before[(int)s] is not int current ||
        (direct < current && !Similar(current, direct)))).ToArray();

    private static Site[] Candidates(int?[] before, int?[] physical, bool tun, bool proxy) =>
        tun || proxy ? Recommend(before, physical).Where(s => tun || before[(int)s].HasValue).ToArray() : [];

    // Sparkle allows an explicit trial even when fake-IP prevents a baseline.
    // The live controller still has to attest the new DIRECT connection.
    private static Site[] Eligible(Source source, int?[] before, int?[] physical, bool tun, bool proxy) =>
        source.Registration != null && (tun || proxy)
            ? Enum.GetValues<Site>().Where(site => !Values(Map(source.Runtime), "rules").Any(
                line => line.Contains(Endpoint(site).Host, StringComparison.OrdinalIgnoreCase))).ToArray()
            : Candidates(before, physical, tun, proxy);

    private static DirectPlan Build(Source source, IEnumerable<Result> results, bool tun, bool handlesProxy)
    {
        var runtime = Values(Map(source.Runtime), "rules");
        if (source.Saved is { } saved)
        {
            var active = runtime.Take(saved.Sites.Length).SequenceEqual(saved.Sites.Select(Rule));
            if (active) RemoveRuntime(source.Runtime, saved.Sites);
            else if (runtime.Any(line => saved.Sites.Any(s => line.Contains(Endpoint(s).Host, StringComparison.OrdinalIgnoreCase))))
                throw new InvalidDataException();
            return new(saved.Sites, true, source.Version, active, saved.Before, saved.Physical,
                source.Client, tun, handlesProxy, saved.Path, saved.Global && Scalar(Map(source.Runtime), "mode") == "rule");
        }
        int?[] Medians(Route path) => Enum.GetValues<Site>().Select(s =>
            results.FirstOrDefault(r => r.Path == path && r.Site == s)?.Median).ToArray();
        var path = tun ? Route.Default : Route.Proxy;
        var before = Medians(path);
        var physical = Medians(Route.Physical);
        // Refresh alone has no comparison. A path already confirmed DIRECT
        // (including a TUN domain rule) cannot benefit from another rule.
        foreach (var site in Enum.GetValues<Site>())
        {
            var baseline = results.FirstOrDefault(r => r.Site == site && r.Path == path);
            if (baseline == null || baseline.Direct == true)
                physical[(int)site] = null;
        }
        var sites = Eligible(source, before, physical, tun, handlesProxy);
        if (sites.Length > 0)
        {
            WithRules(source.Client, source.Overlay, sites);
            Add(source.Runtime, "rules", sites);
        }
        return new(sites, false, source.Version, false, before, physical, source.Client, tun, handlesProxy, path,
            source.Registration != null && Scalar(Map(source.Runtime), "mode") == "global");
    }

    internal static async Task<DirectPlan?> PreviewAsync(IEnumerable<Result> results, CancellationToken token)
    {
        try
        {
            var client = ClashClient.Running();
            if (client == null) return null;
            var source = Load(client, client.BackupDirectory);
            using var controller = new ClashController(client);
            await controller.CheckAsync(source.Runtime, token);
            return Build(source, results, controller.Tun, controller.HandlesProxy);
        }
        catch (Exception) when (!token.IsCancellationRequested) { return null; }
    }

    internal static async Task<DirectOutcome> ChangeAsync(DirectPlan plan)
    {
        if (ClashClient.Running() != plan.Client) return DirectOutcome.Changed;
        using var controller = new ClashController(plan.Client);
        async Task Check(string runtime, CancellationToken token)
        {
            await controller.CheckAsync(runtime, token);
            if (plan.Tun != controller.Tun || plan.HandlesProxy != controller.HandlesProxy ||
                ClashClient.Running() != plan.Client) throw new InvalidDataException();
        }
        return await ChangeAsync(plan.Client.BackupDirectory, plan, Check, controller.ReloadAsync,
            async token =>
            {
                var api = ReadyAsync(token);
                var checks = await Task.WhenAll(plan.Sites.Select(s => MeasureAsync(s, plan.Path, token)));
                return await api && checks.All(r => r.Direct == true &&
                    (plan.Client.Kind != ClashKind.Sparkle || r.ObservedDirect == true) &&
                    r.Median is int ms && (plan.Client.Kind == ClashKind.Sparkle || plan.Before[(int)r.Site] is not int before
                    || ms < before || Similar(ms, before)));
            });
    }

    internal static DirectPlan Inspect(ClashClient client, string backups, IEnumerable<Result> results,
        bool tun = true, bool handlesProxy = false) => Build(Load(client, backups), results, tun, handlesProxy);

    internal static async Task<DirectOutcome> ChangeAsync(string backups, DirectPlan plan,
        Func<string, CancellationToken, Task> check, Func<string, CancellationToken, Task> reload,
        Func<CancellationToken, Task<bool>> verify)
    {
        Directory.CreateDirectory(backups);
        var lockName = plan.Client.Kind.ToString().ToLowerInvariant() + ".lock";
        using var transaction = new FileStream(Path.Combine(backups, lockName), FileMode.OpenOrCreate,
            FileAccess.Write, FileShare.None);
        var source = Load(plan.Client, backups);
        if (plan.Version != source.Version || plan.Restore != (source.Saved != null) || plan.Sites.Length == 0 ||
            (!plan.Restore && (!plan.Tun && !plan.HandlesProxy || plan.Path != (plan.Tun ? Route.Default : Route.Proxy))) ||
            !plan.Sites.SequenceEqual(source.Saved?.Sites ??
                Eligible(source, plan.Before, plan.Physical, plan.Tun, plan.HandlesProxy).Where(plan.Sites.Contains)))
            return DirectOutcome.Changed;

        var overlay = plan.Restore ? source.Saved!.Original : WithRules(source.Client, source.Overlay, plan.Sites);
        var runtime = plan.Restore ? (plan.Active ? RemoveRuntime(source.Runtime, plan.Sites) : source.Runtime)
            : Add(source.Runtime, "rules", plan.Sites);
        if (plan.SwitchMode)
        {
            if (source.Registration == null) return DirectOutcome.Changed;
            runtime = ClashSparkle.Switch(runtime, plan.Restore);
        }
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        await check(source.Runtime, deadline.Token);
        if (Load(plan.Client, backups).Version != plan.Version) return DirectOutcome.Changed;
        if (!plan.Restore)
        {
            // Store only the original rules extension, never the generated
            // configuration, proxy list, controller secret or subscription.
            var snapshot = new Backup(source.Id, plan.Sites, source.Overlay, plan.Before, plan.Physical, plan.Path, plan.SwitchMode);
            using var output = new FileStream(source.BackupPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            JsonSerializer.Serialize(output, snapshot);
            output.Flush(true);
        }
        bool registered = false, wroteOverlay = false, wroteRuntime = false;
        try
        {
            ReplaceOptional(source.OverlayPath, source.Overlay, overlay);
            wroteOverlay = true;
            if (source.Registration is { } registration)
            {
                registration.Write(plan.Client.DirectoryPath, false);
                registered = true;
            }
            if (runtime != source.Runtime)
            {
                Replace(source.RuntimePath, source.Runtime, runtime);
                wroteRuntime = true;
                await reload(runtime, deadline.Token);
            }
            if (!plan.Restore && !await verify(deadline.Token)) throw new IOException();
            if (source.Registration?.Matches(plan.Client.DirectoryPath) == false ||
                plan.Client.Paths() != (source.Id, source.OverlayPath, source.RuntimePath) ||
                (overlay == null ? File.Exists(source.OverlayPath) : Read(source.OverlayPath) != overlay) ||
                Read(source.RuntimePath) != runtime) throw new IOException();
            if (plan.Restore) File.Delete(source.BackupPath);
            return plan.Restore ? DirectOutcome.Restored : DirectOutcome.Applied;
        }
        catch
        {
            try
            {
                // Restore the running network even if a concurrent edit prevents metadata cleanup.
                if (wroteRuntime)
                {
                    Replace(source.RuntimePath, runtime, source.Runtime);
                    using var rollback = new CancellationTokenSource(TimeSpan.FromSeconds(12));
                    await reload(source.Runtime, rollback.Token);
                }
                if (registered) source.Registration!.Write(plan.Client.DirectoryPath, true);
                if (wroteOverlay) ReplaceOptional(source.OverlayPath, overlay, source.Overlay);
                if (!plan.Restore) File.Delete(source.BackupPath);
                return DirectOutcome.RolledBack;
            }
            catch { return DirectOutcome.RecoveryRequired; }
        }
    }
}
