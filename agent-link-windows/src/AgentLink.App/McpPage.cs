using System.Diagnostics;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;

namespace AgentLink;

public partial class MainWindow
{
    private void RenderMcpInfo()
    {
        var body = SetPage("MCP 连接", "Xagt Link 提供的 MCP 功能");
        var icon = "M2,2 H7 V7 H2 Z M9,9 H14 V14 H9 Z M7,4 H12 V9";
        var query = new StackPanel();
        body.Children.Add(query);
        async Task Refresh(JsonObject? change = null)
        {
            query.IsEnabled = false;
            try
            {
                var reply = await LinkProtocol.CallAsync(new(change is null ? "linkQuerySettings" : "changeLinkQuery", Args: change));
                if (!reply.Ok || reply.Data is not JsonObject state) throw new InvalidOperationException();
                if (state["guide"]?.GetValue<string>() is { } guide)
                {
                    Process.Start(new ProcessStartInfo("explorer.exe") { Arguments = $"/select,\"{guide}\"", UseShellExecute = false });
                    return;
                }
                query.Children.Clear();
                var enabled = state["enabled"]?.GetValue<bool>() == true;
                var disabled = state["disabled"] as JsonArray;
                void Toggle(string? family, string name, string detail, bool value)
                {
                    var check = new CheckBox { Content = "启用", IsChecked = value, VerticalAlignment = VerticalAlignment.Center };
                    check.Click += async (_, _) =>
                    {
                        var change = new JsonObject { ["enabled"] = check.IsChecked == true };
                        if (family != null) change["agent"] = family;
                        await Refresh(change);
                    };
                    query.Children.Add(SettingsRow(name, detail, LibraryGlyph(icon, "LinkLibraryAccent", 19), check));
                }
                Toggle(null, "跨机查询", "同账号电脑可互查会话和文件名。单项开关控制本机对应入口。", enabled);
                if (enabled)
                {
                    if (state["inbox"]?.GetValue<string>() is { } path)
                    {
                        var files = new CheckBox { Content = "启用", IsChecked = state["filesEnabled"]?.GetValue<bool>() == true,
                            VerticalAlignment = VerticalAlignment.Center };
                        files.Click += async (_, _) => await Refresh(new JsonObject { ["filesEnabled"] = files.IsChecked == true });
                        query.Children.Add(SettingsRow("允许同账号电脑收发文件",
                            "开启后，其他已开启收发的电脑可按路径取走本机文件和目录，也可直接发来文件。两端都要开启。发起端需重新生成接入说明并重启 MCP。",
                            LibraryGlyph(icon, "LinkLibraryAccent", 19), files));
                        var controls = new StackPanel { Orientation = Orientation.Horizontal };
                        controls.Children.Add(Action("选择…", () =>
                        {
                            var picker = new Microsoft.Win32.OpenFolderDialog { Title = "选择本机收件目录" };
                            if (picker.ShowDialog(this) == true)
                                _ = Refresh(new JsonObject { ["inbox"] = picker.FolderName });
                        }));
                        controls.Children.Add(Action("恢复默认", () => _ = Refresh(new JsonObject { ["inbox"] = "" })));
                        query.Children.Add(SettingsRow("收件目录", path, LibraryGlyph(icon, "LinkLibraryAccent", 19), controls));
                    }
                    foreach (var (id, title) in new[] { ("codex", "Codex"), ("claude", "Claude"), ("grok", "Grok Build") })
                    {
                        var record = state["status"]?[id];
                        var time = record?["queriedAt"] ?? record?["connectedAt"];
                        var action = record?["queriedAt"] is null ? "最近连接" : "最近查询";
                        var detail = DateTimeOffset.TryParse(time?.ToString(), out var at)
                            ? $"{record?["client"]}  {action} {at.LocalDateTime:g}" : "尚未收到连接";
                        Toggle(id, title, detail, disabled?.Any(x => x?.ToString() == id) != true);
                    }
                    query.Children.Add(Action("生成接入说明和插件", () => _ = Refresh(new JsonObject { ["install"] = true })));
                }
                query.Children.Add(Action("刷新接入状态", () => _ = Refresh()));
            }
            catch (Exception)
            {
                query.Children.Clear();
                query.Children.Add(Action("请检查收件目录和 Link 登录状态，点击重试", () => _ = Refresh()));
            }
            finally { query.IsEnabled = true; }
        }
        _ = Refresh();
        void Add(string title, string detail)
        {
            var item = SettingsRow(title, detail, LibraryGlyph(icon, "LinkLibraryAccent", 19));
            item.Margin = new Thickness(0, 8, 0, 0);
            body.Children.Add(item);
        }
        Add("跨设备协作 · xagt-collab-mcp", "查看授权范围内的电脑、Agent 和会话，了解任务进度。");
        Add("会话检索与资料读取", "搜索和阅读已授权的会话历史，查找任务相关资料。");
        Add("指定会话续聊", "仅在单独允许续聊时，向指定的 Agent 会话发送后续消息。");
        Add("ChatGPT 只读接入", "让 ChatGPT 查阅指定的本机或远端会话，不授予操作电脑的权限。");
    }
}
