using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using Spectre.Console;
using static AgentLink.StudioLayout;

namespace AgentLink;

internal sealed class StudioScreen : IDisposable
{
    internal string Draft { get; private set; } = "";
    internal bool Details { get; private set; }
    internal string Notice = "";
    internal bool Dirty = true;
    private int caret, width, height, top, visibleRows;
    private bool follow = true, help;
    private string[] previous = [];
    private List<Row> history = [];
    private int layoutVersion = -1, stableItems, stableRows;
    private readonly Dictionary<string, (string Draft, int Caret)> drafts = new();

    internal void Enter()
    {
        Console.Write("\x1b[?1049h\x1b[2J\x1b[H");
        previous = [];
        Dirty = true;
    }
    public void Dispose() => Console.Write("\x1b[0m\x1b[?25h\x1b[?1049l");

    internal void Select(string oldSession, string next)
    {
        drafts[oldSession] = (Draft, caret);
        (Draft, caret) = drafts.TryGetValue(next, out var saved) ? saved : ("", 0);
        follow = true; top = 0; Notice = ""; Invalidate();
    }
    internal void ClearDraft() { Draft = ""; caret = 0; follow = true; Dirty = true; }
    internal void Invalidate() { layoutVersion = -1; Dirty = true; }
    internal void ToggleDetails() { Details = !Details; Invalidate(); }
    internal void ToggleHelp() { help = !help; Dirty = true; }
    internal void Scroll(int direction, bool page = true)
    {
        var end = Math.Max(0, history.Count - visibleRows);
        top = Math.Clamp((follow ? end : top) + direction * (page ? Math.Max(1, visibleRows - 2) : 3), 0, end);
        follow = top == end; Dirty = true;
    }
    internal void Latest() { follow = true; Dirty = true; }
    internal void RevealEarlier(List<JsonObject> older)
    {
        var added = older.Sum(item => Message(item, "Agent", width, Details).Count());
        top = Math.Max(0, added - visibleRows); follow = false; Invalidate();
    }

    internal void Edit(ConsoleKeyInfo key)
    {
        if (key.Key == ConsoleKey.Enter || !char.IsControl(key.KeyChar))
        {
            if (Draft.Length >= 16384) Notice = "草稿已达长度上限";
            else
            {
                Draft = Draft.Insert(caret, key.Key == ConsoleKey.Enter ? "\n" : key.KeyChar.ToString()); caret++;
                if (Notice == "已送达") Notice = "";
            }
            Dirty = true;
            return;
        }
        var starts = StringInfo.ParseCombiningCharacters(Draft);
        var at = Array.BinarySearch(starts, caret);
        var next = at >= 0 ? at + 1 : ~at;
        var left = next >= 2 ? starts[next - 2] : 0;
        if (at < 0 && next > 0) left = starts[next - 1];
        var right = next < starts.Length ? starts[next] : Draft.Length;
        switch (key.Key)
        {
            case ConsoleKey.LeftArrow: caret = left; break;
            case ConsoleKey.RightArrow: caret = right; break;
            case ConsoleKey.Home: caret = caret > 0 ? Draft.LastIndexOf('\n', caret - 1) + 1 : 0; break;
            case ConsoleKey.End: var end = Draft.IndexOf('\n', caret); caret = end < 0 ? Draft.Length : end; break;
            case ConsoleKey.UpArrow:
            case ConsoleKey.DownArrow:
                var wraps = Wrap(Draft, Math.Max(2, width - 7));
                var current = wraps.FindLastIndex(line => line.Start <= caret);
                var target = Math.Clamp(current + (key.Key == ConsoleKey.UpArrow ? -1 : 1), 0, wraps.Count - 1);
                var column = Draft[wraps[current].Start..caret].GetCellWidth();
                var dest = wraps[target];
                var it = StringInfo.GetTextElementEnumerator(dest.Text);
                var cells = 0; caret = dest.Start;
                while (it.MoveNext())
                {
                    var cluster = it.GetTextElement(); cells += cluster.GetCellWidth();
                    if (cells > column) break;
                    caret += cluster.Length;
                }
                break;
            case ConsoleKey.Backspace:
                if (caret > 0) { Draft = Draft.Remove(left, caret - left); caret = left; }
                break;
            case ConsoleKey.Delete:
                if (caret < Draft.Length) Draft = Draft.Remove(caret, right - caret); break;
            default: return;
        }
        Dirty = true;
    }

    internal void Draw(IReadOnlyList<JsonObject> messages, JsonObject? tail, int version, string engine,
        string project, string title, string id, string model, bool live, bool hasEarlier)
    {
        var w = Math.Max(1, Console.WindowWidth - 1);
        var h = Math.Max(1, Console.WindowHeight);
        if (w != width || h != height) { width = w; height = h; previous = []; Invalidate(); }
        if (!Dirty && version == layoutVersion) return;
        Dirty = false;
        var lines = new List<string>();
        string Paint(string txt, string style)
        {
            var content = Fit(txt, width);
            if (style.Contains("48;2;", StringComparison.Ordinal))
                content += new string(' ', Math.Max(0, width - content.GetCellWidth()));
            return "\x1b[" + style + "m" + content + Reset;
        }
        void Line(string txt, string style) => lines.Add(Paint(txt, style));
        void Pair(string left, string right, string color)
        {
            right = Fit(right, width / 2);
            left = Fit(left, Math.Max(1, width - right.GetCellWidth() - 1));
            lines.Add(Paint(left, color) + new string(' ', Math.Max(1, width - left.GetCellWidth() - right.GetCellWidth())) + Paint(right, Muted));
        }
        var wrapped = Wrap(Draft, Math.Max(2, width - 7));
        var cursorLine = wrapped.FindLastIndex(line => line.Start <= caret);
        var editorHeight = Math.Clamp(wrapped.Count, 1, Math.Max(1, Math.Min(4, height / 5)));
        var editorStart = Math.Max(0, cursorLine - editorHeight + 1);
        var editorEnd = Math.Min(wrapped.Count, editorStart + editorHeight);
        editorStart = Math.Max(0, editorEnd - editorHeight);
        Pair("  ◈  AGENT LINK   /   " + engine, live ? "● 生成中  " : "● 已连接  ", "1;" + Mint);
        Line("  " + title, "1;" + Ink);
        if (height >= 16) Pair("  " + project + (model.Length > 0 ? "   ·   " + model : ""), "#" + id[^Math.Min(8, id.Length)..] + "  ", Muted);
        Line(new string('─', width), Edge);
        if (version != layoutVersion)
        {
            if (layoutVersion < 0) { history.Clear(); stableItems = 0; stableRows = 0; }
            history.RemoveRange(stableRows, history.Count - stableRows);
            while (stableItems < messages.Count) history.AddRange(Message(messages[stableItems++], engine, width, Details));
            stableRows = history.Count;
            if (tail != null && tail["text"]?.ToString() != messages.LastOrDefault()?["text"]?.ToString())
                history.AddRange(Message(tail, engine, width, Details));
            layoutVersion = version;
        }
        if (help)
        {
            Line("  F2 工具详情    F3 加载更早    Ctrl+End 最新", Gold);
            Line("  F4 切换会话    F5 新建会话    F6 原生 CLI", Gold);
            Line("  F8 发送        F9 退出        F1 关闭帮助", Gold);
        }
        visibleRows = Math.Max(0, height - lines.Count - editorHeight - 3);
        top = follow ? Math.Max(0, history.Count - visibleRows) : Math.Clamp(top, 0, Math.Max(0, history.Count - visibleRows));
        for (var i = 0; i < visibleRows; i++)
        {
            var n = top + i;
            if (n < history.Count) { var row = history[n]; Line(row.Text, row.Style); }
            else if (i == 0 && history.Count == 0) Line("     会话已打开，可以开始输入。", Muted);
            else lines.Add("");
        }
        Pair("  ── 回复 " + engine + "  ", follow ? "跟随最新  " : $"{top + 1}–{Math.Min(history.Count, top + visibleRows)} / {history.Count}  ", Mint);
        var cursorY = lines.Count + 1 + cursorLine - editorStart;
        var cursorX = 5 + Draft[wrapped[cursorLine].Start..caret].GetCellWidth();
        for (var i = editorStart; i < editorEnd; i++)
        {
            var val = Draft.Length == 0 ? "输入消息…" : wrapped[i].Text;
            Line((i == 0 ? "  › " : "    ") + val, (Draft.Length == 0 ? Muted : Ink) + ";" + Surface);
        }
        Line(Notice.Length != 0 ? "  " + Notice : width < 61 ? "  F8 发送   PgUp 翻页   F1 帮助" : "  F8 发送    Enter 换行    PgUp/PgDn 翻页    F2 详情    F1 帮助", Notice.Length != 0 ? Gold : Muted);
        Line(hasEarlier ? "  F3 加载更早记录" : "", Edge);
        var next = lines.Take(height).ToArray();
        var frame = new StringBuilder("\x1b[?25l");
        for (var i = 0; i < next.Length; i++)
            if (i >= previous.Length || next[i] != previous[i])
                frame.Append($"\x1b[{i + 1};1H\x1b[0m\x1b[2K").Append(next[i]);
        frame.Append($"\x1b[{Math.Clamp(cursorY, 1, height)};{Math.Clamp(cursorX, 1, width)}H\x1b[?25h");
        Console.Write(frame.ToString());
        previous = next;
    }
}
