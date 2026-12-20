using System.Diagnostics;
using System.Runtime.InteropServices;

namespace AgentLink;

public static class WindowsSession
{
    private const int SmShuttingDown = 0x2000;

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    // Query each time: a user can cancel sign-out and supervision must resume.
    public static bool IsEnding => GetSystemMetrics(SmShuttingDown) != 0;

    public static Process? StartChild(ProcessStartInfo start)
    {
        // Windows can create the process but fail DLL initialization (0xc0000142)
        // before Node runs any of our shutdown handlers.
        if (IsEnding) throw new IOException("Windows 会话正在结束。");
        return Process.Start(start);
    }
}
