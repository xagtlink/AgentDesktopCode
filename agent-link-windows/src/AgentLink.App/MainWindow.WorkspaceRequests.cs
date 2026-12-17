using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;

namespace AgentLink;

public partial class MainWindow
{
    private async Task ShowWorkspaceRequestsAsync()
    {
        JsonNode? data;
        try
        {
            var reply = await LinkProtocol.CallAsync(new("phoneWorkspaceRequests"));
            data = reply.Ok ? reply.Data : null;
        }
        catch (Exception error) when (IsUnavailable(error)) { data = null; }
        if (data == null)
        {
            MessageBox.Show(this, "无法读取手机申请，请检查电脑连接后重试。");
            return;
        }
        var list = new StackPanel { Margin = new Thickness(20) };
        var dialog = new Window
        {
            Owner = this, WindowStartupLocation = WindowStartupLocation.CenterOwner,
            Title = "手机目录和 Bot 工作区申请", Width = 610, Height = 510,
            Content = new ScrollViewer { Content = list, VerticalScrollBarVisibility = ScrollBarVisibility.Auto }
        };
        LinkTheme.Apply(dialog.Resources);
        var phones = data["phones"]!.AsArray().ToDictionary(p => (string)p!["id"]!, p => (string?)p!["label"]);
        void ShowDetails(string device, string detail)
        {
            var id = device[..Math.Min(8, device.Length)];
            list.Children.Add(SectionLabel($"{phones.GetValueOrDefault(device) ?? "手机"} · {id}"));
            list.Children.Add(new TextBlock { Text = detail, TextWrapping = TextWrapping.Wrap, Margin = new(0, 5, 0, 8) });
        }
        async void Decide(string device, string id, bool allow, bool bot = false, JsonNode? project = null, bool revoke = false)
        {
            if (scopeBusy) return;
            dialog.Close();
            var args = new JsonObject
            {
                ["id"] = id, ["allow"] = allow, ["bot"] = bot,
                ["project"] = project?.DeepClone(), ["revoke"] = revoke
            };
            await SetScopeAsync(new("decidePhoneWorkspace", device, args));
        }

        foreach (var device in phones.Keys)
        {
            ShowDetails(device,"授权后，此手机可在指定目录下搜索、添加工作区和执行读写任务。");
            if (data["roots"]?[device] is JsonArray roots)
            {
                foreach (var root in roots.OfType<JsonObject>())
                {
                    var path = (string)root["path"]!;
                    list.Children.Add(new TextBlock { Text = path, TextWrapping = TextWrapping.Wrap });
                    list.Children.Add(LibraryButton("移除目录授权", async () => {
                        dialog.Close();
                        await SetScopeAsync(new("setPhoneDirectory",device,new JsonObject { ["path"]=path, ["remove"]=true }));
                    }));
                }
            }
            var codex = new CheckBox { Content="Codex CLI", IsChecked=true };
            var claude = new CheckBox { Content="Claude CLI" };
            var browseOnly = new CheckBox { Content="仅浏览目录，不允许添加工作区" };
            var create = new CheckBox { Content="允许新建子目录" };
            var exclude = new TextBox { ToolTip="排除目录名，英文逗号分隔" };
            list.Children.Add(codex);
            list.Children.Add(claude);
            var codexDesktop = new CheckBox { Content="Codex Desktop" };
            var claudeDesktop = new CheckBox { Content="Claude Desktop" };
            list.Children.Add(codexDesktop);
            list.Children.Add(claudeDesktop);
            list.Children.Add(browseOnly);
            list.Children.Add(create);
            list.Children.Add(SectionLabel("排除目录名，英文逗号分隔"));
            list.Children.Add(exclude);
            async void AddRoot(bool system)
            {
                var picker = new Microsoft.Win32.OpenFolderDialog();
                if (!system && picker.ShowDialog(dialog) != true) return;
                var engines = new JsonArray();
                if (codex.IsChecked==true) engines.Add("codex");
                if (claude.IsChecked==true) engines.Add("claude");
                if (codexDesktop.IsChecked==true) engines.Add("codex-desktop");
                if (claudeDesktop.IsChecked==true) engines.Add("claude-desktop");
                if (engines.Count==0 && browseOnly.IsChecked!=true) return;
                dialog.Close();
                await SetScopeAsync(new("setPhoneDirectory",device,new JsonObject {
                    ["system"]=system, ["path"]=system?"":picker.FolderName, ["engines"]=engines,
                    ["browseOnly"]=browseOnly.IsChecked==true, ["create"]=create.IsChecked==true, ["exclude"]=exclude.Text
                }));
            }
            list.Children.Add(LibraryButton("授权顶层目录…",()=>AddRoot(false)));
            list.Children.Add(LibraryButton("添加默认工作区",()=>AddRoot(true)));
        }

        foreach (var item in data["directories"]!.AsArray().OfType<JsonObject>())
        {
            if ((bool?)item["delegated"] == true) continue;
            var device = (string)item["device"]!;
            var id = (string)item["id"]!;
            var request = item["request"]!;
            var action = (string?)request["operation"] == "remove" ? "移出" : "授权";
            var paths = string.Join("\n", request["paths"]!.AsArray());
            var engines = string.Join(", ", request["engines"]!.AsArray());
            ShowDetails(device, $"{action} · {request["name"]} · {engines}\n{paths}");
            var buttons = new StackPanel { Orientation = Orientation.Horizontal };
            buttons.Children.Add(LibraryButton("确认" + action, () => Decide(device, id, true)));
            buttons.Children.Add(LibraryButton("拒绝", () => Decide(device, id, false)));
            list.Children.Add(buttons);
        }
        if (data["bot"] is JsonObject bot)
        {
            foreach (var item in bot["requests"]!.AsArray().OfType<JsonObject>())
            {
                var device = (string)item["deviceId"]!;
                var id = (string)item["requestId"]!;
                ShowDetails(device, "申请 Bot 工作区 · 请选择允许此手机使用的 Codex 项目");
                var picker = new ComboBox { DisplayMemberPath = "Content", Margin = new(0, 0, 0, 6) };
                foreach (var project in bot["projects"]!.AsArray().OfType<JsonObject>())
                    picker.Items.Add(new ComboBoxItem { Content = (string?)project["path"], Tag = project });
                list.Children.Add(picker);
                var approve = LibraryButton("允许使用所选项目", () =>
                {
                    if (picker.SelectedItem is ComboBoxItem { Tag: JsonNode project })
                        Decide(device, id, true, true, project);
                });
                approve.IsEnabled = false;
                picker.SelectionChanged += (_, _) => approve.IsEnabled = picker.SelectedIndex >= 0;
                if (picker.Items.Count == 0) list.Children.Add(SectionLabel("请先在本机启用 Codex 工作区。"));
                list.Children.Add(approve);
                list.Children.Add(LibraryButton("拒绝 Bot 申请", () => Decide(device, id, false, true)));
            }
        }
        else list.Children.Add(SectionLabel("暂时无法读取 Bot 工作区申请，请稍后重试。"));
        if (list.Children.Count == 0) list.Children.Add(SectionLabel("暂无待处理申请"));
        foreach (var group in data["groups"]!.AsArray().OfType<JsonObject>())
        {
            var device = (string)group["device"]!;
            var key = (string)group["groupId"]!;
            var state = group["grants"]!.AsArray().Count == 0 ? "等待 Worker 就绪" : "已批准";
            ShowDetails(device, $"{state} · {group["name"]} · {string.Join(", ", group["engines"]!.AsArray())}\n" +
                string.Join("\n", group["paths"]!.AsArray()));
            list.Children.Add(LibraryButton("撤回此项授权", () => Decide(device, key, false, revoke: true)));
        }
        dialog.ShowDialog();
    }
}
