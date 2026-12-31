using System.Drawing;
using Vortice.MediaFoundation;

namespace AgentLink;

internal sealed class ScreenVideo(bool relay, Func<bool> locked, Func<Size> display,
    Func<Bitmap> capture) : IDisposable
{
    private readonly object gate = new();
    private readonly List<ScreenSample> frames = [];
    private ScreenEncoder? encoder;
    private Timer? timer;
    private bool disposed, started, software;
    private Size source;
    private long lastRead, nextFrame;
    private long nextId = Random.Shared.NextInt64(1, 1_000_000_000_000);

    private void Reset()
    {
        timer?.Change(Timeout.Infinite, Timeout.Infinite);
        frames.Clear();
        encoder?.Dispose();
        encoder = null;
        if (started) MediaFactory.MFShutdown();
        started = false;
        nextFrame = 0;
    }

    // One-shot scheduling prevents callbacks accumulating behind a slow GPU.
    private void Tick(object? state)
    {
        lock (gate)
        {
            if (!started) return;
            try
            {
                if (Environment.TickCount64 - lastRead >= 2000 || locked() || display() != source)
                    Reset();
                else if (Environment.TickCount64 >= nextFrame)
                    CaptureNext();
            }
            catch (Exception e) when (e is not OutOfMemoryException) { Reset(); }
        }
    }

    private void CaptureNext()
    {
        nextFrame = Environment.TickCount64 + (relay ? 50 : 42);
        using var raw = capture();
        if (raw.Size != source) throw new InvalidOperationException();
        var sample = Encode(raw);
        if (locked() || display() != source) throw new InvalidOperationException();
        frames.Add(sample);
        while (frames.Count > 12 || frames.Sum(f => f.Bytes.Length) > 850_000) frames.RemoveAt(0);
        timer ??= new Timer(Tick);
        timer.Change((int)Math.Max(1, nextFrame - Environment.TickCount64), Timeout.Infinite);
    }

    private ScreenSample Encode(Bitmap raw)
    {
        double scale = Math.Min(1, (relay ? 1152d : 1600d) / Math.Max(raw.Width, raw.Height));
        var size = new Size((int)(raw.Width * scale) & ~1, (int)(raw.Height * scale) & ~1);
        using var frame = new Bitmap(raw, size);
        var pixels = ScreenEncoder.Nv12(frame);
        while (true)
        {
            try
            {
                encoder ??= ScreenEncoder.Open(size, relay, !software);
                var sample = ScreenSample.Parse(nextId, encoder.Encode(pixels));
                if (frames.Count == 0 && sample.Sps.Length == 0) throw new InvalidDataException();
                nextId++;
                return sample;
            }
            catch (Exception e) when (!software && e is not OutOfMemoryException)
            {
                encoder?.Dispose();
                encoder = null;
                frames.Clear();
                software = true;
            }
        }
    }

    // A short history covers the Relay round trip and lets multiple viewers
    // consume the same stream without advancing each other's cursors.
    internal byte[] Read(ulong after)
    {
        if (!Monitor.TryEnter(gate, 500)) throw new TimeoutException();
        try
        {
            if (disposed || locked()) throw new InvalidOperationException();
            var now = Environment.TickCount64;
            var size = display();
            if (size != source || now - lastRead >= 2000) Reset();
            source = size;
            lastRead = now;
            if (frames.Count != 0)
            {
                if (after >= (ulong)(frames[0].Id - 1) && after <= (ulong)frames[^1].Id && after != 0)
                {
                    var pending = frames.Where(f => (ulong)f.Id > after).ToArray();
                    if (pending.Length > 0) return ScreenSample.Pack(pending);
                }
                else
                {
                    // Never replay captures from before a viewer joined.
                    Reset();
                }
            }
            if (!started)
            {
                MediaFactory.MFStartup(false).CheckError();
                started = true;
            }
            var delay = nextFrame - Environment.TickCount64;
            if (delay > 0) Thread.Sleep((int)delay);
            if (locked()) throw new InvalidOperationException();
            CaptureNext();
            return ScreenSample.Pack([frames[^1]]);
        }
        catch
        {
            Reset();
            throw;
        }
        finally
        {
            Monitor.Exit(gate);
        }
    }

    public void Dispose()
    {
        lock (gate)
        {
            disposed = true;
            timer?.Dispose();
            timer = null;
            Reset();
        }
    }
}
