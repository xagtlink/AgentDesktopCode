using System.ComponentModel;
using System.IO;
using System.Text;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using Microsoft.Win32;

namespace AgentLink;

public partial class MainWindow
{
    private readonly HashSet<string> pendingSessionActions = [];

    private void AddSessionOperations(ContextMenu menu, NativeSession session)
    {
        var unavailable = NativeSessions.CanReadTranscript(session) ? null : "此来源暂时无法读取会话正文";
        AddMenuItem(menu, "交给另一条会话…", () => _ = RunSessionActionAsync(session, SendSessionAsync), unavailable,
            LibraryGlyph("M2,7 L14,2 L10,14 L7,9 Z M7,9 L14,2", "LinkSecondary"));
        AddMenuItem(menu, "分叉并打开…", () => _ = RunSessionActionAsync(session, ForkSessionAsync),
            NativeSessions.CanFork(session) ? null : "此 Agent 暂无可用的原生分叉入口",
            LibraryGlyph("M4,5 A2,2 0 1 1 4,1 A2,2 0 1 1 4,5 M12,5 A2,2 0 1 1 12,1 A2,2 0 1 1 12,5 M8,15 A2,2 0 1 1 8,11 A2,2 0 1 1 8,15 M4,5 V6 Q4,9 8,9 V11 M12,5 V6 Q12,9 8,9", "LinkSecondary"));
        menu.Items.Add(new Separator());
        AddMenuItem(menu, "导出为 Markdown…", () => _ = RunSessionActionAsync(session, ExportSessionAsync), unavailable,
            LibraryGlyph("M4,2 H10 L13,5 V14 H4 Z M10,2 V5 H13 M8.5,6.5 V11.5 M6.5,9.5 L8.5,11.5 L10.5,9.5", "LinkSecondary"));
    }

    private async Task RunSessionActionAsync(NativeSession session, Func<NativeSession, Task> action)
    {
        var id = Identity(session);
        if (!pendingSessionActions.Add(id)) return;
        try { await action(session); }
        catch (Exception error) when (IsUnavailable(error) || error is UnauthorizedAccessException or Win32Exception or InvalidOperationException)
        { ShowError(error is TimeoutException or OperationCanceledException ? "操作结果暂未确认，请到目标 Agent 查看。" : error.Message); }
        finally { pendingSessionActions.Remove(id); }
    }

    private async Task ExportSessionAsync(NativeSession session)
    {
        var name = string.Concat(session.Title.Select(character =>
            Path.GetInvalidFileNameChars().Contains(character) ? '-' : character));
        var file = new SaveFileDialog
        {
            Title = "导出会话为 Markdown", DefaultExt = ".md", Filter = "Markdown (*.md)|*.md",
            FileName = name[..Math.Min(name.Length, 80)].Trim(' ', '.') + ".md",
            AddExtension = true, OverwritePrompt = true,
        };
        if (file.ShowDialog(this) != true) return;
        var markdown = SessionMarkdown(session, await NativeSessions.ReadTranscriptAsync(session));
        var temporary = file.FileName + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            await File.WriteAllTextAsync(temporary, markdown, new UTF8Encoding(false));
            File.Move(temporary, file.FileName, overwrite: true);
        }
        finally { File.Delete(temporary); }
    }

    private sealed record HandoffTarget(NativeSession Session, ManagedAgent Agent, string Label, string Directory);

    private async Task SendSessionAsync(NativeSession source)
    {
        await ReadManagedAsync();
        var candidates = managed.Where(agent => agent.Enabled && agent.Running && agent.Engine is "codex" or "claude").ToArray();
        var targets = (from session in catalog.Current.Sessions
                       where Identity(session) != Identity(source)
                       from agent in candidates
                       where session.Engine == agent.Engine && InProject(session.Directory, agent.Project)
                       select new HandoffTarget(session, agent,
                           NativeSessions.Name(session.Engine) + " · " + (WorkspaceOf(session)?.Name ?? "独立会话") + " · " + session.Title,
                           session.Directory!)).ToArray();
        if (targets.Length == 0)
        {
            ShowError("当前没有可交接的目标会话。请先在配置里启用目标 Codex CLI 或 Claude Code CLI 的工作区。");
            return;
        }

        var layout = new StackPanel { Margin = new(20) };
        var dialog = new Window
        {
            Owner = this, Title = "交给另一条会话", Width = 545, SizeToContent = SizeToContent.Height,
            ShowInTaskbar = false, ResizeMode = ResizeMode.NoResize, WindowStartupLocation = WindowStartupLocation.CenterOwner,
            Content = layout, FontFamily = FontFamily, Background = Background, Foreground = Foreground,
            Resources = Resources,
        };
        var description = Text("将本地可读取的完整对话文本发给你选中的会话。", 13, "LinkSecondary");
        description.TextWrapping = TextWrapping.Wrap;
        description.Margin = new(0, 0, 0, 14);
        layout.Children.Add(description);
        layout.Children.Add(Text("目标会话", 13));
        var target = new ComboBox { Margin = new(0, 5, 0, 0), MaxDropDownHeight = 300 };
        AutomationProperties.SetName(target, "目标会话");
        foreach (var candidate in targets)
        {
            var label = Text(candidate.Label, 13);
            label.TextTrimming = TextTrimming.CharacterEllipsis;
            target.Items.Add(new ComboBoxItem { Content = label, Tag = candidate, ToolTip = candidate.Directory });
        }
        layout.Children.Add(target);
        var path = Text("", 11.5, "LinkSecondary");
        path.TextTrimming = TextTrimming.CharacterEllipsis;
        path.Margin = new(0, 3, 0, 10);
        layout.Children.Add(path);
        layout.Children.Add(Text("任务说明（可选）", 13));
        var instruction = new TextBox
        {
            AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            Height = 85, Margin = new(0, 5, 0, 14), Padding = new(7),
        };
        AutomationProperties.SetName(instruction, "任务说明");
        layout.Children.Add(instruction);
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right };
        var cancel = LibraryButton("取消");
        cancel.IsCancel = true;
        var send = new Button { Content = "发送完整对话", Style = (Style)Resources["PhoneEntry"], IsDefault = true, IsEnabled = false };
        send.Click += (_, _) => dialog.DialogResult = true;
        target.SelectionChanged += (_, _) =>
        {
            var selected = (target.SelectedItem as ComboBoxItem)?.Tag as HandoffTarget;
            path.Text = selected?.Directory ?? "";
            send.IsEnabled = selected is not null;
        };
        buttons.Children.Add(cancel);
        buttons.Children.Add(send);
        layout.Children.Add(buttons);
        if (dialog.ShowDialog() != true || target.SelectedItem is not ComboBoxItem { Tag: HandoffTarget destination }) return;

        var context = SessionMarkdown(source, await NativeSessions.ReadTranscriptAsync(source));
        var task = instruction.Text.Trim();
        var text = (task.Length == 0 ? "请阅读以下交接对话，告诉我你理解的进展和待办。" : "交接任务\n" + task) +
            "\n\n以下为源会话记录。\n\n" + context;
        if (Encoding.UTF8.GetByteCount(text) > 16384)
            throw new IOException("完整对话超过现有交接接口的 16 KiB 上限。可先导出 Markdown，在目标 Agent 中附加文件。");
        var reply = await LinkProtocol.CallAsync(new("agentSessionSend", destination.Agent.Key, new JsonObject
        {
            ["sessionId"] = destination.Session.Id, ["text"] = text, ["requestKey"] = "link-" + Guid.NewGuid().ToString("N"),
        }));
        if (!reply.Ok)
            throw new IOException(reply.Error == "SHARED_SESSION_BUSY" ? "目标会话正在处理任务，请等它完成后再交接。"
                : "交接未被目标 Agent 接受。" + (reply.Error is null ? "" : "\n" + reply.Error));
        MessageBox.Show(this, "交接请求已提交给 " + NativeSessions.Name(destination.Session.Engine) + "。", "Agent Link");
    }

    private static bool InProject(string? directory, string project)
    {
        if (directory is null || !Path.IsPathFullyQualified(project)) return false;
        var root = Path.TrimEndingDirectorySeparator(project);
        return SameWorkspace(directory, root) ||
            directory.StartsWith(Path.EndsInDirectorySeparator(root) ? root : root + Path.DirectorySeparatorChar,
                StringComparison.OrdinalIgnoreCase);
    }

    private static string SessionMarkdown(NativeSession session, NativeMessage[] messages)
    {
        var output = new StringBuilder().Append("# ").AppendLine(session.Title).AppendLine()
            .AppendLine(NativeSessions.Name(session.Engine)).AppendLine();
        foreach (var message in messages)
            output.AppendLine(message.Role == "user" ? "## 用户" : "## Agent")
                .AppendLine().AppendLine(message.Text).AppendLine();
        return output.ToString();
    }

    private async Task ForkSessionAsync(NativeSession session)
    {
        if (MessageBox.Show(this, "在 " + NativeSessions.Name(session.Engine) + " 中分叉并打开「" +
            session.Title + "」？", "分叉并打开", MessageBoxButton.OKCancel, MessageBoxImage.Question) != MessageBoxResult.OK) return;
        if (await NativeSessions.ForkAsync(session, managed) is not { } fork) return;
        RememberOpened(fork);
        await RenderAsync(force: true);
    }
}
