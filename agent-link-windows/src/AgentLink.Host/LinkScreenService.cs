using System.Drawing;
using System.Drawing.Imaging;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

/// Loopback screen mirror service — the device gateway proxies the phone's
/// /personal/v1/screen/* here (DEVICE_GATEWAY_SCREEN_URL). Same contract as
/// the Mac LinkScreenService: JPEG frames capped at 1600px wide, normalized
/// click/rightClick, pixel scroll, clipboard text and named keys, a bounded
/// display-awake lease, and honest 428/500 reason codes. Windows grants no
/// TCC-style permission, so capture/input always report GRANTED — a locked
/// or secure desktop surfaces as `locked` and as capture/input failure.
/// Bound to loopback only.
internal sealed class LinkScreenService : IDisposable
{
    private readonly ScreenVideo video = new(false, DesktopLocked, PrimarySize, CaptureBitmap);
    private readonly ScreenVideo relayVideo = new(true, DesktopLocked, PrimarySize, CaptureBitmap);
    private static readonly bool HasEncoder = File.Exists(Path.Combine(Environment.SystemDirectory, "mfh264enc.dll"));
    internal readonly AdminClicks Admin = new();
    internal volatile int GatewayPid;
    private readonly SemaphoreSlim inputGate = new(1, 1);
    private const int MaxFrameWidth = 1600;
    private const long JpegQuality = 62L;
    private const int MaxBody = 1 * 1024 * 1024;
    private const int MaxText = 10_000;

    private TcpListener? listener;
    private CancellationTokenSource? stop;
    private Task? accept;
    internal readonly LinkAwakeLease Awake;

    internal LinkScreenService(string? awakePath = null)
    {
        Awake = new LinkAwakeLease(awakePath, DesktopLocked);
    }
    /// Wheel accumulators: the phone streams small pixel deltas but Windows
    /// only accepts detents of 120 — carry the remainder between requests.
    private double pendingWheelV, pendingWheelH;
    private readonly object wheelLock = new();
    /// Phone pixel deltas → wheel detents. ~60 px of finger travel maps to
    /// one notch, close to the browser feel of the Mac pixel-scroll lane.
    private const double DetentsPerPixel = 2.0;

    /// Starts the loopback listener once; resolves to the http origin the
    /// gateway should proxy to, or null when binding fails.
    internal string? TryStart()
    {
        if (listener is not null) return Url;
        try
        {
            var l = new TcpListener(IPAddress.Loopback, 0);
            l.Start();
            listener = l;
            stop = new CancellationTokenSource();
            accept = AcceptLoop(l, stop.Token);
            return Url;
        }
        catch (SocketException) { return null; }
    }

    private string? Url => listener is null ? null
        : $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";

    private async Task AcceptLoop(TcpListener l, CancellationToken cancellation)
    {
        while (!cancellation.IsCancellationRequested)
        {
            TcpClient client;
            try { client = await l.AcceptTcpClientAsync(cancellation); }
            catch (OperationCanceledException) when (cancellation.IsCancellationRequested) { return; }
            catch (Exception error) when (cancellation.IsCancellationRequested
                && error is SocketException or ObjectDisposedException) { return; }
            _ = Task.Run(() => Serve(client), CancellationToken.None);
        }
    }

    private sealed record Request(string Method, string Path, byte[] Body);

    private async Task Serve(TcpClient client)
    {
        using (client)
        {
            try
            {
                var request = await ReadRequest(client.GetStream());
                if (request is not null) await Respond(client.GetStream(), request, client.Client);
            }
            catch (Exception error) when (error is IOException or SocketException
                or JsonException or InvalidOperationException
                or System.ComponentModel.Win32Exception) { client.Close(); }
        }
    }

    /// Drains until a full request arrives (headers + declared body), then
    /// hands off — one request per connection, Connection: close replies.
    private static async Task<Request?> ReadRequest(NetworkStream stream)
    {
        var buffer = new MemoryStream();
        var chunk = new byte[8192];
        var headEnd = -1;
        while (headEnd < 0 && buffer.Length <= MaxBody)
        {
            var read = await stream.ReadAsync(chunk);
            if (read == 0) return null;
            buffer.Write(chunk, 0, read);
            headEnd = IndexOf(buffer.GetBuffer(), (int)buffer.Length, "\r\n\r\n"u8);
        }
        if (headEnd < 0) return null;
        var head = Encoding.UTF8.GetString(buffer.GetBuffer(), 0, headEnd);
        var lines = head.Split("\r\n");
        var parts = lines[0].Split(' ');
        if (parts.Length < 2) return null;
        var length = 0;
        foreach (var line in lines.Skip(1))
        {
            var kv = line.Split(':', 2);
            if (kv.Length == 2 && kv[0].Trim().Equals("content-length", StringComparison.OrdinalIgnoreCase))
                length = int.TryParse(kv[1].Trim(), out var declared) ? declared : 0;
        }
        if (length < 0 || length > MaxBody) return null;
        var bodyStart = headEnd + 4;
        while (buffer.Length - bodyStart < length)
        {
            var read = await stream.ReadAsync(chunk);
            if (read == 0) return null;
            buffer.Write(chunk, 0, read);
        }
        return new(parts[0].ToUpperInvariant(), parts[1],
            buffer.GetBuffer()[bodyStart..(bodyStart + length)]);
    }

    private static int IndexOf(byte[] data, int count, ReadOnlySpan<byte> needle)
    {
        for (var i = 0; i + needle.Length <= count; i++)
            if (data[i..].AsSpan()[..needle.Length].SequenceEqual(needle)) return i;
        return -1;
    }

    private static async Task Write(NetworkStream stream, int status, byte[] body, string type)
    {
        var phrase = status switch
        {
            200 => "OK", 400 => "Bad Request", 403 => "Forbidden", 404 => "Not Found",
            428 => "Precondition Required", 500 => "Internal Server Error",
            _ => "Service Unavailable",
        };
        var head = $"HTTP/1.1 {status} {phrase}\r\nContent-Type: {type}\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n";
        await stream.WriteAsync(Encoding.UTF8.GetBytes(head));
        await stream.WriteAsync(body);
    }

    private static byte[] Json(JsonObject doc) => doc.ToJsonString() is { } text
        ? Encoding.UTF8.GetBytes(text) : [];

    private async Task Json(NetworkStream stream, int status, JsonObject doc) =>
        await Write(stream, status, Json(doc), "application/json; charset=utf-8");

    private static JsonObject Error(string code)
    {
        var doc = new JsonObject();
        doc["code"] = code;
        return doc;
    }

    private async Task Respond(NetworkStream stream, Request request, Socket socket)
    {
        switch (request.Method, request.Path)
        {
            case ("GET", "/status"):
            {
                var size = PrimarySize();
                var doc = new JsonObject
                {
                    ["screenCapture"] = "GRANTED",
                    ["accessibility"] = "GRANTED",
                    ["locked"] = DesktopLocked(),
                    ["display"] = new JsonObject
                    {
                        ["width"] = size.Width,
                        ["height"] = size.Height,
                    },
                };
                if (HasEncoder) doc["screenVideo"] = "h264-v1";
                if (Awake.State.Until is { } deadline) doc["awakeUntil"] = ToEpoch(deadline);
                await Json(stream, 200, doc);
                return;
            }
            case ("GET", "/awake"):
            {
                var end = Awake.State.Until;
                var doc = new JsonObject { ["active"] = end is not null };
                if (end is { } deadline) doc["awakeUntil"] = ToEpoch(deadline);
                await Json(stream, 200, doc);
                return;
            }
            case ("POST", "/awake"):
            {
                int minutes;
                try
                {
                    if (JsonNode.Parse(request.Body) is not JsonObject body
                        || body["minutes"]?.GetValue<int>() is not { } parsed) throw new InvalidDataException();
                    minutes = parsed;
                }
                catch (Exception error) when (error is JsonException or InvalidDataException
                    or InvalidOperationException or FormatException)
                {
                    await Json(stream, 400, Error("INVALID_REQUEST"));
                    return;
                }
                if (minutes is < 1 or > 720)
                {
                    await Json(stream, 400, Error("INVALID_REQUEST"));
                    return;
                }
                var deadline = Awake.Set(minutes).Until;
                var doc = new JsonObject { ["active"] = deadline is not null };
                if (deadline is { } until) doc["awakeUntil"] = ToEpoch(until);
                await Json(stream, 200, doc);
                return;
            }
            case ("GET", var path) when path.StartsWith("/video/", StringComparison.Ordinal)
                || path.StartsWith("/relay-video/", StringComparison.Ordinal):
            {
                var relay = path.StartsWith("/relay-video/", StringComparison.Ordinal);
                if (!ulong.TryParse(path.AsSpan(relay ? 13 : 7), System.Globalization.NumberStyles.None,
                    System.Globalization.CultureInfo.InvariantCulture, out var after))
                {
                    await Json(stream, 400, Error("INVALID_REQUEST"));
                    return;
                }
                if (!GatewayPeer.Matches(socket, GatewayPid))
                {
                    await Json(stream, 403, Error("DEVICE_SCOPE_DENIED"));
                    return;
                }
                byte[] packet;
                try
                {
                    if (!HasEncoder) throw new NotSupportedException();
                    packet = (relay ? relayVideo : video).Read(after);
                }
                catch (Exception error) when (error is not OutOfMemoryException)
                {
                    await Json(stream, 503, Error("SCREEN_VIDEO_UNAVAILABLE"));
                    return;
                }
                await Write(stream, 200, packet, "application/octet-stream");
                return;
            }
            case ("GET", "/frame"):
            {
                try
                {
                    await Write(stream, 200, CaptureFrame(), "image/jpeg");
                }
                catch (Exception error) when (error is InvalidOperationException
                    or System.ComponentModel.Win32Exception or ExternalException)
                {
                    await Json(stream, 500, Error("SCREEN_CAPTURE_FAILED"));
                }
                return;
            }
            case ("POST", "/input"):
            {
                if (!GatewayPeer.Matches(socket, GatewayPid))
                {
                    await Json(stream, 403, Error("DEVICE_SCOPE_DENIED"));
                    return;
                }
                try
                {
                    if (!await inputGate.WaitAsync(0)) throw new InputRejected();
                    try
                    {
                        if (DesktopLocked()) throw new InputRejected();
                        await Inject(request.Body);
                    }
                    finally { inputGate.Release(); }
                }
                catch (InputRejected)
                {
                    await Json(stream, 428, Error("SCREEN_INPUT_UNCONFIRMED"));
                    return;
                }
                catch (Exception error) when (error is InvalidDataException or JsonException
                    or InvalidOperationException or FormatException)
                {
                    await Json(stream, 400, Error("INVALID_REQUEST"));
                    return;
                }
                var doc = new JsonObject { ["applied"] = true };
                await Json(stream, 200, doc);
                return;
            }
            default:
                await Json(stream, 404, Error("NOT_FOUND"));
                return;
        }
    }

    private static double ToEpoch(DateTimeOffset instant) => instant.ToUnixTimeMilliseconds() / 1000.0;

    /// Locked or secure desktop: opening the input desktop fails under the
    /// lock screen, Ctrl-Alt-Del and UAC consent surfaces.
    internal static bool DesktopLocked()
    {
        var desktop = OpenInputDesktop(0, false, 0x0100);
        if (desktop == IntPtr.Zero) return true;
        CloseDesktop(desktop);
        return false;
    }

    // -- capture --------------------------------------------------------------

    // The background host can be DPI-unaware even when the WPF tray is aware.
    // Match BitBlt and cursor coordinates without changing other threads. Never
    // cross an await with a thread-local DPI override.
    internal readonly ref struct PhysicalDisplay
    {
        private readonly nint previous;

        public PhysicalDisplay()
        {
            previous = SetThreadDpiAwarenessContext(-4); // PER_MONITOR_AWARE_V2
            if (previous == 0) throw new System.ComponentModel.Win32Exception();
        }

        internal Size Size => new(GetSystemMetrics(SmCxScreen), GetSystemMetrics(SmCyScreen));
        public void Dispose() => SetThreadDpiAwarenessContext(previous);
    }

    private static Size PrimarySize()
    {
        using var display = new PhysicalDisplay();
        return display.Size;
    }

    internal static Bitmap ScaleFrame(Bitmap raw)
    {
        if (raw.Width <= MaxFrameWidth) return (Bitmap)raw.Clone();
        var height = Math.Max(1, (int)Math.Round((double)raw.Height * MaxFrameWidth / raw.Width));
        return new Bitmap(raw, MaxFrameWidth, height);
    }

    /// Single JPEG of the primary display, capped at 1600px wide, cursor
    /// composited. BitBlt CAPTUREBLT keeps layered windows in the frame —
    /// the same surface ScreenCaptureKit returns on the Mac build.
    private static Bitmap CaptureBitmap()
    {
        using var display = new PhysicalDisplay();
        var size = display.Size;
        int width = size.Width, height = size.Height;
        var screenDc = GetDC(IntPtr.Zero);
        if (screenDc == IntPtr.Zero) throw new InvalidOperationException("no display DC");
        var memoryDc = CreateCompatibleDC(screenDc);
        var bitmap = CreateCompatibleBitmap(screenDc, width, height);
        var previous = SelectObject(memoryDc, bitmap);
        var copied = BitBlt(memoryDc, 0, 0, width, height, screenDc, 0, 0, SrcCopy | CaptureBlt);
        SelectObject(memoryDc, previous);
        DeleteDC(memoryDc);
        ReleaseDC(IntPtr.Zero, screenDc);
        Bitmap raw;
        try
        {
            if (!copied) throw new InvalidOperationException("Screen capture failed");
            raw = Image.FromHbitmap(bitmap);
        }
        finally { DeleteObject(bitmap); }
        var cursor = new CURSORINFO { cbSize = Marshal.SizeOf<CURSORINFO>() };
        if (GetCursorInfo(ref cursor) && cursor.flags == CursorShowing)
        {
            using var g = Graphics.FromImage(raw);
            g.DrawIcon(Icon.FromHandle(cursor.hCursor), cursor.ptScreenPos.x, cursor.ptScreenPos.y);
        }
        return raw;
    }

    private static byte[] CaptureFrame()
    {
        using var raw = CaptureBitmap();
        using var frame = ScaleFrame(raw);
        using var jpeg = new MemoryStream();
        using var quality = new EncoderParameters(1);
        quality.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, JpegQuality);
        frame.Save(jpeg, JpegCodec, quality);
        return jpeg.ToArray();
    }

    private static readonly ImageCodecInfo JpegCodec = ImageCodecInfo
        .GetImageEncoders().First(codec => codec.FormatID == ImageFormat.Jpeg.Guid);

    // -- input injection --------------------------------------------------------

    /// kind click|rightClick: {x,y} normalized 0…1 over the primary display.
    /// kind scroll: {dx,dy} in pixels, accumulated into wheel detents.
    /// kind text: {text} via the clipboard + Ctrl-V so CJK and emoji land
    /// intact. kind key: named single keys — same surface as the Mac service.
    private async Task Inject(byte[] body)
    {
        if (JsonNode.Parse(body) is not JsonObject doc
            || doc["kind"]?.GetValue<string>() is not { } kind) throw new InvalidDataException();
        switch (kind)
        {
            case "click" or "rightClick":
            {
                if (doc["x"]?.GetValue<double>() is not { } x || doc["y"]?.GetValue<double>() is not { } y
                    || x is < 0 or > 1 || y is < 0 or > 1) throw new InvalidDataException();
                var click = new ScreenClick(x, y, kind == "rightClick");
                if (!await Admin.TryForwardAsync(click)) Click(click);
                return;
            }
            case "scroll":
            {
                if (doc["dx"]?.GetValue<double>() is not { } dx
                    || doc["dy"]?.GetValue<double>() is not { } dy) throw new InvalidDataException();
                int vertical, horizontal;
                lock (wheelLock)
                {
                    pendingWheelV += dy * DetentsPerPixel;
                    pendingWheelH += dx * DetentsPerPixel;
                    vertical = (int)pendingWheelV;
                    horizontal = (int)pendingWheelH;
                    pendingWheelV -= vertical;
                    pendingWheelH -= horizontal;
                }
                if (vertical != 0) SendMouse(0, 0, MouseWheel, vertical);
                if (horizontal != 0) SendMouse(0, 0, MouseHWheel, horizontal);
                return;
            }
            case "text":
            {
                if (doc["text"]?.GetValue<string>() is not { Length: > 0 and <= MaxText } text)
                    throw new InvalidDataException();
                PasteText(text);
                return;
            }
            case "key":
            {
                if (doc["key"]?.GetValue<string>() is not { } name
                    || !KeyCodes.TryGetValue(name, out var vk)) throw new InvalidDataException();
                PostKey(vk);
                return;
            }
            default: throw new InvalidDataException();
        }
    }

    private static readonly Dictionary<string, ushort> KeyCodes = new()
    {
        ["return"] = VkReturn, ["tab"] = VkTab, ["space"] = VkSpace,
        ["delete"] = VkBack, ["escape"] = VkEscape,
        ["left"] = VkLeft, ["right"] = VkRight, ["down"] = VkDown, ["up"] = VkUp,
    };

    private static void PostKey(ushort vk, bool control = false)
    {
        var down = control
            ? new[] { KeyInput(VkControl, 0), KeyInput(vk, 0) }
            : new[] { KeyInput(vk, 0) };
        var up = control
            ? new[] { KeyInput(vk, KeyUp), KeyInput(VkControl, KeyUp) }
            : new[] { KeyInput(vk, KeyUp) };
        SendChecked([.. down, .. up], up);
    }

    /// Paste-typing: keystroke injection cannot produce CJK or symbols on the
    /// host's IME, so text travels via the clipboard + Ctrl-V.
    private static void PasteText(string text)
    {
        SetClipboardText(text);
        Thread.Sleep(30);
        PostKey((ushort)'V', control: true);
    }

    private static void SetClipboardText(string text)
    {
        for (var attempt = 0; attempt < 20; attempt++)
        {
            if (OpenClipboard(IntPtr.Zero)) break;
            Thread.Sleep(10);
            if (attempt == 19) throw new InvalidDataException();
        }
        try
        {
            if (!EmptyClipboard()) throw new InputRejected();
            var bytes = (text.Length + 1) * 2;
            var handle = GlobalAlloc(GmemMoveable, (nuint)bytes);
            if (handle == IntPtr.Zero) throw new InputRejected();
            var target = GlobalLock(handle);
            if (target == IntPtr.Zero) { GlobalFree(handle); throw new InputRejected(); }
            Marshal.Copy(text.ToCharArray(), 0, target, text.Length);
            Marshal.WriteInt16(target + text.Length * 2, 0);
            GlobalUnlock(handle);
            if (SetClipboardData(CfUnicodeText, handle) == IntPtr.Zero)
            {
                GlobalFree(handle);
                throw new InputRejected();
            }
        }
        finally { CloseClipboard(); }
    }

    private static INPUT KeyInput(ushort vk, uint flags) => new()
    {
        type = InputKeyboard,
        u = new INPUTUNION { ki = new KEYBDINPUT { wVk = vk, dwFlags = flags } },
    };

    internal sealed class InputRejected : Exception { }

    internal static void Click(ScreenClick click)
    {
        if (!click.Valid || DesktopLocked()) throw new InputRejected();
        // Absolute input already spans the full primary display. Do not apply DPI twice.
        int x = (int)(click.X * 65535), y = (int)(click.Y * 65535);
        var up = Mouse(0, 0, click.Right ? MouseRightUp : MouseLeftUp);
        // One batch keeps other input from interleaving between move, down and up.
        SendChecked([Mouse(x, y, MouseAbsolute | MouseMove),
            Mouse(0, 0, click.Right ? MouseRightDown : MouseLeftDown), up], [up]);
    }

    private static void SendChecked(INPUT[] events, INPUT[] release)
    {
        var count = SendInput((uint)events.Length, events, Marshal.SizeOf<INPUT>());
        CheckResult(count, events.Length, () => SendInput((uint)release.Length, release, Marshal.SizeOf<INPUT>()));
    }

    internal static void CheckResult(uint count, int expected, Action release)
    {
        if (count == expected) return;
        // Three-event clicks start with a move. Only release after a button/key went down.
        if (count > (expected == 3 ? 1 : 0)) release();
        throw new InputRejected();
    }

    private static void SendMouse(int x, int y, uint flags, int data = 0) =>
        SendChecked([Mouse(x, y, flags, data)], []);

    private static INPUT Mouse(int x, int y, uint flags, int data = 0) =>
        new INPUT
        {
            type = InputMouse,
            u = new INPUTUNION
            {
                mi = new MOUSEINPUT { dx = x, dy = y, dwFlags = flags, mouseData = data },
            },
        };


    /// Idle-reset nudge used by the awake lease — a zero-delta move at the
    /// cursor's spot resets the lock countdown without touching the pointer.
    internal static void NudgeIdle()
    {
        try { SendMouse(0, 0, MouseMove); } catch (InputRejected) { }
    }

    // -- P/Invoke ----------------------------------------------------------------

    private const int SmCxScreen = 0, SmCyScreen = 1;
    private const int CursorShowing = 0x00000001;
    private const uint InputMouse = 0, InputKeyboard = 1;
    private const uint MouseMove = 0x0001, MouseLeftDown = 0x0002, MouseLeftUp = 0x0004,
        MouseRightDown = 0x0008, MouseRightUp = 0x0010, MouseWheel = 0x0800,
        MouseHWheel = 0x01000, MouseAbsolute = 0x8000;
    private const uint KeyUp = 0x0002;
    private const ushort VkBack = 0x08, VkTab = 0x09, VkReturn = 0x0D, VkControl = 0x11,
        VkEscape = 0x1B, VkSpace = 0x20, VkLeft = 0x25, VkUp = 0x26, VkRight = 0x27, VkDown = 0x28;
    private const uint GmemMoveable = 0x0002, CfUnicodeText = 13;
    private const uint SrcCopy = 0x00CC0020, CaptureBlt = 0x40000000;

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int x, y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct CURSORINFO
    {
        public int cbSize;
        public int flags;
        public IntPtr hCursor;
        public POINT ptScreenPos;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx, dy;
        public int mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll", SetLastError = true)] private static extern nint SetThreadDpiAwarenessContext(nint context);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int nIndex);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool GetCursorInfo(ref CURSORINFO pci);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr hDesktop);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool OpenClipboard(IntPtr hWndNewOwner);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool EmptyClipboard();
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool CloseClipboard();
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalAlloc(uint uFlags, nuint dwBytes);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalFree(IntPtr handle);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr hMem);
    [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr hMem);
    [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int cx, int cy);
    [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr hdc, IntPtr h);
    [DllImport("gdi32.dll")] private static extern bool BitBlt(IntPtr hdc, int x, int y, int cx, int cy,
        IntPtr hdcSrc, int x1, int y1, uint rop);
    [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr ho);
    [DllImport("kernel32.dll")] internal static extern uint SetThreadExecutionState(uint esFlags);

    [StructLayout(LayoutKind.Sequential)]
    internal struct LASTINPUTINFO
    {
        public uint cbSize;
        public uint dwTime;
    }

    internal static uint IdleMillis()
    {
        var info = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf<LASTINPUTINFO>() };
        return GetLastInputInfo(ref info) ? (uint)Environment.TickCount - info.dwTime : 0;
    }

    public void Dispose()
    {
        Admin.Disable();
        stop?.Cancel();
        listener?.Stop();
        try { accept?.Wait(TimeSpan.FromSeconds(2)); } catch (AggregateException) { }
        video.Dispose();
        relayVideo.Dispose();
        Awake.Dispose();
        stop?.Dispose();
    }

}
