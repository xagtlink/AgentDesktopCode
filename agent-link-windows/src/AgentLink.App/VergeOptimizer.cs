using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using static AgentLink.ConnectionProbe;
using static AgentLink.VergeProfile;

namespace AgentLink;

internal sealed record DirectPlan(Site[] Sites, bool Restore, string Version, bool Active,
    int?[] Before, int?[] Physical)
{
    internal string Preview => string.Join(Environment.NewLine, Sites.Select(Rule));
}

internal enum DirectOutcome { Applied, Restored, Changed, RolledBack, RecoveryRequired }

internal static class VergeOptimizer
{
    private sealed record Backup(string Owner, Site[] Sites, string Original, int?[] Before, int?[] Physical);
    private sealed record Source(string Id, string OverlayPath, string Overlay, string RuntimePath, string Runtime,
        string BackupPath, Backup? Saved)
    {
        public string Version => Convert.ToHexString(SHA256.HashData(Utf8.GetBytes(
            string.Join('\0', Id, OverlayPath, Overlay, Runtime, JsonSerializer.Serialize(Saved)))));
    }

    // A new profile or a manually edited overlay must never be overwritten
    // using the results of a previous test.
    private static Source Load(string directory, string backups)
    {
        var (id, file) = Active(Read(Path.Combine(directory, "profiles.yaml")));
        string path = Path.Combine(directory, "profiles", file);
        var runtime = Path.Combine(directory, "clash-verge.yaml");
        var backup = Path.Combine(backups, file + ".json");
        var original = Read(path);
        var saved = File.Exists(backup) ? JsonSerializer.Deserialize<Backup>(Read(backup))
            ?? throw new InvalidDataException() : null;
        if (saved != null && (saved.Owner != id || saved.Sites is not { Length: 1 or 2 } ||
            saved.Before is not { Length: 2 } || saved.Physical is not { Length: 2 } ||
            (original != saved.Original && Add(saved.Original, "prepend", saved.Sites) != original)))
            throw new InvalidDataException();
        return new(id, path, original, runtime, Read(runtime), backup, saved);
    }

    internal static Site[] Recommend(int?[] before, int?[] physical) => Enum.GetValues<Site>().Where(s =>
        physical[(int)s] is int direct && (before[(int)s] is not int current ||
        (direct < current && !Similar(current, direct)))).ToArray();

    private static DirectPlan Build(Source source, IEnumerable<Result> results)
    {
        var runtime = Values(Map(source.Runtime), "rules");
        if (source.Saved is { } saved)
        {
            var active = runtime.Take(saved.Sites.Length).SequenceEqual(saved.Sites.Select(Rule));
            if (active) RemoveRuntime(source.Runtime, saved.Sites);
            else if (runtime.Any(line => saved.Sites.Any(s => line.Contains(Endpoint(s).Host, StringComparison.OrdinalIgnoreCase))))
                throw new InvalidDataException();
            return new(saved.Sites, true, source.Version, active, saved.Before, saved.Physical);
        }
        int?[] Medians(Route path) => Enum.GetValues<Site>().Select(s =>
            results.FirstOrDefault(r => r.Path == path && r.Site == s)?.Median).ToArray();
        var before = Medians(Route.Default);
        var physical = Medians(Route.Physical);
        var sites = Recommend(before, physical);
        if (sites.Length > 0)
        {
            Add(source.Overlay, "prepend", sites);
            Add(source.Runtime, "rules", sites);
        }
        return new(sites, false, source.Version, false, before, physical);
    }

    private static string Backups => Path.Combine(LinkProtocol.Root, "network");

    internal static async Task<DirectPlan?> PreviewAsync(IEnumerable<Result> results, CancellationToken token)
    {
        try
        {
            var source = Load(Root, Backups);
            using var controller = new VergeController(Root);
            await controller.CheckAsync(source.Runtime, token);
            return Build(source, results);
        }
        catch (Exception) when (!token.IsCancellationRequested) { return null; }
    }

    internal static async Task<DirectOutcome> ChangeAsync(DirectPlan plan)
    {
        using var controller = new VergeController(Root);
        return await ChangeAsync(Root, Backups, plan, controller.CheckAsync, controller.ReloadAsync,
            async token =>
            {
                var api = ReadyAsync(token);
                var checks = await Task.WhenAll(plan.Sites.Select(s => MeasureAsync(s, Route.Default, token)));
                return await api && checks.All(r => r.Median is int ms && (plan.Before[(int)r.Site] is not int before
                    || ms < before || Similar(ms, before)));
            });
    }

    internal static DirectPlan Inspect(string directory, string backups, IEnumerable<Result> results) =>
        Build(Load(directory, backups), results);

    internal static async Task<DirectOutcome> ChangeAsync(string directory, string backups, DirectPlan plan,
        Func<string, CancellationToken, Task> check, Func<string, CancellationToken, Task> reload,
        Func<CancellationToken, Task<bool>> verify)
    {
        Directory.CreateDirectory(backups);
        using var transaction = new FileStream(Path.Combine(backups, "verge.lock"), FileMode.OpenOrCreate,
            FileAccess.Write, FileShare.None);
        var source = Load(directory, backups);
        if (plan.Version != source.Version || plan.Restore != (source.Saved != null) || plan.Sites.Length == 0 ||
            !plan.Sites.SequenceEqual(source.Saved?.Sites ?? Recommend(plan.Before, plan.Physical)))
            return DirectOutcome.Changed;

        var overlay = source.Saved?.Original ?? Add(source.Overlay, "prepend", plan.Sites);
        var runtime = plan.Restore ? (plan.Active ? RemoveRuntime(source.Runtime, plan.Sites) : source.Runtime)
            : Add(source.Runtime, "rules", plan.Sites);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        await check(source.Runtime, deadline.Token);
        if (Load(directory, backups).Version != plan.Version) return DirectOutcome.Changed;
        if (!plan.Restore)
        {
            // Store only the original rules extension, never the generated
            // configuration, proxy list, controller secret or subscription.
            var snapshot = new Backup(source.Id, plan.Sites, source.Overlay, plan.Before, plan.Physical);
            using var output = new FileStream(source.BackupPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            JsonSerializer.Serialize(output, snapshot);
            output.Flush(true);
        }
        bool wroteOverlay = false, wroteRuntime = false;
        try
        {
            Replace(source.OverlayPath, source.Overlay, overlay);
            wroteOverlay = true;
            if (runtime != source.Runtime)
            {
                Replace(source.RuntimePath, source.Runtime, runtime);
                wroteRuntime = true;
                await reload(runtime, deadline.Token);
            }
            if (!plan.Restore && !await verify(deadline.Token)) throw new IOException();
            if (Active(Read(Path.Combine(directory, "profiles.yaml"))).Id != source.Id ||
                Read(source.OverlayPath) != overlay || Read(source.RuntimePath) != runtime) throw new IOException();
            if (plan.Restore) File.Delete(source.BackupPath);
            return plan.Restore ? DirectOutcome.Restored : DirectOutcome.Applied;
        }
        catch
        {
            try
            {
                if (wroteOverlay) Replace(source.OverlayPath, overlay, source.Overlay);
                if (wroteRuntime)
                {
                    Replace(source.RuntimePath, runtime, source.Runtime);
                    using var rollback = new CancellationTokenSource(TimeSpan.FromSeconds(12));
                    await reload(source.Runtime, rollback.Token);
                }
                if (!plan.Restore) File.Delete(source.BackupPath);
                return DirectOutcome.RolledBack;
            }
            catch { return DirectOutcome.RecoveryRequired; }
        }
    }
}
