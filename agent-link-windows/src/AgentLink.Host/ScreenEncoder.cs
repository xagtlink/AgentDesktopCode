using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using Vortice.MediaFoundation;
using static Vortice.MediaFoundation.MediaFactory;
using Keys = Vortice.MediaFoundation.MediaTypeAttributeKeys;

namespace AgentLink;

// One low-delay Media Foundation transform per active transport.
internal sealed class ScreenEncoder : IDisposable
{
    private readonly IMFTransform transform;
    private readonly IMFMediaEventGenerator? events;
    private readonly long duration;
    private long time;
    private int credits;
    private readonly int size;
    private readonly bool providesSamples;
    private static readonly Guid LowLatency = new("9c27891a-ed7a-40e1-88e8-b22727a024ee");

    internal static ScreenEncoder Open(Size frame, bool relay, bool hardware)
    {
        const uint hardwareMft = 4, synchronous = 1, sortAndFilter = 0x40;
        using var candidates = MFTEnumEx(TransformCategoryGuids.VideoEncoder,
            sortAndFilter | (hardware ? hardwareMft : synchronous),
            new RegisterTypeInfo { GuidMajorType = MediaTypeGuids.Video, GuidSubtype = VideoFormatGuids.NV12 },
            new RegisterTypeInfo { GuidMajorType = MediaTypeGuids.Video, GuidSubtype = VideoFormatGuids.H264 });
        foreach (var activation in candidates)
        {
            var codec = activation.ActivateObject<IMFTransform>();
            try { return new(codec, frame, relay, hardware); }
            catch
            {
                codec.Dispose();
                throw;
            }
        }
        throw new NotSupportedException("No suitable H.264 encoder");
    }

    private ScreenEncoder(IMFTransform codec, Size frame, bool relay, bool hardware)
    {
        transform = codec;
        uint fps = relay ? 20u : 24u;
        duration = 10_000_000 / fps;
        using var attributes = codec.Attributes;
        if (hardware) attributes.Set(TransformAttributeKeys.TransformAsyncUnlock, true).CheckError();
        attributes.Set(LowLatency, true).CheckError();
        using var output = Format(VideoFormatGuids.H264, frame, fps);
        output.Set(Keys.AvgBitrate, relay ? 850_000u : 2_500_000u).CheckError();
        output.Set(Keys.Mpeg2Profile, 66u).CheckError(); // Baseline, no B frames
        codec.SetOutputType(0, output, 0);
        using var input = Format(VideoFormatGuids.NV12, frame, fps);
        codec.SetInputType(0, input, 0);
        var info = codec.GetOutputStreamInfo(0);
        providesSamples = (info.Flags & 0x100) != 0;
        size = Math.Clamp(info.Size, 850_000, 8_000_000);
        codec.ProcessMessage(TMessageType.MessageNotifyBeginStreaming, 0);
        codec.ProcessMessage(TMessageType.MessageNotifyStartOfStream, 0);
        if (hardware) events = codec.QueryInterface<IMFMediaEventGenerator>();
    }

    private static IMFMediaType Format(Guid subtype, Size frame, uint fps)
    {
        var type = MFCreateMediaType();
        type.Set(Keys.MajorType, MediaTypeGuids.Video).CheckError();
        type.Set(Keys.Subtype, subtype).CheckError();
        type.Set(Keys.FrameSize, ((ulong)frame.Width << 32) | (uint)frame.Height).CheckError();
        type.Set(Keys.FrameRate, ((ulong)fps << 32) | 1).CheckError();
        type.Set(Keys.InterlaceMode, 2u).CheckError();
        return type;
    }

    private void WaitFor(bool input)
    {
        if (events == null) return;
        var deadline = Environment.TickCount64 + 300;
        while (Environment.TickCount64 < deadline)
        {
            if (input && credits > 0) { credits--; return; }
            try
            {
                using var message = events.GetEvent(1); // MF_EVENT_FLAG_NO_WAIT
                message.Status.CheckError();
                if (message.EventType == MediaEventTypes.TransformNeedInput) credits++;
                if (!input && message.EventType == MediaEventTypes.TransformHaveOutput) return;
            }
            catch (Exception e) when (e.HResult == unchecked((int)0xc00d3e80)) { Thread.Sleep(2); }
        }
        throw new TimeoutException("No low-latency encoder output");
    }

    internal byte[] Encode(byte[] pixels)
    {
        using var sample = MFCreateSample();
        using var buffer = MFCreateMemoryBuffer(pixels.Length);
        buffer.Lock(out var address, out _, out _);
        try { Marshal.Copy(pixels, 0, address, pixels.Length); }
        finally { buffer.Unlock(); }
        buffer.CurrentLength = pixels.Length;
        sample.AddBuffer(buffer);
        sample.SampleTime = time;
        sample.SampleDuration = duration;
        time += duration;
        WaitFor(true);
        transform.ProcessInput(0, sample, 0);
        WaitFor(false);
        using var target = providesSamples ? null : MFCreateSample();
        using var memory = providesSamples ? null : MFCreateMemoryBuffer(size);
        target?.AddBuffer(memory!);
        var output = new OutputDataBuffer { Sample = target! };
        try
        {
            var result = transform.ProcessOutput(0, 1, ref output, out _);
            if (result.Code == unchecked((int)0xc00d6d61))
            {
                using var changed = transform.GetOutputAvailableType(0, 0);
                transform.SetOutputType(0, changed, 0);
                WaitFor(false);
                result = transform.ProcessOutput(0, 1, ref output, out _);
            }
            result.CheckError();
            using var data = output.Sample.ConvertToContiguousBuffer();
            data.Lock(out var ptr, out _, out var count);
            try
            {
                if (count is <= 0 or > 850_000) throw new InvalidDataException();
                var bytes = new byte[count];
                Marshal.Copy(ptr, bytes, 0, count);
                return bytes;
            }
            finally { data.Unlock(); }
        }
        finally
        {
            output.Events?.Dispose();
            if (providesSamples) output.Sample?.Dispose();
        }
    }

    internal static byte[] Nv12(Bitmap frame)
    {
        int w = frame.Width, h = frame.Height;
        var data = frame.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
        var row = new byte[w * 4];
        var result = new byte[w * h * 3 / 2];
        try
        {
            int y = 0, uv = w * h;
            for (int i = 0; i < h; i++)
            {
                Marshal.Copy(data.Scan0 + i * data.Stride, row, 0, row.Length);
                for (int j = 0; j < row.Length; j += 4)
                {
                    int b = row[j], g = row[j + 1], r = row[j + 2];
                    result[y++] = (byte)(16 + ((66 * r + 129 * g + 25 * b + 128) >> 8));
                    if ((i & 1) == 0 && (j & 4) == 0)
                    {
                        result[uv++] = (byte)(128 + ((-38 * r - 74 * g + 112 * b + 128) >> 8));
                        result[uv++] = (byte)(128 + ((112 * r - 94 * g - 18 * b + 128) >> 8));
                    }
                }
            }
            return result;
        }
        finally { frame.UnlockBits(data); }
    }

    public void Dispose()
    {
        events?.Dispose();
        MFShutdownObject(transform);
        transform.Dispose();
    }
}
