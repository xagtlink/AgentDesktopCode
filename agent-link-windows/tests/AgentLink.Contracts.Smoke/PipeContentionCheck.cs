using System.IO.Pipes;
using AgentLink;

internal static class PipeContentionCheck
{
    internal static async Task RunAsync()
    {
        Environment.SetEnvironmentVariable("AGENT_LINK_WINDOWS_STATE",
            Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N")));
        using var host = new Mutex(false, LinkProtocol.HostLock);
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        var token = limit.Token;
        static NamedPipeServerStream Listen() => new(LinkProtocol.Pipe, PipeDirection.InOut, 1,
            PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);

        Task<LinkReply> queued;
        await using (var busy = Listen())
        {
            var profile = LinkProtocol.CallAsync(new("memberAccount"), token);
            await busy.WaitForConnectionAsync(token);
            await LinkProtocol.ReadAsync<LinkRequest>(busy, token);
            queued = LinkProtocol.CallAsync(new("status"), token);
            using var cancel = new CancellationTokenSource(150);
            try
            {
                await LinkProtocol.CallAsync(new("status"), cancel.Token);
                throw new InvalidOperationException("Cancelled request completed.");
            }
            catch (OperationCanceledException) when (cancel.IsCancellationRequested) { }
            await Task.Delay(1200, token);
            await LinkProtocol.WriteAsync(busy, new LinkReply(true), token);
            if (!(await profile).Ok) throw new InvalidOperationException("Profile failed.");
        }
        if (queued.IsCompleted) await queued;
        await using var next = Listen();
        await next.WaitForConnectionAsync(token);
        var request = await LinkProtocol.ReadAsync<LinkRequest>(next, token);
        if (request.Operation != "status") throw new InvalidOperationException("Unexpected request.");
        await LinkProtocol.WriteAsync(next, new LinkReply(true), token);
        if (!(await queued).Ok) throw new InvalidOperationException("Queued status failed.");
    }
}
