using System.Diagnostics;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.RegularExpressions;

namespace AgentLink;

// One private starter workspace per Link identity. Preparing a new runtime
// happens off the owner pipe and leaves the previous version usable on failure.
internal sealed class BundledPi(string installRoot)
{
    private readonly string archiveRoot = Path.Combine(installRoot, "components", "sage-pi");
    private readonly string root = Path.Combine(LinkProtocol.Root, "sage-pi");
    private Task? run;
    private CancellationTokenSource? session;
    private DateTimeOffset retryAfter;
    private volatile string? failure;
    internal string Card => Path.Combine(root, "cards", "builtin-sage-pi.json");
    private string Marker => Path.Combine(root, "enabled");
    internal bool Enabled => File.Exists(Marker);
    internal bool Installed => File.Exists(Path.Combine(archiveRoot, "runtime.zip"));
    internal bool Starting => run is { IsCompleted: false } && !File.Exists(Card);
    internal async Task StopAsync(bool disable = false)
    {
        if (disable) File.Delete(Marker);
        session?.Cancel();
        if (run is not null) await run;
        session?.Dispose();
        session = null;
        run = null;
        failure = null;
        retryAfter = default;
    }

    internal int OwnerPort { get; set; }
    internal PiModel Binding()
    {
        var configured = PiModel.Read() ?? PiModel.FromEnvironment();
        return configured.Mode == "member" ? configured with { Endpoint = $"http://127.0.0.1:{OwnerPort}/v1" } : configured;
    }
    internal string Status => !Installed ? "missing" : failure ?? (Starting ? "preparing" : Binding().Error() is not null ? "unconfigured" : Enabled ? "enabled" : "available");

    internal void Enable(CancellationToken lifetime)
    {
        if (!Installed) throw new IOException("LINK_COMPONENT_MISSING");
        if (Binding().Error() is { } error) throw new IOException(error);
        Directory.CreateDirectory(root);
        LinkIdentity.SaveAtomic(Marker, []);
        if (failure is not null) { failure = null; retryAfter = default; }
        Reconcile(lifetime);
    }

    internal void Reconcile(CancellationToken lifetime)
    {
        if (!Enabled || !Installed || lifetime.IsCancellationRequested ||
            run is { IsCompleted: false } || DateTimeOffset.UtcNow < retryAfter) return;
        var model = Binding();
        if (model.Error() is not null) return;
        retryAfter = DateTimeOffset.UtcNow.AddMinutes(1);
        session?.Dispose();
        session = CancellationTokenSource.CreateLinkedTokenSource(lifetime);
        var ct = session.Token;
        run = Task.Run(async () =>
        {
            try { await Serve(model, ct); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidDataException
                or InvalidOperationException or System.ComponentModel.Win32Exception or CryptographicException)
            { failure = "NATIVE_PI_START_FAILED"; }
        });
    }

    private string PrepareRuntime()
    {
        var expected = File.ReadAllText(Path.Combine(archiveRoot, "runtime.sha256")).Trim();
        if (!Regex.IsMatch(expected, @"\A[A-Fa-f0-9]{64}\z")) throw new InvalidDataException("Invalid runtime digest");
        var directory = Path.Combine(root, "runtime", expected);
        if (Directory.Exists(directory)) return directory;
        using var input = File.OpenRead(Path.Combine(archiveRoot, "runtime.zip"));
        if (!Convert.ToHexString(SHA256.HashData(input)).Equals(expected, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Runtime digest mismatch");
        input.Position = 0;
        var temp = directory + "." + Guid.NewGuid().ToString("N");
        try
        {
            ZipFile.ExtractToDirectory(input, temp);
            Directory.Move(temp, directory);
        }
        finally { if (Directory.Exists(temp)) Directory.Delete(temp, recursive: true); }
        return directory;
    }

    private static async Task Execute(ProcessStartInfo info, CancellationToken ct)
    {
        using var child = new OwnedProcess(info, signalStart: false);
        var output = child.Process.StandardOutput.BaseStream.CopyToAsync(Stream.Null, ct);
        var errors = child.Process.StandardError.BaseStream.CopyToAsync(Stream.Null, ct);
        await Task.WhenAll(output, errors, child.Process.WaitForExitAsync(ct));
        if (child.Process.ExitCode != 0) throw new IOException("NATIVE_PI_START_FAILED");
    }

    private async Task Serve(PiModel model, CancellationToken ct)
    {
        var runtime = PrepareRuntime();
        ct.ThrowIfCancellationRequested();
        var gitBin = Path.Combine(runtime, "git", "cmd");
        var project = Path.Combine(root, "workspace");
        Directory.CreateDirectory(project);
        ProcessStartInfo Command(string exe, params string[] args)
        {
            var start = LinkHost.ProcessInfo(exe, project);
            start.Environment["PATH"] = gitBin + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
            foreach (var arg in args) start.ArgumentList.Add(arg);
            return start;
        }
        var git = Path.Combine(gitBin, "git.exe");
        if (!File.Exists(Path.Combine(root, "workspace-initialized")))
        {
            await Execute(Command(git, "init", "--quiet", "--initial-branch=main"), ct);
            var info = Command(git, "rev-parse", "--verify", "HEAD");
            using var head = new OwnedProcess(info, signalStart: false);
            await head.Process.WaitForExitAsync(ct);
            if (head.Process.ExitCode != 0)
                await Execute(Command(git, "-c", "user.name=Sage Pi", "-c", "user.email=sage-pi@localhost",
                    "-c", "commit.gpgSign=false", "commit", "--quiet", "--allow-empty", "-m", "Initialize Sage Pi workspace"), ct);
            LinkIdentity.SaveAtomic(Path.Combine(root, "workspace-initialized"), []);
        }
        var node = Path.Combine(runtime, "node.exe");
        var main = Path.Combine(runtime, "worker", "dist", "host", "main.js");
        var state = Path.Combine(root, "state");
        await Execute(Command(node, main, "init", "--state", state, "--project-id", "pi-workspace", "--project", project), ct);
        Directory.CreateDirectory(Path.GetDirectoryName(Card)!);
        File.Delete(Card);
        var serve = Command(node, Path.Combine(archiveRoot, "parent-life.mjs"), main, "serve", "--state", state);
        serve.Environment["MODEL_BASE_URL"] = model.Endpoint;
        serve.Environment["MODEL_API_KEY"] = model.Key;
        serve.Environment["MODEL_NAME"] = model.Model;
        serve.Environment["MODEL_DEFAULT_MODEL"] = model.Model;
        serve.Environment["SAGE_PI_MODEL_SOURCE"] = model.Mode;
        if (!string.IsNullOrEmpty(model.Session)) serve.Environment["LLM_HEADER_x_opencode_session"] = model.Session;
        serve.Environment["WORKER_LOCAL_TOKEN"] = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        serve.Environment["GATEWAY_CONNECTION_ID"] = "builtin-sage-pi";
        serve.Environment["GATEWAY_WORKER_DROP_DIR"] = Path.GetDirectoryName(Card);
        using var worker = new OwnedProcess(serve);
        var stdout = worker.Process.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
        var stderr = worker.Process.StandardError.BaseStream.CopyToAsync(Stream.Null);
        try { await worker.Process.WaitForExitAsync(ct); }
        finally
        {
            await worker.StopAsync();
            await Task.WhenAll(stdout, stderr);
            File.Delete(Card);
        }
    }
}
