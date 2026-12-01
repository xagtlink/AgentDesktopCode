using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;

namespace AgentLink;

internal static partial class Program
{
    private static bool sending;
    // A lost receipt can be retried with the same Host idempotency key.
    private static readonly Dictionary<string, (string Text, string Key)> receipts = new();

    [DllImport("kernel32.dll")] private static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32.dll")] private static extern bool GetConsoleMode(IntPtr handle, out uint mode);
    [DllImport("kernel32.dll")] private static extern bool SetConsoleMode(IntPtr handle, uint mode);

    private static void InputLoop()
    {
        var view = studio!;
        var output = GetStdHandle(-11);
        var hasMode = GetConsoleMode(output, out var mode);
        if (hasMode) SetConsoleMode(output, mode | 4);
        view.Enter();
        try
        {
            while (!quit)
            {
                while (Renders.TryDequeue(out var render)) render();
                view.Draw(Messages, tail, version, EngineLabel(), managedAgent?.Project ?? agentLabel,
                    sessionTitle.Length > 0 ? sessionTitle : "会话 " + sessionId, sessionId, model, live, earlierCursor != null);
                if (!Console.KeyAvailable) { Thread.Sleep(25); continue; }
                for (var n = 0; n < 256 && Console.KeyAvailable && !quit; n++)
                    HandleKey(view, Console.ReadKey(true));
            }
        }
        finally
        {
            quit = true;
            view.Dispose();
            if (hasMode) SetConsoleMode(output, mode);
        }
    }

    private static void HandleKey(StudioScreen view, ConsoleKeyInfo key)
    {
        var ctrl = key.Modifiers.HasFlag(ConsoleModifiers.Control);
        if (ctrl && key.Key == ConsoleKey.Q) { quit = true; return; }
        if (ctrl && key.Key == ConsoleKey.S) { Submit(view); return; }
        if (ctrl && key.Key == ConsoleKey.End) { view.Latest(); return; }
        switch (key.Key)
        {
            case ConsoleKey.F8: Submit(view); break;
            case ConsoleKey.F9: quit = true; break;
            case ConsoleKey.F1: view.ToggleHelp(); break;
            case ConsoleKey.F2: view.ToggleDetails(); break;
            case ConsoleKey.F3: LoadEarlierAsync().GetAwaiter().GetResult(); break;
            case ConsoleKey.UpArrow when ctrl || view.Draft.Length == 0: view.Scroll(-1, false); break;
            case ConsoleKey.DownArrow when ctrl || view.Draft.Length == 0: view.Scroll(1, false); break;
            case ConsoleKey.PageUp: view.Scroll(-1); break;
            case ConsoleKey.PageDown: view.Scroll(1); break;
            case ConsoleKey.F4:
            case ConsoleKey.F5:
            case ConsoleKey.F6:
                if (sending) return;
                view.Dispose();
                try
                {
                    if (key.Key == ConsoleKey.F4) SwitchSession();
                    if (key.Key == ConsoleKey.F5) NewSession();
                    if (key.Key == ConsoleKey.F6) quit = OpenNativeAsync().GetAwaiter().GetResult();
                }
                finally { view.Enter(); }
                break;
            default:
                if (!ctrl || key.Modifiers.HasFlag(ConsoleModifiers.Alt)) view.Edit(key);
                break;
        }
    }

    private static void Submit(StudioScreen view)
    {
        var body = view.Draft;
        if (sending || string.IsNullOrWhiteSpace(body)) return;
        if (Encoding.UTF8.GetByteCount(body) > 16384)
        {
            view.Notice = "消息超过 16 KiB，请缩短后发送。"; view.Dirty = true; return;
        }
        var id = sessionId;
        if (!receipts.TryGetValue(id, out var last) || last.Text != body)
            receipts[id] = last = (body, "tui-" + Guid.NewGuid().ToString("N"));
        sending = true; view.Notice = "正在发送…"; view.Dirty = true;
        _ = SendAsync();
        async Task SendAsync()
        {
            var delivered = false;
            string note;
            try
            {
                var reply = await CallAsync(new("agentSessionSend", agentKey, new JsonObject
                {
                    ["sessionId"] = id,
                    ["text"] = body,
                    ["requestKey"] = last.Key
                }));
                delivered = reply.Ok;
                note = delivered ? "已送达" : "发送失败 · " + Clean(reply.Error);
            }
            catch (Exception e) when (e is IOException or TimeoutException or OperationCanceledException)
            { note = "回执未确认 · 可按 F8 重试"; }
            Renders.Enqueue(() =>
            {
                sending = false;
                if (delivered)
                {
                    receipts.Remove(id);
                    if (view.Draft == body) view.ClearDraft();
                }
                view.Notice = note; view.Dirty = true;
            });
        }
    }
}
