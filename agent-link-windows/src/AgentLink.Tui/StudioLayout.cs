using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using Spectre.Console;

namespace AgentLink;

// Layout is expressed in terminal cells, not UTF-16 offsets. Only our palette
// emits terminal escapes; all strings received from the Host are plain text.
internal static class StudioLayout
{
    internal const string Ink = "38;2;216;225;232", Muted = "38;2;147;164;178",
        Mint = "38;2;120;220;189", Gold = "38;2;235;192;130", Lilac = "38;2;183;172;245",
        Blue = "38;2;134;194;240", Red = "38;2;244;153;152", Edge = "38;2;63;84;99",
        Surface = "48;2;27;37;47", Code = "48;2;23;32;42", Reset = "\x1b[0m";
    internal record struct Row(string Text, string Style);
    internal record struct Run(string Text, int Start, int Cells);

    internal static string Safe(string value) => string.Concat(value.Replace("\r\n", "\n").Replace('\r', '\n')
        .Replace("\t", "    ").Where(c => c == '\n' || !char.IsControl(c)));

    internal static List<Run> Wrap(string value, int width)
    {
        var lines = new List<Run>();
        var start = 0;
        var cells = 0;
        var iterator = StringInfo.GetTextElementEnumerator(value);
        while (iterator.MoveNext())
        {
            var cluster = iterator.GetTextElement();
            var index = iterator.ElementIndex;
            if (cluster == "\n")
            {
                lines.Add(new(value[start..index], start, cells));
                start = index + 1;
                cells = 0;
                continue;
            }
            var w = cluster.GetCellWidth();
            if (cells > 0 && cells + w > width)
            {
                lines.Add(new(value[start..index], start, cells));
                start = index;
                cells = 0;
            }
            cells += w;
        }
        lines.Add(new(value[start..], start, cells));
        return lines;
    }

    internal static string Fit(string value, int width)
    {
        if (width <= 0) return "";
        var text = Safe(value).Replace('\n', ' ');
        if (text.GetCellWidth() <= width) return text;
        var end = 0;
        var used = 0;
        var it = StringInfo.GetTextElementEnumerator(text);
        while (it.MoveNext())
        {
            var cluster = it.GetTextElement();
            used += cluster.GetCellWidth();
            if (used > width - 1) break;
            end = it.ElementIndex + cluster.Length;
        }
        return text[..end] + "…";
    }

    internal static IEnumerable<Row> Message(JsonObject item, string agent, int width, bool expanded)
    {
        var role = item["role"]?.GetValue<string>() ?? "";
        var kind = item["kind"]?.GetValue<string>() ?? "";
        var err = item["error"]?.GetValue<bool>() == true;
        var text = Safe(item["text"]?.GetValue<string>() ?? "").TrimEnd();
        var activity = kind is "tool_use" or "tool_result" or "thinking" || role is "system" or "developer";
        if (activity && !err)
        {
            var label = kind switch
            {
                "tool_use" => item["tool"]?.GetValue<string>() ?? "调用工具",
                "tool_result" => "工具返回",
                "thinking" => "思考",
                _ => "上下文"
            };
            // Tool results may contain an entire build log. Keep one line in the reading flow.
            var preview = text.AsSpan();
            var newline = preview.IndexOf('\n');
            var first = text[..Math.Min(newline < 0 ? text.Length : newline, 180)];
            yield return new(Fit("  " + (expanded ? "▾ " : "▸ ") + label + "   " + first, width), Muted);
            if (!expanded) yield break;
        }
        else
        {
            yield return new("", Ink);
            yield return new(Fit(err ? "  !  " + agent + " · 错误" : role == "user" ? "  ◆  你" : "  ●  " + agent, width),
                "1;" + (err ? Red : role == "user" ? Lilac : Mint));
        }

        var code = false;
        foreach (var raw in text.Split('\n'))
        {
            var s = raw;
            var style = err ? Red : Ink;
            var lead = role == "user" ? "  ▏ " : "     ";
            if (s.TrimStart().StartsWith(new string((char)96, 3), StringComparison.Ordinal))
            {
                code = !code;
                if (!code) continue;
                var language = s.TrimStart()[3..].Trim();
                yield return new(Fit("     ┌ " + (language.Length > 0 ? language : "code"), width), Blue + ";" + Code);
                continue;
            }
            if (code)
            {
                lead = "     │ ";
                style = (s.StartsWith('+') ? Mint : s.StartsWith('-') ? Red : Blue) + ";" + Code;
            }
            else if (role == "user") style = Ink + ";" + Surface;
            else if (activity) style = Muted;
            else if (s.StartsWith('#') && s.TrimStart('#').StartsWith(' ')) { s = s.TrimStart('#', ' '); style = "1;" + Ink; }
            else if (s.StartsWith("> ")) { s = s[2..]; lead = "     ▏ "; style = Muted; }
            foreach (var line in Wrap(s, Math.Max(2, width - lead.GetCellWidth())))
                yield return new(lead + line.Text, style);
        }
        if (item["truncated"]?.GetValue<bool>() == true) yield return new("     … 来源已截断", Muted);
    }
}
