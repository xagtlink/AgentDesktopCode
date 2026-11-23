using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace AgentLink;

/// <summary>One shared session's transcript + composer — the desktop surface
/// of the same feed the phone consumes. The transcript area embeds the SAME
/// self-contained page the Mac transcript window renders (index.html +
/// transcript.css + transcript.js — markdown-it + highlight.js bundled), so
/// desktop and Mac stay pixel-identical. Host↔page protocol mirrors
/// LinkTranscriptWebView: TranscriptBridge.bootstrap/apply/resume in, typed
/// events (ready/ack/readState/copyText/openHTTPS/renderFailure) out.</summary>
internal sealed class SessionWindow : Window
{
    private sealed record RenderMessage(
        [property: JsonPropertyName("id")] string Id,
        [property: JsonPropertyName("role")] string Role,
        [property: JsonPropertyName("sourceLabel")] string SourceLabel,
        [property: JsonPropertyName("kind")] string Kind,
        [property: JsonPropertyName("text")] string Text,
        [property: JsonPropertyName("tool")] string? Tool,
        [property: JsonPropertyName("error")] bool Error,
        [property: JsonPropertyName("delivery")] string Delivery,
        [property: JsonPropertyName("completeness")] string Completeness,
        [property: JsonPropertyName("truncatedBytes")] int TruncatedBytes);

    private sealed record RenderSnapshot(
        [property: JsonPropertyName("contextID")] string ContextID,
        [property: JsonPropertyName("epoch")] string Epoch,
        [property: JsonPropertyName("revision")] int Revision,
        [property: JsonPropertyName("sourceIsRunning")] bool SourceIsRunning,
        [property: JsonPropertyName("messages")] List<RenderMessage> Messages,
        [property: JsonPropertyName("changed")] List<RenderMessage>? Changed,
        [property: JsonPropertyName("order")] List<string>? Order,
        [property: JsonPropertyName("scroll")] string Scroll,
        [property: JsonPropertyName("nav")] bool Nav);

    private static readonly JsonSerializerOptions JsonOpts =
        new(JsonSerializerDefaults.Web);

    private readonly string agentKey;
    private readonly string sessionId;
    private readonly string engineName;
    private readonly string contextID;
    private readonly string epoch = Guid.NewGuid().ToString("N");
    private readonly CancellationTokenSource closed = new();
    private readonly WebView2 web = new();
    private readonly TextBlock liveBadge;
    private readonly TextBlock status;
    private readonly TextBlock emptyHint;
    private readonly Button resumeButton;
    private readonly Button earlierButton;
    private readonly TextBox input;
    private readonly Button send;
    private readonly List<(string Text, string Id)> pending = new();

    // Transcript model — full ordered list pushed to the page as snapshots.
    private readonly List<RenderMessage> messages = new();
    private readonly Dictionary<string, RenderMessage> byId = new();
    private RenderSnapshot? lastSent;
    private int revision;
    private bool pageReady;
    private bool bootstrapped;
    private bool pageBroken;
    private long lastId;
    private int liveSeq;
    private bool live;
    private RenderMessage? liveTail;
    private string? earlierCursor;
    private bool paging;
    private bool sending;

    internal SessionWindow(ManagedAgent agent, string sessionId, string title)
    {
        agentKey = agent.Key;
        this.sessionId = sessionId;
        engineName = agent.Engine switch { "claude" => "Claude Code", "codex" => "Codex", var e => e };
        contextID = $"link-session|{agent.Engine}|{agent.Project}|{sessionId}";
        Title = $"{title} — {engineName}";
        Width = 720; Height = 780;
        MinWidth = 440; MinHeight = 380;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        LinkTheme.Apply(Resources);
        Background = (Brush)Resources["LinkSurface"];

        var root = new Grid { Margin = new Thickness(12) };
        root.RowDefinitions.Add(new() { Height = GridLength.Auto });
        root.RowDefinitions.Add(new() { Height = new GridLength(1, GridUnitType.Star) });
        root.RowDefinitions.Add(new() { Height = GridLength.Auto });
        root.RowDefinitions.Add(new() { Height = GridLength.Auto });

        var head = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
        resumeButton = new Button
        {
            Content = "回到最新", MinHeight = 24, Padding = new Thickness(8, 1, 8, 1),
            FontSize = 11, Visibility = Visibility.Collapsed,
        };
        resumeButton.Click += (_, _) => ResumeFollowing();
        DockPanel.SetDock(resumeButton, Dock.Right);
        liveBadge = new TextBlock
        {
            Text = "● 进行中", FontSize = 11, Foreground = (Brush)Resources["LinkReady"],
            VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(8, 0, 0, 0),
            Visibility = Visibility.Collapsed,
        };
        DockPanel.SetDock(liveBadge, Dock.Right);
        earlierButton = new Button
        {
            Content = "↑ 加载更早", MinHeight = 24, Padding = new Thickness(8, 1, 8, 1),
            FontSize = 11, Margin = new Thickness(0, 0, 8, 0),
            Visibility = Visibility.Collapsed,
        };
        earlierButton.Click += async (_, _) => await LoadEarlierAsync();
        DockPanel.SetDock(earlierButton, Dock.Left);
        head.Children.Add(liveBadge);
        head.Children.Add(resumeButton);
        head.Children.Add(earlierButton);
        head.Children.Add(new TextBlock
        {
            Text = title, FontSize = 13, FontWeight = FontWeights.SemiBold,
            TextTrimming = TextTrimming.CharacterEllipsis,
            VerticalAlignment = VerticalAlignment.Center,
        });
        root.Children.Add(head);

        var frame = new Border
        {
            BorderBrush = (Brush)Resources["LinkLine"], BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(6),
        };
        var host = new Grid();
        host.Children.Add(web);
        // WebView2 is HWND-hosted — WPF overlays inside its region are never
        // visible. This hint only shows until the page takes over (or if the
        // webview fails to init, where it's the fallback surface).
        emptyHint = new TextBlock
        {
            Text = "加载转录页…",
            FontSize = 12, Foreground = (Brush)Resources["LinkSecondary"],
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
        };
        host.Children.Add(emptyHint);
        frame.Child = host;
        Grid.SetRow(frame, 1);
        root.Children.Add(frame);

        status = new TextBlock
        {
            FontSize = 11, Foreground = (Brush)Resources["LinkSecondary"],
            Margin = new Thickness(0, 6, 0, 6), TextTrimming = TextTrimming.CharacterEllipsis,
        };
        Grid.SetRow(status, 2);
        root.Children.Add(status);

        var composer = new DockPanel();
        send = new Button
        {
            Content = "发送", MinWidth = 64, MinHeight = 30, Margin = new Thickness(8, 0, 0, 0),
        };
        DockPanel.SetDock(send, Dock.Right);
        input = new TextBox
        {
            AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MinHeight = 30,
            MaxHeight = 120, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            Padding = new Thickness(8, 5, 8, 5), FontSize = 12,
        };
        input.PreviewKeyDown += (_, e) =>
        {
            if (e.Key == Key.Enter && Keyboard.Modifiers == ModifierKeys.None)
            { e.Handled = true; _ = SendAsync(); }
        };
        send.Click += async (_, _) => await SendAsync();
        composer.Children.Add(send);
        composer.Children.Add(input);
        Grid.SetRow(composer, 3);
        root.Children.Add(composer);

        Content = root;
        Closed += (_, _) => closed.Cancel();
        Loaded += async (_, _) =>
        {
            await InitWebAsync();
            await PollLoopAsync();
        };
    }

    // MARK: - WebView2 host (port of LinkTranscriptWebView's coordinator, reduced
    // to what the session feed needs: one context, snapshot/patch dispatch,
    // readState → unread, copyText → clipboard, openHTTPS → shell).

    private async Task InitWebAsync()
    {
        try
        {
            var userData = Path.Combine(LinkProtocol.Root, "webview2");
            var options = new CoreWebView2EnvironmentOptions();
            options.CustomSchemeRegistrations.Add(
                new CoreWebView2CustomSchemeRegistration("agent-transcript")
                {
                    TreatAsSecure = true,
                    HasAuthorityComponent = true,
                });
            var env = await CoreWebView2Environment.CreateAsync(null, userData, options);
            await web.EnsureCoreWebView2Async(env);
            emptyHint.Visibility = Visibility.Collapsed;
            var core = web.CoreWebView2;
            core.AddWebResourceRequestedFilter("agent-transcript:*",
                CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += (_, e) =>
            {
                // agent-transcript://bundle/<file> → packaged resource. The page's
                // CSP pins script/style to this scheme, so only the three
                // bundled files are ever served.
                var name = e.Request.Uri switch
                {
                    var u when u.EndsWith("/index.html", StringComparison.Ordinal) => "index.html",
                    var u when u.EndsWith("/transcript.js", StringComparison.Ordinal) => "transcript.js",
                    var u when u.EndsWith("/transcript.css", StringComparison.Ordinal) => "transcript.css",
                    _ => null,
                };
                if (name is null) { e.Response = env.CreateWebResourceResponse(null, 404, "Not Found", ""); return; }
                var stream = GetResource(name);
                e.Response = env.CreateWebResourceResponse(stream, 200, "OK",
                    "Content-Type: " + name switch
                    {
                        "index.html" => "text/html; charset=utf-8",
                        "transcript.css" => "text/css; charset=utf-8",
                        _ => "text/javascript; charset=utf-8",
                    });
            };
            // The bundled page talks to WKWebView's messageHandlers API; adapt
            // it to WebView2's chrome.webview.postMessage without forking the
            // vendored bundle.
            await core.AddScriptToExecuteOnDocumentCreatedAsync(
                "window.webkit = window.webkit || {};"
                + "window.webkit.messageHandlers = window.webkit.messageHandlers || {};"
                + "window.webkit.messageHandlers.agentTranscript = { postMessage: "
                + "function(m){ window.chrome.webview.postMessage(m); } };");
            core.WebMessageReceived += (_, e) => OnPageMessage(e.WebMessageAsJson);
            // Mirror Mac's didFinish → bootstrap: the page only posts "ready"
            // in reply to bootstrap, so the first one is triggered here.
            core.NavigationCompleted += async (_, e) =>
            {
                if (!e.IsSuccess && !bootstrapped)
                {
                    pageBroken = true;
                    status.Text = "转录页面加载失败";
                    status.Foreground = (Brush)Resources["LinkWarn"];
                    return;
                }
                if (!bootstrapped) await BootstrapThenApplyAsync();
            };
            web.Source = new Uri("agent-transcript://bundle/index.html");
        }
        catch (Exception error)
        {
            pageBroken = true;
            status.Text = "转录显示组件加载失败：" + error.Message;
            status.Foreground = (Brush)Resources["LinkWarn"];
        }
    }

    private static Stream GetResource(string name)
    {
        var assembly = Assembly.GetExecutingAssembly();
        var resource = assembly.GetManifestResourceNames()
            .FirstOrDefault(n => n.EndsWith("." + name, StringComparison.Ordinal));
        return resource is null
            ? new MemoryStream()
            : assembly.GetManifestResourceStream(resource) ?? new MemoryStream();
    }

    private void OnPageMessage(string json)
    {
        try
        {
            var body = JsonNode.Parse(json) as JsonObject;
            if (body?["type"]?.GetValue<string>() is not { } type) return;
            // Events pinned to a stale epoch/context are page-state noise.
            if (body["epoch"]?.GetValue<string>() is { } e && e != epoch) return;
            if (body["contextID"]?.GetValue<string>() is { } c && c != contextID) return;
            switch (type)
            {
                case "ready":
                    pageReady = true;
                    _ = ApplyAsync();
                    break;
                case "ack":
                    break; // display-ack tracking lives in the Mac coordinator; v1 doesn't need it
                case "readState":
                    var following = body["state"]?.GetValue<string>() == "following";
                    resumeButton.Visibility = following ? Visibility.Collapsed : Visibility.Visible;
                    // A deferred/stale apply while the page was frozen gets
                    // retried now that the user returned to the tail.
                    if (following && lastSent?.Messages.Count != messages.Count)
                        _ = ApplyAsync();
                    break;
                case "copyText":
                    HandleCopy(body);
                    break;
                case "openHTTPS":
                    // Same policy as the Mac host: https-only AND the URL must
                    // literally appear in a displayed message's text.
                    if (body["url"]?.GetValue<string>() is { } url
                        && url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
                        && messages.Any(m => m.Text.Contains(url, StringComparison.Ordinal)))
                        Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                    break;
                case "renderFailure":
                    pageBroken = true;
                    status.Text = "转录渲染异常：" + (body["code"]?.GetValue<string>() ?? "page-error");
                    status.Foreground = (Brush)Resources["LinkWarn"];
                    break;
            }
        }
        catch { }
    }

    private void HandleCopy(JsonObject body)
    {
        var label = "已复制";
        var ok = false;
        try
        {
            // The page can only copy what it already displays: "message" scope
            // copies the row's text; "code" scope copies a fenced block that
            // must be a substring of that row — never arbitrary page text.
            if (body["messageID"]?.GetValue<string>() is { } id
                && byId.TryGetValue(id, out var message))
            {
                if (body["scope"]?.GetValue<string>() == "code")
                {
                    if (body["text"]?.GetValue<string>() is { Length: > 0 } code
                        && message.Text.Contains(code, StringComparison.Ordinal))
                    { Clipboard.SetText(code); ok = true; }
                }
                else
                { Clipboard.SetText(message.Text); ok = true; }
            }
        }
        catch { label = "复制失败，请重试"; }
        _ = CallPageAsync("notifyCopy", new { ok, label });
    }

    private async Task<string> CallPageAsync(string function, object args)
    {
        if (pageBroken || web.CoreWebView2 is null) return "error:nowebview";
        try
        {
            var payload = JsonSerializer.Serialize(args, JsonOpts);
            var result = await web.CoreWebView2.ExecuteScriptAsync(
                $"window.TranscriptBridge.{function}({payload});");
            // ExecuteScriptAsync returns the result JSON-encoded — a string
            // result arrives quoted.
            return result is { Length: >= 2 } ? result.Trim('"') : result ?? "error:empty";
        }
        catch { return "error:call"; }
    }

    private async Task BootstrapThenApplyAsync()
    {
        bootstrapped = true;
        await CallPageAsync("bootstrap", new
        {
            epoch, contextID, initialMode = "following", resetPage = true,
        });
        await ApplyAsync();
    }

    private async void ResumeFollowing()
    {
        resumeButton.Visibility = Visibility.Collapsed;
        await CallPageAsync("resume", new { });
    }

    private readonly SemaphoreSlim applying = new(1, 1);

    /// Latest-snapshot dispatch — port of TranscriptRenderDiff.delta: same
    /// context → patch changed rows (+reorder); otherwise full replace.
    /// Poll, send and readState all funnel here, so serialize dispatch and
    /// re-check the diff inside the gate.
    private async Task ApplyAsync()
    {
        if (!pageReady || pageBroken || closed.IsCancellationRequested) return;
        try { await applying.WaitAsync(closed.Token); } catch { return; }
        try
        {
            await DispatchAsync();
        }
        catch { /* page-call failures stay visible via lastSent-based retry */ }
        finally { applying.Release(); }
    }

    private async Task DispatchAsync()
    {
        if (lastSent is { } sent && sent.ContextID == contextID && sent.Epoch == epoch)
        {
            var lastIds = sent.Messages.Select(m => m.Id).ToList();
            var nextIds = messages.Select(m => m.Id).ToList();
            var orderChanged = !lastIds.SequenceEqual(nextIds);
            var lastById = sent.Messages.ToDictionary(m => m.Id);
            var changed = messages.Where(m => !lastById.TryGetValue(m.Id, out var old) || old != m).ToList();
            if (!orderChanged && changed.Count == 0 && sent.SourceIsRunning == live) return;
            revision++;
            var patch = new RenderSnapshot(contextID, epoch, revision,
                SourceIsRunning: live,
                Messages: messages.ToList(), Changed: changed,
                Order: orderChanged ? nextIds : null, Scroll: "follow", Nav: false);
            var result = await CallPageAsync("apply", new
            {
                op = "patch", contextID, epoch, revision,
                sourceIsRunning = live,
                changed, order = patch.Order, scroll = "follow", nav = false,
            });
            if (result == "applied") { lastSent = patch; }
            // deferred/stale: the page froze mid-apply — the next poll's
            // diff (or a following-state resume) re-patches from lastSent.
        }
        else
        {
            revision++;
            var snapshot = new RenderSnapshot(contextID, epoch, revision,
                SourceIsRunning: live,
                Messages: messages.ToList(), Changed: null, Order: null,
                Scroll: "follow", Nav: false);
            var result = await CallPageAsync("apply", new
            {
                op = "replace", contextID, epoch, revision,
                sourceIsRunning = live,
                messages = snapshot.Messages, scroll = "follow", nav = false,
            });
            if (result == "applied") { lastSent = snapshot; }
        }
    }

    // MARK: - Transcript model ← bridge worker-vendor-transcript/1 items.

    private void ApplyPage(JsonNode? data)
    {
        if (data is not JsonObject page) return;
        live = page["live"]?.GetValue<bool>() == true;
        liveBadge.Visibility = live ? Visibility.Visible : Visibility.Collapsed;
        // `before` is only emitted on tail-anchored reads — it doubles as the
        // "rows exist above the first displayed id" cursor.
        earlierCursor = page["before"]?.GetValue<string>() ?? earlierCursor;
        earlierButton.Visibility = earlierCursor is null ? Visibility.Collapsed : Visibility.Visible;
        var items = page["items"] as JsonArray;
        var added = false;
        if (items is not null)
        {
            foreach (var node in items)
            {
                if (node is not JsonObject item) continue;
                var id = item["id"]?.GetValue<string>() ?? "";
                if (id == "live")
                {
                    ApplyLive(item);
                    added = true;
                    continue;
                }
                if (!long.TryParse(id, out var numeric) || numeric <= lastId) continue;
                lastId = numeric;
                var rendered = Render(item);
                // Canonical echo: the shared-session send records the user row
                // into the same file we poll — retire the optimistic copy once
                // the server version shows up.
                if (rendered.Role == "user" && pending.Count > 0)
                {
                    var echo = pending.FirstOrDefault(p =>
                        rendered.Text.Trim() == p.Text.Trim()
                        || rendered.Text.Trim().StartsWith(p.Text.Trim()));
                    if (echo.Id is not null) RemoveMessage(echo.Id);
                }
                messages.Add(rendered);
                byId[rendered.Id] = rendered;
                added = true;
            }
        }
        if (added) _ = ApplyAsync();
    }

    private void ApplyLive(JsonObject item)
    {
        var text = item["text"]?.GetValue<string>() ?? "";
        liveSeq = item["seq"]?.GetValue<int>() ?? liveSeq;
        if (item["done"]?.GetValue<bool>() == true || text.Length == 0)
        {
            if (liveTail is not null) { RemoveMessage(liveTail.Id); liveTail = null; }
            return;
        }
        liveTail = new RenderMessage("live", "assistant", engineName,
            item["kind"]?.GetValue<string>() == "thinking" ? "thinking" : "text",
            text, null, false, "complete",
            item["done"]?.GetValue<bool>() == true ? "complete" : "incomplete",
            item["truncated"]?.GetValue<bool>() == true ? 1 : 0);
        var index = messages.FindIndex(m => m.Id == "live");
        if (index >= 0) messages[index] = liveTail;
        else messages.Add(liveTail);
        byId["live"] = liveTail;
    }

    private RenderMessage Render(JsonObject item)
    {
        var role = item["role"]?.GetValue<string>() ?? "assistant";
        var kind = item["kind"]?.GetValue<string>() ?? "";
        var tool = item["tool"]?.GetValue<string>();
        var user = role == "user";
        return new RenderMessage(
            item["id"]?.GetValue<string>() ?? "",
            user ? "user" : "assistant",
            user ? "你" : kind == "tool_use" ? (tool ?? "工具") : engineName,
            kind is "tool_use" or "tool_result" or "thinking" ? kind : "text",
            item["text"]?.GetValue<string>() ?? "",
            tool,
            item["error"]?.GetValue<bool>() == true,
            "complete", "complete",
            item["truncated"]?.GetValue<bool>() == true ? 1 : 0);
    }

    private void RemoveMessage(string id)
    {
        var index = messages.FindIndex(m => m.Id == id);
        if (index >= 0) messages.RemoveAt(index);
        byId.Remove(id);
        pending.RemoveAll(p => p.Id == id);
    }

    // MARK: - Long-poll loop (same after+wait+liveSeq contract the phone uses).

    private async Task PollLoopAsync()
    {
        var first = true;
        while (!closed.IsCancellationRequested)
        {
            try
            {
                var args = new JsonObject();
                if (!first)
                {
                    args["after"] = lastId.ToString();
                    args["wait"] = 5;
                    args["liveSeq"] = liveSeq;
                }
                args["sessionId"] = sessionId;
                var reply = await LinkProtocol.CallAsync(
                    new("agentSessionTranscript", agentKey, args), closed.Token);
                if (!reply.Ok) throw new IOException(reply.Error ?? "读取失败");
                ApplyPage(reply.Data);
                first = false;
            }
            catch (Exception error)
            {
                if (closed.IsCancellationRequested) return;
                status.Foreground = (Brush)Resources["LinkWarn"];
                if (error.Message is "SESSION_NOT_FOUND" or "INVALID_REQUEST")
                {
                    // Terminal: the session left the project or vanished —
                    // further polls would only repeat the same 404.
                    status.Text = "会话不可用：" + Friendly(error.Message);
                    return;
                }
                // Transient pipe/bridge failures shouldn't kill the window —
                // show and retry on the next cycle.
                status.Text = $"同步中断：{error.Message}（重试中…）";
                try { await Task.Delay(2500, closed.Token); } catch { return; }
            }
        }
    }

    /// Upward pagination: `before=N` reads the rows just above the first
    /// displayed numeric id (the bridge's cursor IS that first id). Older
    /// pages prepend — echoes and the live tail sit at the tail end and are
    /// untouched. When the response stops carrying `before` we've hit row 1.
    private async Task LoadEarlierAsync()
    {
        if (earlierCursor is not { } cursor || paging || closed.IsCancellationRequested) return;
        paging = true;
        earlierButton.IsEnabled = false;
        try
        {
            var reply = await LinkProtocol.CallAsync(new("agentSessionTranscript", agentKey,
                new JsonObject { ["sessionId"] = sessionId, ["before"] = cursor }), closed.Token);
            if (!reply.Ok) throw new IOException(reply.Error ?? "读取失败");
            if (reply.Data is not JsonObject page) return;
            var older = (page["items"] as JsonArray)?.OfType<JsonObject>()
                .Where(i => long.TryParse(i["id"]?.GetValue<string>(), out _))
                .Select(Render)
                .Where(m => !byId.ContainsKey(m.Id))
                .ToList();
            if (older is { Count: > 0 })
            {
                messages.InsertRange(0, older);
                foreach (var m in older) byId[m.Id] = m;
            }
            earlierCursor = page["before"]?.GetValue<string>();
            earlierButton.Visibility = earlierCursor is null ? Visibility.Collapsed : Visibility.Visible;
            _ = ApplyAsync();
        }
        catch (Exception error)
        {
            if (!closed.IsCancellationRequested)
            {
                status.Text = "加载更早记录失败：" + error.Message;
                status.Foreground = (Brush)Resources["LinkWarn"];
            }
        }
        finally { paging = false; earlierButton.IsEnabled = true; }
    }

    // MARK: - Composer — phone-parity shared-session send.

    private async Task SendAsync()
    {
        var text = input.Text.Trim();
        if (text.Length == 0 || sending || closed.IsCancellationRequested) return;
        sending = true;
        send.IsEnabled = false;
        input.IsEnabled = false;
        var echoId = "echo-" + Guid.NewGuid().ToString("N")[..8];
        var echo = new RenderMessage(echoId, "user", "你 · 发送中", "text",
            text, null, false, "complete", "complete", 0);
        // Echo lands before the live tail so the streaming row stays last.
        var liveIndex = messages.FindIndex(m => m.Id == "live");
        if (liveIndex >= 0) messages.Insert(liveIndex, echo); else messages.Add(echo);
        byId[echoId] = echo;
        pending.Add((text, echoId));
        _ = ApplyAsync();
        try
        {
            var reply = await LinkProtocol.CallAsync(new("agentSessionSend", agentKey,
                new JsonObject
                {
                    ["sessionId"] = sessionId,
                    ["text"] = text,
                    ["requestKey"] = "link-" + Guid.NewGuid().ToString("N"),
                }), closed.Token);
            if (!reply.Ok) throw new IOException(reply.Error ?? "发送失败");
            input.Clear();
            if (byId.TryGetValue(echoId, out var sent))
            {
                var fixed_ = sent with { SourceLabel = "你" };
                var idx = messages.FindIndex(m => m.Id == echoId);
                if (idx >= 0) messages[idx] = fixed_;
                byId[echoId] = fixed_;
                _ = ApplyAsync();
            }
            status.Text = "";
        }
        catch (Exception error)
        {
            if (!closed.IsCancellationRequested)
            {
                RemoveMessage(echoId);
                _ = ApplyAsync();
                input.Text = text;
                input.CaretIndex = text.Length;
                status.Text = "发送失败：" + Friendly(error.Message);
                status.Foreground = (Brush)Resources["LinkWarn"];
            }
        }
        finally
        {
            sending = false;
            send.IsEnabled = true;
            input.IsEnabled = true;
            input.Focus();
        }
    }

    private static string Friendly(string code) => code switch
    {
        "SHARED_SESSION_BUSY" or "TASK_BUSY" => "会话正忙，请稍后重试",
        "ADOPT_SESSION_NOT_FOUND" or "SESSION_NOT_FOUND" => "会话已失效，请重新打开",
        "SHARED_SESSION_UNSUPPORTED" => "该引擎不支持共享会话",
        _ => code,
    };
}
