using System.Drawing;
using System.Runtime.InteropServices;
using AgentLink;

internal static class ScreenDpiCheck
{
    [DllImport("user32.dll")] private static extern nint SetThreadDpiAwarenessContext(nint context);
    [DllImport("user32.dll")] private static extern nint GetThreadDpiAwarenessContext();
    [DllImport("user32.dll")] private static extern bool AreDpiAwarenessContextsEqual(nint a, nint b);

    internal static void Run()
    {
        // Exercise the same transition even on a 100% monitor, without changing
        // system settings, capturing private screen content or injecting input.
        var original = SetThreadDpiAwarenessContext(-1);
        if (original == 0) throw new InvalidOperationException("Cannot simulate an unaware host");
        try
        {
            using (var display = new LinkScreenService.PhysicalDisplay())
            {
                if (!AreDpiAwarenessContextsEqual(GetThreadDpiAwarenessContext(), -4) ||
                    display.Size.Width <= 0 || display.Size.Height <= 0)
                    throw new InvalidOperationException("Expected physical display coordinates");
            }
            if (!AreDpiAwarenessContextsEqual(GetThreadDpiAwarenessContext(), -1))
                throw new InvalidOperationException("DPI override leaked to the caller");
        }
        finally { SetThreadDpiAwarenessContext(original); }

        foreach (var (width, height, expectedWidth, expectedHeight) in new[]
            { (1920, 1080, 1600, 900), (1280, 720, 1280, 720), (2560, 1600, 1600, 1000) })
        {
            using var source = new Bitmap(width, height);
            using (var g = Graphics.FromImage(source))
            {
                g.FillRectangle(Brushes.Red, 0, 0, 16, 16);
                g.FillRectangle(Brushes.Blue, width - 16, 0, 16, 16);
                g.FillRectangle(Brushes.Lime, 0, height - 16, 16, 16);
                g.FillRectangle(Brushes.White, width - 16, height - 16, 16, 16);
            }
            using var frame = LinkScreenService.ScaleFrame(source);
            if (frame.Size != new Size(expectedWidth, expectedHeight) ||
                frame.GetPixel(4, 4).R < 250 || frame.GetPixel(frame.Width - 5, 4).B < 250 ||
                frame.GetPixel(4, frame.Height - 5).G < 250 ||
                frame.GetPixel(frame.Width - 5, frame.Height - 5).R < 250)
                throw new InvalidOperationException("Scaled frame lost a screen edge");
        }
    }
}
