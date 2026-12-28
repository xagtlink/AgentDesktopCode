using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;
using YamlDotNet.RepresentationModel;
using static AgentLink.ClashProfile;

namespace AgentLink;

internal enum ClashKind { Verge, Party, Sparkle }

internal sealed record ClashClient(ClashKind Kind, string DirectoryPath, string? Pipe = null)
{
    internal string Name => Kind switch
    {
        ClashKind.Sparkle => "Sparkle",
        ClashKind.Party => "Clash Party",
        _ => "Clash Verge"
    };
    internal string BackupDirectory => Kind == ClashKind.Verge ? Path.Combine(LinkProtocol.Root, "network")
        : Path.Combine(LinkProtocol.Root, "network", Kind.ToString().ToLowerInvariant());

    // A service, an old profile folder or a TUN interface alone is not an
    // indication that a particular app currently owns the running core.
    internal static ClashClient? Running()
    {
        var running = VpnClient.Running();
        var selected = VpnClient.Unique(running.Keys);
        if (selected?.Kind == VpnKind.Verge) return new(ClashKind.Verge, Root);
        if (selected?.Kind == VpnKind.Sparkle)
            return new(ClashKind.Sparkle, Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "sparkle"), @"Sparkle\mihomo");
        if (selected?.Kind != VpnKind.Party) return null;
        var party = running[VpnKind.Party];
        const string prefix = @"\\.\pipe\";
        var pipes = Directory.GetFiles(prefix, "MihomoParty*")
            .Where(p => p.StartsWith(prefix, StringComparison.Ordinal))
            .Select(p => p[prefix.Length..]).Where(p => PartyPipe(p, party)).Take(2).ToList();
        return pipes.Count == 1 ? new(ClashKind.Party, Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "mihomo-party"), pipes[0]) : null;
    }

    internal static bool PartyPipe(string name, HashSet<int> owners)
    {
        var match = Regex.Match(name, @"\AMihomoParty\\mihomo-(?:admin|user)-[^\\/\x00-\x1f]+-([0-9]+)\z");
        return match.Success && int.TryParse(match.Groups[1].Value, out var pid) && owners.Contains(pid);
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle handle, out uint id);

    internal async ValueTask<Stream> ConnectCoreAsync(CancellationToken token)
    {
        if (Kind == ClashKind.Verge || Pipe == null) throw new InvalidOperationException();
        var pipe = new NamedPipeClientStream(".", Pipe, PipeDirection.InOut, PipeOptions.Asynchronous,
            TokenImpersonationLevel.Identification);
        try
        {
            await pipe.ConnectAsync(1200, token);
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out var id)) throw new IOException();
            using var server = Process.GetProcessById(checked((int)id));
            using var self = Process.GetCurrentProcess();
            if (server.SessionId != self.SessionId ||
                !Regex.IsMatch(server.ProcessName, @"\Amihomo(?:-(?:alpha|smart|meta))?\z", RegexOptions.IgnoreCase))
                throw new IOException();
            return pipe;
        }
        catch { pipe.Dispose(); throw; }
    }

    internal (string Id, string Overlay, string Runtime) Paths()
    {
        string At(string file) => Path.Combine(DirectoryPath, file);
        if (Kind == ClashKind.Verge)
        {
            var (id, file) = Active(Read(At("profiles.yaml")));
            return (id, Path.Combine(At("profiles"), file), At("clash-verge.yaml"));
        }

        var profiles = Map(Read(At("profile.yaml")));
        var current = Scalar(profiles, "current");
        if (current == null || !Regex.IsMatch(current, @"\A[A-Za-z0-9_-]{1,80}\z") ||
            profiles["items"] is not YamlSequenceNode items) throw new InvalidDataException();
        var match = items.Children.Cast<YamlMappingNode>().Select(i => Scalar(i, "id"))
            .Single(id => string.Equals(id, current, StringComparison.OrdinalIgnoreCase));
        if (match != current) throw new InvalidDataException();
        var config = Map(Read(At("config.yaml")));
        var separate = Scalar(config, "diffWorkDir") ?? "false";
        if (!bool.TryParse(separate, out var split)) throw new InvalidDataException();
        var work = At("work");
        var rules = At(Kind == ClashKind.Sparkle ? "override" : "rules");
        foreach (var folder in new[] { DirectoryPath, work, rules })
            if (File.GetAttributes(folder).HasFlag(FileAttributes.ReparsePoint)) throw new IOException();
        return (current, Path.Combine(rules, (Kind == ClashKind.Sparkle ? "xagt-" : "") + current + ".yaml"),
            Path.Combine(split ? Path.Combine(work, current) : work, "config.yaml"));
    }
}
