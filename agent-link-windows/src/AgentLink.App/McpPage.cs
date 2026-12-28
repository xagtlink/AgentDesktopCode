using System.Windows;

namespace AgentLink;

public partial class MainWindow
{
    private void RenderMcpInfo()
    {
        var body = SetPage("MCP 连接", "Xagt Link 提供的 MCP 功能");
        var icon = "M2,2 H7 V7 H2 Z M9,9 H14 V14 H9 Z M7,4 H12 V9";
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
