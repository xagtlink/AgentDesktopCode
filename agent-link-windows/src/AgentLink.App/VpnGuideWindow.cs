using System.IO;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Media;
using static AgentLink.Ui;

namespace AgentLink;

internal sealed class VpnGuideWindow : Window
{
    internal const string ResourceName = "AgentLink.vpn-routing.zh-CN.md";

    internal VpnGuideWindow()
    {
        Title = T("使用说明", "Guide");
        Width = 720;
        Height = 720;
        MinWidth = 520;
        MinHeight = 420;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        LinkTheme.Apply(Resources);
        SetResourceReference(BackgroundProperty, "LinkSurface");
        SetResourceReference(ForegroundProperty, "LinkText");
        FontFamily = new FontFamily("Segoe UI Variable, Segoe UI, Microsoft YaHei UI");
        FontSize = 14;
        var panel = new StackPanel { Margin = new Thickness(26, 20, 26, 24) };
        var guide = ReadGuide();
        if (guide is null)
            panel.Children.Add(new TextBlock
            {
                Text = T("无法读取使用说明。", "The guide could not be loaded."),
                Foreground = (Brush)FindResource("LinkWarn"),
                TextWrapping = TextWrapping.Wrap,
            });
        else Render(panel, guide);
        var close = new Button
        {
            Content = T("关闭", "Close"), Padding = new Thickness(16, 8, 16, 8),
            HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 14, 0, 0),
            IsCancel = true,
        };
        close.Click += (_, _) => Close();
        panel.Children.Add(close);
        Content = new ScrollViewer
        {
            Content = panel,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
        };
    }

    internal static string? ReadGuide()
    {
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(ResourceName);
        if (stream is null) return null;
        using var reader = new StreamReader(stream, System.Text.Encoding.UTF8);
        return reader.ReadToEnd();
    }

    private static void Render(StackPanel panel, string markdown)
    {
        var lines = markdown.Replace("\r\n", "\n").Split('\n');
        var code = false;
        foreach (var raw in lines)
        {
            var line = raw.TrimEnd();
            if (line.StartsWith("```", StringComparison.Ordinal))
            {
                code = !code;
                continue;
            }
            if (code)
            {
                panel.Children.Add(new Border
                {
                    Background = (Brush)Application.Current.FindResource("LinkCard"),
                    BorderBrush = (Brush)Application.Current.FindResource("LinkLine"),
                    BorderThickness = new Thickness(1),
                    CornerRadius = new CornerRadius(6),
                    Padding = new Thickness(10, 7, 10, 7),
                    Margin = new Thickness(0, 3, 0, 3),
                    Child = new TextBlock
                    {
                        Text = line,
                        FontFamily = new FontFamily("Consolas, Microsoft YaHei UI"),
                        FontSize = 13,
                        TextWrapping = TextWrapping.Wrap,
                    },
                });
                continue;
            }
            if (line.Length == 0) continue;
            if (line.StartsWith("# ", StringComparison.Ordinal))
                AddText(panel, Clean(line[2..]), 22, FontWeights.SemiBold, new Thickness(0, 0, 0, 14));
            else if (line.StartsWith("## ", StringComparison.Ordinal))
                AddText(panel, Clean(line[3..]), 17, FontWeights.SemiBold, new Thickness(0, 18, 0, 8));
            else if (line.StartsWith("### ", StringComparison.Ordinal))
                AddText(panel, Clean(line[4..]), 15, FontWeights.SemiBold, new Thickness(0, 12, 0, 6));
            else if (line.StartsWith("|", StringComparison.Ordinal))
            {
                if (Regex.IsMatch(line, @"^\|[\s\-:|]+\|$")) continue;
                var cells = line.Trim('|').Split('|').Select(cell => Clean(cell.Trim()));
                AddText(panel, string.Join("  ·  ", cells), 13, FontWeights.Normal, new Thickness(0, 0, 0, 5));
            }
            else if (line.StartsWith("- ", StringComparison.Ordinal))
                AddText(panel, "• " + Clean(line[2..]), 14, FontWeights.Normal, new Thickness(14, 0, 0, 5));
            else if (Regex.IsMatch(line, @"^\d+\.\s"))
                AddText(panel, Clean(line), 14, FontWeights.Normal, new Thickness(14, 0, 0, 5));
            else
                AddText(panel, Clean(line), 14, FontWeights.Normal, new Thickness(0, 0, 0, 8));
        }
    }

    private static void AddText(StackPanel panel, string text, double size, FontWeight weight, Thickness margin) =>
        panel.Children.Add(new TextBlock
        {
            Text = text,
            FontSize = size,
            FontWeight = weight,
            TextWrapping = TextWrapping.Wrap,
            LineHeight = Math.Round(size * 1.55),
            Margin = margin,
        });

    private static string Clean(string text)
    {
        text = Regex.Replace(text, @"\[([^\]]+)\]\([^)]+\)", "$1");
        text = Regex.Replace(text, @"\*\*([^*]+)\*\*", "$1");
        return text.Replace("`", "");
    }
}
