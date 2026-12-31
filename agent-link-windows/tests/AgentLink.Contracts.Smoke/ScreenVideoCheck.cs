using System.Buffers.Binary;
using System.Drawing;
using AgentLink;
using Vortice.MediaFoundation;

internal static class ScreenVideoCheck
{
    private static void Check(bool ok)
    {
        if (!ok) throw new InvalidOperationException("Screen video contract failed.");
    }

    private static long Cursor(byte[] packet)
    {
        Check(packet.AsSpan(0, 8).SequenceEqual("bplist00"u8) && packet[8] is >= 0xa1 and <= 0xac);
        int table = checked((int)BinaryPrimitives.ReadInt64BigEndian(packet.AsSpan(packet.Length - 8)));
        int offset = BinaryPrimitives.ReadInt32BigEndian(packet.AsSpan(table + (6 + 5 * (packet[8] - 0xa1)) * 4));
        return BinaryPrimitives.ReadInt64BigEndian(packet.AsSpan(offset + 1));
    }

    // Explicit interactive smoke only. Never save desktop pixels.
    internal static async Task LiveAsync()
    {
        using var service = new LinkScreenService();
        using var client = new HttpClient { BaseAddress = new Uri(service.TryStart()!) };
        Check((await client.GetAsync("/video/0")).StatusCode == System.Net.HttpStatusCode.Forbidden);
        service.GatewayPid = Environment.ProcessId;
        var status = System.Text.Json.Nodes.JsonNode.Parse(await client.GetStringAsync("/status"))!;
        Check((string?)status["screenVideo"] == "h264-v1");
        Check((await client.GetAsync("/video/-1")).StatusCode == System.Net.HttpStatusCode.BadRequest);
        foreach (var path in new[] { "/video/", "/relay-video/" })
        {
            long cursor = 0;
            for (int i = 0; i < 10; i++)
            {
                var id = Cursor(await client.GetByteArrayAsync(path + cursor));
                Check(i == 0 || id > cursor);
                cursor = id;
            }
        }
        Check((await client.GetByteArrayAsync("/frame"))[0] == 0xff);
        Console.WriteLine("PASS: screen-video-live");
    }

    internal static void Run()
    {
        var parsed = ScreenSample.Parse(1, [0,0,1,103,2,0,0,0,1,104,3,0,0,1,101,4]);
        Check(parsed.Sps.SequenceEqual(new byte[] {103,2}) && parsed.Pps.SequenceEqual(new byte[] {104,3}));
        Check(parsed.Bytes.SequenceEqual(new byte[] {0,0,0,2,101,4}));
        try { ScreenSample.Parse(2, [0,0,1,101]); Check(false); }
        catch (InvalidDataException) { }
        var size = new Size(640, 480);
        bool locked = false;
        int captures = 0;
        Bitmap Capture()
        {
            var frame = new Bitmap(size.Width, size.Height);
            using var g = Graphics.FromImage(frame);
            g.Clear(Color.DarkBlue);
            g.FillRectangle(Brushes.Orange, captures++ * 3 % 500, 20, 80, 90);
            return frame;
        }
        MediaFactory.MFStartup(false).CheckError();
        try
        {
            using var software = ScreenEncoder.Open(size, false, false);
            using var frame = Capture();
            var key = ScreenSample.Parse(1, software.Encode(ScreenEncoder.Nv12(frame)));
            Check(key.Sps.Length > 0);
        }
        finally { MediaFactory.MFShutdown(); }
        foreach (bool relay in new[] { false, true })
        {
            using var video = new ScreenVideo(relay, () => locked, () => size, Capture);
            long cursor = 0;
            for (int i = 0; i < 32; i++)
            {
                var packet = video.Read((ulong)cursor);
                long id = Cursor(packet);
                Check(id > 0 && (i == 0 || id > cursor));
                cursor = id;
            }
            Thread.Sleep(180);
            var batch = video.Read((ulong)cursor);
            Check(batch[8] > 0xa1 && Cursor(batch) > cursor);
            Check(Cursor(video.Read(0)) > 0);
            locked = true;
            int before = captures;
            bool denied = false;
            try { video.Read(0); }
            catch (InvalidOperationException) { denied = true; }
            Check(denied && captures == before);
            locked = false;
            size = new Size(800, 600);
            Check(Cursor(video.Read(0)) > cursor);
            Thread.Sleep(2400);
            int stopped = captures;
            Thread.Sleep(200);
            Check(captures == stopped);
            Check(Cursor(video.Read(0)) > cursor);
        }
        Console.WriteLine("PASS: screen-video");
    }
}
