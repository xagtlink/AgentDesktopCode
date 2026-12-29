using System.Collections.Concurrent;
using System.Text.Json;

namespace AgentLink;

// Windows keeps the execution state on the calling thread. Always acquire
// and release on this worker, including for concurrent phone and tray calls.
internal sealed class LinkAwakeLease : IDisposable
{
    private const uint Continuous = 0x80000000, SystemRequired = 1, DisplayRequired = 2;
    private readonly BlockingCollection<(int Minutes, TaskCompletionSource<AwakeState> Done)> requests = new();
    private readonly Thread worker;
    private readonly string? path;
    private readonly Func<bool> locked;
    private readonly Func<uint, uint> executionState;
    private readonly Action idleCheck;
    private volatile AwakeState state = new();
    internal AwakeState State => state;

    internal LinkAwakeLease(string? path, Func<bool> locked, Func<uint, uint>? power = null, Action? idle = null)
    {
        this.path = path;
        this.locked = locked;
        executionState = power ?? LinkScreenService.SetThreadExecutionState;
        idleCheck = idle ?? (() => { if (LinkScreenService.IdleMillis() >= 25_000) LinkScreenService.NudgeIdle(); });
        worker = new Thread(Run) { IsBackground = true, Name = "Link keep awake" };
        worker.Start();
    }

    internal AwakeState Set(int minutes)
    {
        if (minutes is < 0 or > 1440) throw new ArgumentOutOfRangeException(nameof(minutes));
        var done = new TaskCompletionSource<AwakeState>(TaskCreationOptions.RunContinuationsAsynchronously);
        try { requests.Add((minutes, done)); }
        catch (InvalidOperationException) { return new(); }
        return done.Task.GetAwaiter().GetResult();
    }

    private void Run()
    {
        if (path != null && File.Exists(path))
        {
            try
            {
                var saved = JsonSerializer.Deserialize<AwakeState>(File.ReadAllBytes(path));
                if (saved is { Minutes: >= 1 and <= 1440 } && saved.Until <= DateTimeOffset.UtcNow.AddMinutes(saved.Minutes))
                    Apply(saved);
                else Persist();
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { }
        }
        while (!requests.IsCompleted)
        {
            var delay = state.Until is { } until
                ? (int)Math.Clamp((until - DateTimeOffset.UtcNow).TotalMilliseconds, 1, 5000)
                : Timeout.Infinite;
            if (requests.TryTake(out var request, delay))
            {
                Apply(request.Minutes == 0 ? new(state.Minutes) :
                    new(request.Minutes, DateTimeOffset.UtcNow.AddMinutes(request.Minutes)));
                request.Done.SetResult(state);
            }
            if (state.Until is { } end)
            {
                if (end <= DateTimeOffset.UtcNow || locked()) Apply(new(state.Minutes));
                else idleCheck();
            }
        }
        // A normal Link restart must not extend or discard an active timer.
        if (state.Until != null) executionState(Continuous);
    }

    private void Apply(AwakeState next)
    {
        if (next.Until is { } end && (end <= DateTimeOffset.UtcNow || locked() ||
            state.Until == null && executionState(Continuous | SystemRequired | DisplayRequired) == 0))
            next = new(next.Minutes);
        if (state.Until != null && next.Until == null) executionState(Continuous);
        state = next;
        Persist();
    }

    private void Persist()
    {
        if (path == null) return;
        try { LinkIdentity.SaveAtomic(path, JsonSerializer.SerializeToUtf8Bytes(state)); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    public void Dispose()
    {
        requests.CompleteAdding();
        worker.Join();
    }
}
