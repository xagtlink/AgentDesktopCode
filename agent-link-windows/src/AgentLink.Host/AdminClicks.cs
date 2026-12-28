using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace AgentLink;

internal sealed record ScreenClick(double X, double Y, bool Right)
{
    public bool Valid => X is >= 0 and <= 1 && Y is >= 0 and <= 1;
}

// The tray requests a session, never a command line or executable. Only the
// click worker uses runas. Its only input is a bounded point and button.
internal sealed class AdminClicks
{
    private readonly object gate = new();
    private NamedPipeServerStream? channel;
    private bool ready;
    private const string Prefix = "Xagt.ScreenClicks.";

    [DllImport("kernel32.dll")]
    private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint id);
    [DllImport("kernel32.dll")]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint id);

    internal string State
    {
        get { lock (gate) return channel == null ? "off" : ready ? "on" : "pending"; }
    }

    internal void Enable()
    {
        lock (gate)
        {
            if (channel != null) return;
            var name = Prefix + Guid.NewGuid().ToString("N");
            var pipe = new NamedPipeServerStream(name, PipeDirection.InOut, 1,
                PipeTransmissionMode.Byte, PipeOptions.CurrentUserOnly | PipeOptions.Asynchronous);
            channel = pipe;
            _ = Task.Run(() => LaunchAsync(name, pipe));
        }
    }

    internal void Disable()
    {
        lock (gate)
        {
            channel?.Dispose();
            channel = null;
            ready = false;
        }
    }

    private async Task LaunchAsync(string name, NamedPipeServerStream pipe)
    {
        try
        {
            var start = new ProcessStartInfo(Environment.ProcessPath!)
            {
                UseShellExecute = true, Verb = "runas", WorkingDirectory = AppContext.BaseDirectory,
                ArgumentList = { "--screen-click-worker", name, Environment.ProcessId.ToString() }
            };
            using var child = Process.Start(start) ?? throw new IOException();
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(8));
            await pipe.WaitForConnectionAsync(limit.Token);
            if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out uint pid) || pid != child.Id ||
                !await LinkProtocol.ReadAsync<bool>(pipe, limit.Token)) return;
            lock (gate)
            {
                if (channel != pipe) return;
                ready = true;
            }
            await child.WaitForExitAsync();
        }
        catch (Exception error) when (Expected(error)) { }
        finally { lock (gate) if (channel == pipe) Disable(); }
    }

    internal async Task<bool> TryForwardAsync(ScreenClick click)
    {
        NamedPipeServerStream pipe;
        lock (gate)
        {
            if (!ready || channel == null) return false;
            pipe = channel;
        }
        try
        {
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            await LinkProtocol.WriteAsync(pipe, click, limit.Token);
            if (!await LinkProtocol.ReadAsync<bool>(pipe, limit.Token)) throw new LinkScreenService.InputRejected();
            return true;
        }
        catch (Exception error) when (Expected(error))
        {
            lock (gate) if (channel == pipe) Disable();
            // Never replay a click after an uncertain acknowledgement.
            throw new LinkScreenService.InputRejected();
        }
    }

    private static bool Expected(Exception error) => error is IOException or InvalidOperationException
        or Win32Exception or OperationCanceledException or UnauthorizedAccessException
        or InvalidDataException or JsonException or ArgumentException;

    internal static async Task<int> RunAsync(string name, string parent)
    {
        if (!name.StartsWith(Prefix, StringComparison.Ordinal) ||
            !Guid.TryParseExact(name[Prefix.Length..], "N", out _) || !int.TryParse(parent, out var hostPid))
            return 1;
        try
        {
            using var identity = WindowsIdentity.GetCurrent();
            if (!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator)) return 1;
            using var host = Process.GetProcessById(hostPid);
            using var self = Process.GetCurrentProcess();
            if (host.SessionId != self.SessionId ||
                !string.Equals(host.MainModule?.FileName, Environment.ProcessPath, StringComparison.OrdinalIgnoreCase)) return 1;
            using var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut,
                PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly, TokenImpersonationLevel.Identification);
            await pipe.ConnectAsync(5000);
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out uint pid) || pid != hostPid) return 1;
            await LinkProtocol.WriteAsync(pipe, true, default);
            while (pipe.IsConnected && !host.HasExited)
            {
                var click = await LinkProtocol.ReadAsync<ScreenClick>(pipe, default);
                bool sent = false;
                try { LinkScreenService.Click(click); sent = true; }
                catch (LinkScreenService.InputRejected) { }
                await LinkProtocol.WriteAsync(pipe, sent, default);
            }
            return 0;
        }
        catch (Exception error) when (Expected(error)) { return 1; }
    }
}
