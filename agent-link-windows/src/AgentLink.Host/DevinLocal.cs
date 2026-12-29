using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

internal sealed class DevinLocal(string workDir, CancellationToken shutdown, Func<string?>? locate = null)
{
    internal sealed record Operation(string Id, string State, string Message, string? Reply = null);

    private readonly object gate = new();
    private Operation? current;
    private Task running = Task.CompletedTask;

    internal Operation? Status()
    {
        lock (gate) return current;
    }

    internal Task DrainAsync()
    {
        lock (gate) return running;
    }

    internal Operation Authorize() => Start(TimeSpan.FromMinutes(4), async (bin, id, ct) =>
    {
        using var acp = new Acp(bin, workDir, "in-process");
        var hello = await acp.InitializeAsync(ct);
        var methods = hello["authMethods"] as JsonArray;
        if (methods?.Any(item => item?["id"]?.GetValue<string>() == "devin-browser"
            && item["type"]?.GetValue<string>() is null or "agent") != true)
            return new(id, "UNSUPPORTED", "此 Devin 版本未提供浏览器授权。");
        await acp.CallAsync("authenticate", new { methodId = "devin-browser" }, ct);
        var status = await ReadStatusAsync(bin, "auth", "in-process", ct);
        if (status.Contains("Not logged in.", StringComparison.OrdinalIgnoreCase))
            return new(id, "AUTH_REQUIRED", "Devin 尚未确认本机登录，请检查浏览器授权结果。");
        return new(id, "AUTHORIZED", "Devin 已授权，可以发送消息。");
    });

    internal Operation Send(string sessionId, string cwd, string content) =>
        Start(TimeSpan.FromMinutes(10), async (bin, id, ct) =>
        {
            var auth = await ReadStatusAsync(bin, "auth", "in-process", ct);
            if (auth.Contains("Not logged in.", StringComparison.OrdinalIgnoreCase))
                return new(id, "AUTH_REQUIRED", LoginRequired);
            // Join a daemon already available to Desktop. Avoid creating a
            // competing daemon just to hold a session on an in-process setup.
            var daemon = await ReadStatusAsync(bin, "daemon", "daemon", ct);
            var mode = daemon.Contains(" running (pid ", StringComparison.Ordinal) ? "daemon" : "in-process";
            using var acp = new Acp(bin, cwd, mode);
            var hello = await acp.InitializeAsync(ct);
            if (hello["agentCapabilities"]?["loadSession"]?.GetValue<bool>() != true)
                return new(id, "UNSUPPORTED", "此 Devin 版本不支持接续已有会话。");
            using (var loadDeadline = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                loadDeadline.CancelAfter(TimeSpan.FromSeconds(30));
                await acp.CallAsync("session/load", new { sessionId, cwd, mcpServers = Array.Empty<object>() }, loadDeadline.Token);
            }
            var reply = new StringBuilder();
            try
            {
                var turn = await acp.CallAsync("session/prompt", new
                {
                    sessionId,
                    prompt = new[] { new { type = "text", text = content } },
                }, ct, update =>
                {
                    if (update?["sessionId"]?.GetValue<string>() == sessionId
                        && update["update"] is JsonObject item
                        && item["sessionUpdate"]?.GetValue<string>() == "agent_message_chunk"
                        && item["content"]?["type"]?.GetValue<string>() == "text"
                        && item["content"]?["text"]?.GetValue<string>() is { } text)
                        reply.Append(text.AsSpan(0, Math.Min(text.Length, 12_000 - reply.Length)));
                });
                var stopped = turn["stopReason"]?.GetValue<string>();
                return stopped == "end_turn"
                    ? new(id, "COMPLETED", "Devin 已在原会话完成这一轮。", reply.ToString())
                    : new(id, "TURN_STOPPED", "Devin 已结束这一轮，请查看原会话。", reply.ToString());
            }
            catch (AcpError error) when (error.State != "ACP_ERROR") { throw; }
            catch (Exception error) when (error is IOException or OperationCanceledException or JsonException or InvalidOperationException)
            {
                // The request was attempted. Retrying could send the same turn twice.
                return new(id, "DELIVERY_UNKNOWN", "发送结果暂时无法确认。请先检查原会话，再决定是否重发。");
            }
        });

    private Operation Start(TimeSpan limit, Func<string, string, CancellationToken, Task<Operation>> run)
    {
        lock (gate)
        {
            if (current?.State == "RUNNING") throw new IOException("已有 Devin 操作正在进行。");
            var bin = (locate ?? FindExecutable)() ?? throw new IOException("未找到 Devin Desktop 的运行时。请先安装或更新 Devin Desktop。");
            var started = new Operation(Guid.NewGuid().ToString("N"), "RUNNING", "等待 Devin 响应…");
            current = started;
            running = Task.Run(async () =>
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(shutdown);
                timeout.CancelAfter(limit);
                Operation result;
                try
                {
                    timeout.Token.ThrowIfCancellationRequested();
                    result = await run(bin, started.Id, timeout.Token);
                }
                catch (AcpError error) { result = new(started.Id, error.State, error.Message); }
                catch (OperationCanceledException) { result = new(started.Id, "TIMEOUT", "Devin 操作超时。请检查浏览器或原会话后重试。"); }
                catch (Exception error) when (error is IOException or Win32Exception or JsonException or InvalidOperationException)
                { result = new(started.Id, "UNAVAILABLE", "Devin 运行时暂不可用。请检查安装后重试。"); }
                lock (gate) current = result;
            });
            return started;
        }
    }

    internal static string? FindExecutable()
    {
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var programs = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        foreach (var app in new[] { Path.Combine(local, "Programs", "Devin"), Path.Combine(programs, "Devin") })
        {
            var bin = Path.Combine(app, "resources", "app", "extensions", "windsurf", "devin", "bin", "devin.exe");
            if (File.Exists(bin)) return bin;
        }
        return null;
    }

    private const string LoginRequired = "请先点击「连接 Devin」并在浏览器完成授权。";

    private async Task<string> ReadStatusAsync(string bin, string command, string mode, CancellationToken ct)
    {
        var info = LinkHost.ProcessInfo(bin, workDir);
        info.ArgumentList.Add(command);
        info.ArgumentList.Add("status");
        info.ArgumentList.Add("--process-model");
        info.ArgumentList.Add(mode);
        using var proc = Process.Start(info) ?? throw new IOException("Devin did not start.");
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(4));
        _ = proc.StandardError.BaseStream.CopyToAsync(Stream.Null);
        try
        {
            var output = await proc.StandardOutput.ReadToEndAsync(deadline.Token);
            await proc.WaitForExitAsync(deadline.Token);
            return proc.ExitCode == 0 ? output : "";
        }
        finally { Terminate(proc); }
    }

    private static void Terminate(Process process)
    {
        try { if (!process.HasExited) process.Kill(); }
        catch (Exception error) when (error is InvalidOperationException or Win32Exception) { }
    }

    private sealed class AcpError(JsonNode error) : IOException(FriendlyError(error))
    {
        internal string State { get; } = ErrorState(error);

        private static string ErrorState(JsonNode error)
        {
            var data = error["data"] as JsonObject;
            var code = error["code"]?.GetValue<int>();
            var kind = data?["cognition.ai/errorKind"]?.GetValue<string>();
            var message = error["message"]?.GetValue<string>() ?? "";
            if (kind == "session_locked" || code == -32015) return "SESSION_LOCKED";
            if (code == -32000 && (message.Contains("log in", StringComparison.OrdinalIgnoreCase)
                || message.Contains("authentication required", StringComparison.OrdinalIgnoreCase)
                || message.Contains("not authenticated", StringComparison.OrdinalIgnoreCase))) return "AUTH_REQUIRED";
            return "ACP_ERROR";
        }

        private static string FriendlyError(JsonNode error) => ErrorState(error) switch
        {
            "SESSION_LOCKED" => "Devin 报告原会话仍由另一进程占用。消息未发送。",
            "AUTH_REQUIRED" => LoginRequired,
            _ => "Devin 拒绝了这次操作。请检查授权或原会话状态。",
        };
    }

    private sealed class Acp : IDisposable
    {
        private readonly Process process;
        private int requestId;

        internal Acp(string bin, string cwd, string mode)
        {
            var info = LinkHost.ProcessInfo(bin, cwd);
            info.StandardInputEncoding = new UTF8Encoding(false);
            info.StandardOutputEncoding = Encoding.UTF8;
            foreach (var name in new[] { "PATH", "PATHEXT", "ComSpec" })
                if (Environment.GetEnvironmentVariable(name) is { } value) info.Environment[name] = value;
            info.ArgumentList.Add("acp");
            info.ArgumentList.Add("--process-model");
            info.ArgumentList.Add(mode);
            process = Process.Start(info) ?? throw new IOException("Devin ACP did not start.");
            _ = process.StandardError.BaseStream.CopyToAsync(Stream.Null);
        }

        internal async Task<JsonNode> InitializeAsync(CancellationToken ct)
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(TimeSpan.FromSeconds(10));
            var result = await CallAsync("initialize", new
            {
                protocolVersion = 1, clientCapabilities = new JsonObject(),
                clientInfo = new { name = "xagt-link", version = "1" },
            }, deadline.Token);
            if (result["protocolVersion"]?.GetValue<int>() != 1) throw new IOException("Unsupported ACP version.");
            return result;
        }

        internal async Task<JsonNode> CallAsync(string method, object args, CancellationToken ct,
            Action<JsonNode?>? onUpdate = null)
        {
            var id = ++requestId;
            await WriteAsync(new { jsonrpc = "2.0", id, method, @params = args }, ct);
            while (await process.StandardOutput.ReadLineAsync(ct) is { } line)
            {
                var message = JsonNode.Parse(line) as JsonObject ?? throw new IOException("Invalid ACP response.");
                if (message["method"]?.GetValue<string>() is { } fromAgent)
                {
                    if (message["id"] is { } request)
                    {
                        if (fromAgent == "session/request_permission")
                            await WriteAsync(new { jsonrpc = "2.0", id = request, result = new { outcome = new { outcome = "cancelled" } } }, ct);
                        else
                            await WriteAsync(new { jsonrpc = "2.0", id = request, error = new { code = -32601, message = "Method not supported" } }, ct);
                    }
                    else if (fromAgent == "session/update") onUpdate?.Invoke(message["params"]);
                }
                else if (message["id"] is JsonValue value && value.TryGetValue<int>(out var responseId) && responseId == id)
                {
                    if (message["error"] is JsonObject error) throw new AcpError(error);
                    return message["result"] ?? throw new IOException("ACP response missing result.");
                }
            }
            throw new IOException("Devin ACP process exited.");
        }

        private async Task WriteAsync(object frame, CancellationToken ct)
        {
            await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(frame).AsMemory(), ct);
            await process.StandardInput.FlushAsync(ct);
        }

        public void Dispose()
        {
            // Only dispose our ACP client. The vendor daemon belongs to its users.
            Terminate(process);
            process.Dispose();
        }
    }
}
