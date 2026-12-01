using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Spectre.Console;

namespace AgentLink;

/// <summary>Shared-session transcript in the terminal — the same feed the
/// phone and the old webview window consumed, rendered by Spectre.Console.
/// Usage: AgentLink.Tui --agent &lt;key&gt; [--session &lt;id&gt;]. Missing
/// values open pickers. Interactive terminals use a full-screen editor;</summary>
/// <remarks>F8 submits the draft, F1 shows commands, F9 exits.</remarks>
internal static partial class Program
{
    private static readonly ConcurrentQueue<Action> Renders = new();
    private static readonly List<JsonObject> Messages = new();
    // The host pipe serves ONE connection at a time — poll/send/paging calls
    // must take the lane so they can't starve each other at Connect(750ms).
    private static readonly SemaphoreSlim PipeLane = new(1, 1);
    private static volatile bool inputActive;
    private static string agentKey = "";
    private static string agentLabel = "";
    private static string? engine;
    private static ManagedAgent? managedAgent;
    private static string sessionId = "";
    private static string sessionTitle = "";
    private static string? earlierCursor;
    private static long lastId;
    private static int liveSeq;
    private static bool live;
    private static StudioScreen? studio;
    private static int version;
    private static JsonObject? tail;
    private static string model = "";
    private static bool quit;
    private static int epoch;

    private static async Task<int> Main(string[] args)
    {
        Console.OutputEncoding = System.Text.Encoding.UTF8;
        var agent = Arg(args, "--agent");
        engine = Arg(args, "--engine");
        sessionId = Arg(args, "--session") ?? "";

        if (agent is null)
        {
            try { agent = await PickAgentAsync(); }
            catch (Exception error) when (error is IOException or TimeoutException or OperationCanceledException)
            { AnsiConsole.WriteLine("无法连接 Link 后台：" + error.Message); }
            if (agent is null) return await OfferNativeAsync();
        }
        agentKey = agent;
        agentLabel = await AgentLabelAsync(agent);

        if (sessionId.Length == 0)
        {
            var picked = await PickSessionAsync();
            if (picked is null) return await OfferNativeAsync();
            (sessionId, sessionTitle) = picked.Value;
        }
        sessionTitle = Clean(sessionTitle.Length > 0 ? sessionTitle : Arg(args,"--title"));
        if (!Console.IsInputRedirected && !Console.IsOutputRedirected)
        {
            studio = new StudioScreen();
            if (sessionTitle.Length == 0)
            {
                try
                {
                    var list = await CallAsync(new("agentSessionList", agentKey));
                    sessionTitle = Clean((list.Data?["items"] as JsonArray)?.OfType<JsonObject>()
                        .FirstOrDefault(s => s["id"]?.ToString()==sessionId)?["title"]?.ToString());
                }
                catch (Exception e) when (e is IOException or TimeoutException or OperationCanceledException) { }
            }
        }

        if (!await OpenSessionAsync()) return await OfferNativeAsync();

        var poll = Task.Run(PollLoopAsync);
        if (studio is null)
        {
            // No console attached (piped output / smoke runs): just keep
            // draining renders until killed.
            while (!quit)
            {
                while (Renders.TryDequeue(out var render)) render();
                await Task.Delay(50);
            }
            return 0;
        }
        InputLoop();
        return 0;
    }

    // MARK: - Args & pickers

    private static async Task<int> OfferNativeAsync()
    {
        if (Console.IsInputRedirected) return 1;
        AnsiConsole.WriteLine("按 R 用原生 CLI 继续，按其他键退出。");
        return Console.ReadKey(true).Key == ConsoleKey.R && await OpenNativeAsync() ? 0 : 1;
    }

    private static async Task<bool> OpenNativeAsync()
    {
        try
        {
            var catalog = await new NativeSessions().RefreshAsync();
            var options = catalog.Sessions.Where(row => row.Engine is "claude" or "codex" or "opencode")
                .Where(row => (engine is null || row.Engine == engine) && (sessionId.Length == 0 || row.Id == sessionId))
                .OrderByDescending(row => row.Updated).ToArray();
            if (options.Length == 0)
            {
                AnsiConsole.WriteLine("本机索引中找不到可恢复的原生 CLI 会话。");
                return false;
            }
            var row = options.Length == 1 ? options[0] : AnsiConsole.Prompt(new SelectionPrompt<NativeSession>()
                .Title("选择要继续的本机会话").AddChoices(options).UseConverter(r =>
                    Markup.Escape($"{NativeSessions.Name(r.Engine)} · {Clean(r.Title)} · {r.Directory}")));
            NativeSessions.Open(row.Engine, row, managedAgent is null ? [] : [managedAgent]);
            return true;
        }
        catch (Exception error) when (error is IOException or System.ComponentModel.Win32Exception or InvalidOperationException or UnauthorizedAccessException)
        {
            AnsiConsole.WriteLine("打开原生 CLI 失败：" + error.Message);
            return false;
        }
    }

    private static string? Arg(string[] args, string name)
    {
        for (var i = 0; i + 1 < args.Length; i++)
            if (args[i] == name) return args[i + 1];
        return null;
    }

    private static async Task<string?> PickAgentAsync()
    {
        List<ManagedAgent>? agents = null;
        await AnsiConsole.Status().StartAsync("读取工作区…", async _ =>
        {
            var reply = await CallAsync(new("managedAgents"));
            if (reply.Ok) agents = reply.Data?.Deserialize<List<ManagedAgent>>(LinkProtocol.Json);
        });
        if (agents is not { Count: > 0 })
        {
            AnsiConsole.MarkupLine("[red]没有已注册的工作区[/]——先在托盘里注册一个。");
            return null;
        }
        var choice = AnsiConsole.Prompt(new SelectionPrompt<ManagedAgent>()
            .Title("选工作区")
            .PageSize(12)
            .AddChoices(agents)
            .UseConverter(a => $"{EngineName(a.Engine)}  {a.Project}"));
        return choice.Key;
    }

    private static async Task<string> AgentLabelAsync(string key)
    {
        try
        {
            var reply = await CallAsync(new("managedAgents"));
            var agents = reply.Data?.Deserialize<List<ManagedAgent>>(LinkProtocol.Json);
            var hit = agents?.FirstOrDefault(a => a.Key == key);
            managedAgent = hit;
            engine ??= hit?.Engine;
            return hit is null ? key : $"{EngineName(hit.Engine)} · {hit.Project}";
        }
        catch { return key; }
    }

    private static async Task<(string Id, string Title)?> PickSessionAsync()
    {
        JsonArray? items = null;
        string? error = null;
        await AnsiConsole.Status().StartAsync("读取会话…", async _ =>
        {
            try
            {
                var reply = await CallAsync(new("agentSessionList", agentKey));
                if (!reply.Ok) { error = reply.Error; return; }
                items = (reply.Data as JsonObject)?["items"] as JsonArray;
            }
            catch (Exception e) { error = e.Message; }
        });
        if (items is null || items.Count == 0)
        {
            AnsiConsole.MarkupLine(error is not null
                ? $"[red]会话读取失败：{Markup.Escape(error)}[/]"
                : "[grey]此工作区还没有会话[/]——手机或 CLI 里开一个就会出现。");
            return null;
        }
        var rows = items.OfType<JsonObject>()
            .Select(i => (Id: i["id"]?.GetValue<string>() ?? "",
                Title: i["title"]?.GetValue<string>() is { Length: > 0 } t ? t : "(无标题)",
                At: i["at"]?.GetValue<string>() ?? "",
                Origin: i["source"]?.GetValue<string>() ?? "",
                Live: i["live"]?.GetValue<bool>() == true,
                Paused: i["paused"]?.GetValue<bool>() == true))
            .Where(r => r.Id.Length > 0).ToList();
        var picked = AnsiConsole.Prompt(new SelectionPrompt<(string Id, string Title, string At, string Origin, bool Live, bool Paused)>()
            .Title($"会话 — {Markup.Escape(agentLabel)}")
            .PageSize(14)
            .AddChoices(rows)
            .UseConverter(r =>
            {
                var dot = r.Paused ? "[yellow]●[/]" : r.Live ? "[green]●[/]" : " ";
                var origin = r.Origin switch
                {
                    "phone" => " [blue]手机[/]",
                    "cli" or "terminal" => " [grey]终端[/]",
                    "desktop" or "codex-desktop" or "claude-desktop" => " [purple]桌面[/]",
                    "" => "",
                    var o => $" [grey]{Markup.Escape(o)}[/]",
                };
                return $"{dot} {Markup.Escape(r.Title)}{origin}  [grey]{FormatAt(r.At)}[/]";
            }));
        return (picked.Id, picked.Title);
    }

    // MARK: - Feed

    /// First load + full redraw for the current sessionId/sessionTitle.
    /// Epoch bump happens in the caller (session switch) so pages fetched
    /// before the switch are discarded rather than mixed into the new view.
    private static async Task<bool> OpenSessionAsync()
    {
        if (!await FirstPageAsync()) return false;
        if (studio != null) { studio.Invalidate(); return true; }
        if (!Console.IsOutputRedirected) AnsiConsole.Clear();
        Header();
        RenderAll();
        return true;
    }

    private static async Task<bool> FirstPageAsync()
    {
        try
        {
            var reply = await CallAsync(new("agentSessionTranscript", agentKey,
                new JsonObject { ["sessionId"] = sessionId }));
            if (!reply.Ok)
            {
                AnsiConsole.MarkupLine($"[red]会话不可用：{Markup.Escape(reply.Error ?? "读取失败")}[/]");
                return false;
            }
            ApplyPage(reply.Data, initial: true);
            return true;
        }
        catch (Exception e)
        {
            AnsiConsole.MarkupLine($"[red]连接失败：{Markup.Escape(e.Message)}[/]");
            return false;
        }
    }

    private static async Task<LinkReply> CallAsync(LinkRequest request)
    {
        await PipeLane.WaitAsync();
        try { return await LinkProtocol.CallAsync(request); }
        finally { PipeLane.Release(); }
    }

    private static async Task PollLoopAsync()
    {
        while (!quit)
        {
            if (inputActive || !Renders.IsEmpty) { await Task.Delay(100); continue; }
            try
            {
                // Plain poll, no long-poll `wait` — a held request keeps the
                // single-connection pipe busy and starves the send path.
                var e = epoch;
                var reply = await CallAsync(new("agentSessionTranscript", agentKey,
                    new JsonObject
                    {
                        ["sessionId"] = sessionId,
                        ["after"] = lastId.ToString(),
                        ["liveSeq"] = liveSeq,
                    }));
                if (e != epoch) continue; // session switched mid-flight — drop the stale page
                if (reply.Ok) Renders.Enqueue(() =>
                {
                    if (e != epoch) return;
                    if (studio?.Notice.StartsWith("同步中断") == true)
                    {
                        studio.Notice = "";
                        studio.Dirty = true;
                    }
                    ApplyPage(reply.Data);
                });
                else if (reply.Error is "SESSION_NOT_FOUND" or "INVALID_REQUEST")
                {
                    StatusLine($"会话已失效（{reply.Error}）");
                    while (e == epoch && !quit) await Task.Delay(150);
                }
                else StatusLine($"同步中断：{reply.Error}（重试中…）");
            }
            catch (Exception e) when (!quit)
            {
                StatusLine($"同步中断：{e.Message}（重试中…）");
            }
            // Snappier while the turn runs; idle sessions coast — the single-
            // connection pipe must stay mostly free for send/App calls anyway.
            try { await Task.Delay(live ? 1200 : 3000); } catch { }
        }
    }

    private static void ApplyPage(JsonNode? data, bool initial = false)
    {
        if (data is not JsonObject page) return;
        var running = page["live"]?.GetValue<bool>() == true;
        if (live != running && studio != null) studio.Dirty = true;
        live = running;
        if (page["actualModel"]?.ToString() is { Length: > 0 } actual)
        {
            var label = actual + (page["actualEffort"]?.ToString() is { Length: > 0 } effort ? " · "+effort : "");
            if (model != label && studio != null) studio.Dirty = true;
            model = label;
        }
        if (!live && tail != null) { tail=null; version++; }
        if (initial) earlierCursor = page["before"]?.GetValue<string>();
        if (page["items"] is not JsonArray items) { UpdateTitle(); return; }
        foreach (var node in items)
        {
            if (node is not JsonObject item) continue;
            var id = item["id"]?.GetValue<string>() ?? "";
            if (id == "live")
            {
                var seq = item["seq"]?.GetValue<int>() ?? liveSeq;
                if (seq < liveSeq) continue;
                liveSeq = seq;
                var next = item["done"]?.GetValue<bool>() == true || !live ? null : item;
                if (!JsonNode.DeepEquals(tail,next)) { tail=next;version++; }
                continue;
            }
            if (!long.TryParse(id, out var numeric) || numeric <= lastId) continue;
            lastId = numeric;
            Messages.Add(item);
            version++;
            if (tail != null && tail["text"]?.ToString()==item["text"]?.ToString()) tail=null;
            if (!initial && studio == null) Render(item);
        }
        UpdateTitle();
    }

    private static void UpdateTitle()
    {
        try { Console.Title = $"{sessionTitle} — {agentLabel}" + (live ? "  ● 进行中" : ""); }
        catch { }
    }

    private static void StatusLine(string text)
    {
        Renders.Enqueue(() => {
            if (studio != null) { studio.Notice = Clean(text);studio.Dirty = true; }
            else AnsiConsole.MarkupLine($"[grey]{Markup.Escape(text)}[/]");
        });
    }

    // MARK: - Rendering

    private static void Header()
    {
        var rule = new Rule($"[bold]{Markup.Escape(sessionTitle)}[/]")
        {
            Style = Style.Parse("deepskyblue1"),
            Justification = Justify.Left,
        };
        AnsiConsole.Write(rule);
        AnsiConsole.MarkupLine($"[grey]{Markup.Escape(agentLabel)}[/]");
        AnsiConsole.WriteLine();
    }

    private static void RenderAll()
    {
        foreach (var item in Messages) Render(item);
    }

    private static void Render(JsonObject item)
    {
        var role = item["role"]?.GetValue<string>() ?? "assistant";
        var kind = item["kind"]?.GetValue<string>() ?? "";
        var tool = item["tool"]?.GetValue<string>();
        var text = item["text"]?.GetValue<string>() ?? "";
        var error = item["error"]?.GetValue<bool>() == true;

        if (role == "user")
        {
            AnsiConsole.Write(new Panel(new Markup(Markup.Escape(text)))
            {
                Border = BoxBorder.Rounded,
                BorderStyle = Style.Parse("green"),
                Header = new PanelHeader("[green]你[/]", Justify.Left),
                Padding = new Padding(1, 0, 1, 0),
            });
            return;
        }

        switch (kind)
        {
            case "thinking":
                AnsiConsole.Write(new Panel(new Markup($"[italic grey]{Markup.Escape(text)}[/]"))
                {
                    Border = BoxBorder.Rounded,
                    BorderStyle = Style.Parse("grey35"),
                    Header = new PanelHeader("[grey]思考[/]", Justify.Left),
                    Padding = new Padding(1, 0, 1, 0),
                });
                return;
            case "tool_use":
                AnsiConsole.MarkupLine($"[grey]⚙ {Markup.Escape(tool ?? "工具")} — {Markup.Escape(FirstLine(text))}[/]");
                return;
            case "tool_result":
                AnsiConsole.MarkupLine($"[grey]↳ {Markup.Escape(FirstLine(text))}[/]");
                return;
        }

        if (error)
        {
            AnsiConsole.Write(new Panel(new Markup(Markup.Escape(text)))
            {
                Border = BoxBorder.Rounded,
                BorderStyle = Style.Parse("red"),
                Header = new PanelHeader($"[red]{Markup.Escape(EngineLabel())} · 错误[/]", Justify.Left),
                Padding = new Padding(1, 0, 1, 0),
            });
            return;
        }

        AnsiConsole.MarkupLine($"[deepskyblue1]{Markup.Escape(EngineLabel())}[/]");
        RenderMarkdown(text);
        AnsiConsole.WriteLine();
    }

    /// Compact markdown → Spectre render for agent output: fenced code gets a
    /// bordered panel, headings/quote/list get styled lines, inline marks get
    /// markup. No third-party widget — ~100 lines owns the whole surface.
    private static void RenderMarkdown(string markdown)
    {
        var lines = markdown.Replace("\r\n", "\n").Split('\n');
        var code = new List<string>();
        var codeLang = "";
        var inCode = false;
        foreach (var raw in lines)
        {
            var line = raw.TrimEnd();
            var t = line.TrimStart();
            if (t.StartsWith("```"))
            {
                if (!inCode) { inCode = true; codeLang = t[3..].Trim(); code.Clear(); }
                else
                {
                    inCode = false;
                    AnsiConsole.Write(CodePanel(string.Join('\n', code), codeLang));
                }
                continue;
            }
            if (inCode) { code.Add(raw); continue; }
            if (t.StartsWith('#'))
            {
                var level = t.TakeWhile(c => c == '#').Count();
                var style = level switch { 1 => "bold deepskyblue1", 2 => "bold", _ => "bold grey" };
                AnsiConsole.MarkupLine($"[{style}]{Inline(t[level..].Trim())}[/]");
            }
            else if (t.StartsWith('>'))
            {
                AnsiConsole.MarkupLine($"[grey]▌ {Inline(t[1..].Trim())}[/]");
            }
            else if (t.StartsWith("- ") || t.StartsWith("* ") || OrderedList.IsMatch(t))
            {
                var body = OrderedList.IsMatch(t) ? t : t[2..];
                var indent = Math.Min(raw.Length - t.Length, 6);
                AnsiConsole.MarkupLine($"{new string(' ', indent)}• {Inline(body)}");
            }
            else if (t is "---" or "***" or "___")
            {
                AnsiConsole.Write(new Rule { Style = Style.Parse("grey30") });
            }
            else
            {
                AnsiConsole.MarkupLine(line.Length == 0 ? " " : Inline(line));
            }
        }
        if (inCode && code.Count > 0)
            AnsiConsole.Write(CodePanel(string.Join('\n', code), codeLang));
    }

    private static readonly Regex OrderedList = new(@"^\d+[.)]\s", RegexOptions.Compiled);

    private static Panel CodePanel(string body, string lang) => new(new Text(body))
    {
        Border = BoxBorder.Rounded,
        BorderStyle = Style.Parse("grey35"),
        Header = lang.Length > 0
            ? new PanelHeader($"[grey]{Markup.Escape(lang)}[/]", Justify.Left) : null,
        Padding = new Padding(1, 0, 1, 0),
        Expand = true,
    };

    /// Inline marks on already-visible text: escape first so agent output can
    /// never inject markup, then re-apply code/bold/italic styling.
    private static string Inline(string text)
    {
        var s = Markup.Escape(text);
        s = Regex.Replace(s, @"`([^`]+)`", "[steelblue]$1[/]");
        s = Regex.Replace(s, @"\*\*([^*]+)\*\*", "[bold]$1[/]");
        s = Regex.Replace(s, @"\*([^*]+)\*", "[italic]$1[/]");
        return s;
    }

    private static string EngineLabel() => agentLabel.Split('·')[0].Trim();

    private static string FirstLine(string text)
    {
        var line = text.Split('\n')[0].Trim();
        return line.Length > 90 ? line[..90] + "…" : line;
    }

    private static string FormatAt(string at) =>
        DateTimeOffset.TryParse(at, out var t)
            ? t.LocalDateTime.ToString(t.LocalDateTime.Date == DateTime.Today ? "HH:mm" : "MM-dd HH:mm")
            : "";

    private static string EngineName(string engine) =>
        engine switch { "claude" => "Claude Code", "codex" => "Codex", var e => e };

    /// Feed titles arrive raw (they can carry newlines / control bytes from
    /// prompt dumps) — strip them so the header rule stays one clean line.
    private static string Clean(string? text)
    {
        if (text is null) return "";
        var sb = new System.Text.StringBuilder(text.Length);
        foreach (var c in text) sb.Append(char.IsControl(c) ? ' ' : c);
        var t = sb.ToString().Trim();
        return t.Length > 80 ? t[..80] + "…" : t;
    }

    // MARK: - Input & paging


    /// Session switch runs on the input thread like Compose: bump the epoch
    /// so in-flight poll/earlier replies are dropped, reset the transcript
    /// state, then reopen the picker and reload.
    private static void SwitchSession()
    {
        inputActive = true;
        try
        {
            var picked = PickSessionAsync().GetAwaiter().GetResult();
            if (picked is null) return;
            epoch++;
            studio?.Select(sessionId,picked.Value.Id);
            (sessionId, sessionTitle) = (picked.Value.Id, Clean(picked.Value.Title));
            Messages.Clear();
            while (Renders.TryDequeue(out _)) { }
            lastId = 0;
            earlierCursor = null;
            liveSeq = 0; tail=null; model=""; version++;
            OpenSessionAsync().GetAwaiter().GetResult();
        }
        finally { inputActive = false; }
    }

    /// New session = the same shared-session launch without adoptSessionId.
    /// The reply only carries taskId — the vendor session id surfaces in the
    /// history list moments later, so poll the list for the row carrying our
    /// taskId, then switch into it.
    private static void NewSession()
    {
        inputActive = true;
        try
        {
            var text = AnsiConsole.Ask<string>("[green]新会话[/]›");
            if (text.Trim().Length == 0) return;
            var reply = CallAsync(new("agentSessionSend", agentKey,
                new JsonObject
                {
                    ["text"] = text.Trim(),
                    ["requestKey"] = "tui-" + Guid.NewGuid().ToString("N"),
                })).GetAwaiter().GetResult();
            if (!reply.Ok)
            {
                StatusLine("创建失败 · "+Clean(reply.Error));
                return;
            }
            var taskId = (reply.Data as JsonObject)?["taskId"]?.GetValue<string>();
            if (taskId is not { Length: > 0 })
            {
                StatusLine("新会话已提交，稍后按 F4 查看。");
                return;
            }
            AnsiConsole.MarkupLine("[grey]新会话创建中…[/]");
            var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(30);
            while (DateTime.UtcNow < deadline)
            {
                try
                {
                    var list = CallAsync(new("agentSessionList", agentKey)).GetAwaiter().GetResult();
                    var hit = (list.Data as JsonObject)?["items"]?.AsArray()
                        .OfType<JsonObject>()
                        .FirstOrDefault(i => i["taskId"]?.GetValue<string>() == taskId);
                    if (hit?["id"]?.GetValue<string>() is { Length: > 0 } id)
                    {
                        epoch++;
                        studio?.Select(sessionId,id);
                        sessionId = id;
                        sessionTitle = Clean(hit["title"]?.GetValue<string>());
                        Messages.Clear();
                        while (Renders.TryDequeue(out _)) { }
                        lastId = 0;
                        earlierCursor = null;
                        liveSeq = 0; tail=null; model=""; version++;
                        OpenSessionAsync().GetAwaiter().GetResult();
                        return;
                    }
                }
                catch { }
                Thread.Sleep(2000);
            }
            StatusLine("新会话已提交，稍后按 F4 查看。");
        }
        catch (Exception e)
        {
            StatusLine("创建失败 · "+Clean(e.Message));
        }
        finally { inputActive = false; }
    }


    private static async Task LoadEarlierAsync()
    {
        if (earlierCursor is not { } cursor) return;
        try
        {
            var e = epoch;
            var reply = await CallAsync(new("agentSessionTranscript", agentKey,
                new JsonObject { ["sessionId"] = sessionId, ["before"] = cursor }));
            if (e != epoch || !reply.Ok || reply.Data is not JsonObject page) return;
            var older = (page["items"] as JsonArray)?.OfType<JsonObject>()
                .Where(i => long.TryParse(i["id"]?.GetValue<string>(), out _))
                .ToList();
            if (older is { Count: > 0 })
            {
                var known = Messages.Select(item => item["id"]?.ToString()).ToHashSet();
                older.RemoveAll(item => !known.Add(item["id"]?.ToString()));
                Messages.InsertRange(0, older);
                version++;
                if (studio != null) studio.RevealEarlier(older);
                else Renders.Enqueue(() =>
                {
                    AnsiConsole.Clear();
                    Header();
                    RenderAll();
                });
            }
            earlierCursor = page["before"]?.GetValue<string>();
        }
        catch { }
    }
}
