using System.Windows;
using System.Windows.Media;
using QRCoder;

namespace AgentLink;

/// <summary>Renders complete QR modules on the monitor's physical pixel grid.</summary>
public sealed class PairingQr : FrameworkElement
{
    private QRCodeData? code;

    public PairingQr() => RenderOptions.SetEdgeMode(this, EdgeMode.Aliased);

    internal void SetContent(string? payload)
    {
        code?.Dispose();
        code = null;
        if (payload is not null)
        {
            using var encoder = new QRCodeGenerator();
            code = encoder.CreateQrCode(payload, QRCodeGenerator.ECCLevel.L);
        }
        InvalidateVisual();
    }

    protected override void OnRender(DrawingContext drawingContext)
    {
        if (code is null) return;
        var modules = code.ModuleMatrix; // Includes the four-module quiet zone.
        var dpi = VisualTreeHelper.GetDpi(this);
        var pixels = Math.Floor(Math.Min(ActualWidth * dpi.DpiScaleX, ActualHeight * dpi.DpiScaleY) / modules.Count);
        if (pixels < 1) return;
        var width = pixels / dpi.DpiScaleX;
        var height = pixels / dpi.DpiScaleY;
        var x = Math.Floor((ActualWidth * dpi.DpiScaleX - pixels * modules.Count) / 2) / dpi.DpiScaleX;
        var y = Math.Floor((ActualHeight * dpi.DpiScaleY - pixels * modules.Count) / 2) / dpi.DpiScaleY;
        drawingContext.DrawRectangle(Brushes.White, null, new Rect(x, y, width * modules.Count, height * modules.Count));
        for (var row = 0; row < modules.Count; row++)
        for (var column = 0; column < modules.Count; column++)
            if (modules[row][column])
                drawingContext.DrawRectangle(Brushes.Black, null, new Rect(x + column * width, y + row * height, width, height));
    }
}
