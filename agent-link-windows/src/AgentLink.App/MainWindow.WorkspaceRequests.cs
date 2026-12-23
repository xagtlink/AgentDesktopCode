using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;

namespace AgentLink;

internal static class DirectoryAccessRequests
{
    private static string[] devices = [];

    internal static string[] Devices => devices;

    internal static bool Contains(string device) =>
        devices.Contains(device, StringComparer.Ordinal);

    internal static void Set(IEnumerable<string> next)
    {
        var values = next.Where(value => !string.IsNullOrWhiteSpace(value))
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();
        if (values.SequenceEqual(devices, StringComparer.Ordinal)) return;
        devices = values;
        Changed?.Invoke();
    }

    internal static void Remove(string device)
    {
        if (!Contains(device)) return;
        devices = devices.Where(value => value != device).ToArray();
        Changed?.Invoke();
    }

    internal static event Action? Changed;
}

public partial class MainWindow
{
    internal async Task ShowWorkspaceRequestsAsync()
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
        var accessRequests = data["accessRequests"]?.Deserialize<string[]>(LinkProtocol.Json) ?? [];
        DirectoryAccessRequests.Set(accessRequests);
        void ShowDetails(string device, string detail)
        {
            var id = device[..Math.Min(8, device.Length)];
            list.Children.Add(SectionLabel($"{phones.GetValueOrDefault(device) ?? "手机"} · {id}"));
            list.Children.Add(new TextBlock { Text = detail, TextWrapping = TextWrapping.Wrap, Margin = new(0, 5, 0, 8) });
        }
        if (accessRequests.Length > 0)
        {
            list.Children.Add(SectionLabel("手机目录访问申请"));
            foreach (var device in accessRequests)
            {
                var row = new DockPanel { Margin = new(0, 3, 0, 3) };
                var ack = LibraryButton("确认并设置目录", async () =>
                {
                    dialog.Close();
                    await AcknowledgeDirectoryAsync(device);
                    await ShowWorkspaceRequestsAsync();
                });
                DockPanel.SetDock(ack, Dock.Right);
                row.Children.Add(ack);
                var id = device[..Math.Min(8, device.Length)];
                var label = new TextBlock
                {
                    Text = $"{phones.GetValueOrDefault(device) ?? "手机"} · {id} · 申请目录授权",
                    VerticalAlignment = VerticalAlignment.Center, TextWrapping = TextWrapping.Wrap,
                    Margin = new(0, 0, 8, 0),
                };
                label.SetResourceReference(TextBlock.ForegroundProperty, "LinkWarn");
                row.Children.Add(label);
                list.Children.Add(row);
            }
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
            ShowDetails(device,"手机可以浏览和搜索以下目录；查询目录本身不授予 Agent 文件读写权限。授权后可在指定目录下添加工作区并执行任务。");
            if (data["roots"]?[device] is JsonArray roots)
            {
                foreach (var root in roots.OfType<JsonObject>())
                {
                    var path = (string)root["path"]!;
                    var status = (bool?)root["queryOnly"] == true ? " · 仅查询目录"
                        : (bool?)root["browseOnly"] == true ? " · 仅浏览目录" : "";
                    list.Children.Add(new TextBlock { Text = path + status, TextWrapping = TextWrapping.Wrap });
                    var label = new TextBox { Text = (string?)root["remark"] ?? "", ToolTip = "显示备注", MaxLength = 60 };
                    list.Children.Add(label);
                    list.Children.Add(LibraryButton("保存显示备注", async () => {
                        dialog.Close();
                        await SetScopeAsync(new("setPhoneDirectory",device,new JsonObject { ["path"]=path, ["rename"]=true, ["remark"]=label.Text }));
                    }));
                    if ((bool?)root["system"] == true) { list.Children.Add(SectionLabel("默认工作区 · 不可移除")); continue; }
                    list.Children.Add(LibraryButton("移除目录授权", async () => {
                        dialog.Close();
                        await SetScopeAsync(new("setPhoneDirectory",device,new JsonObject { ["path"]=path, ["remove"]=true }));
                    }));
                }
            }
            var choices = new List<(string Engine, CheckBox Box)>();
            foreach (var engine in EngineCatalog.DirectoryEngines(managed))
            {
                var check = new CheckBox
                {
                    Content = EngineCatalog.Name(engine),
                    IsChecked = engine is "codex" or "claude",
                    ToolTip = engine,
                };
                choices.Add((engine, check));
                list.Children.Add(check);
            }
            var queryOnly = new CheckBox { Content="仅用于目录查询，不授予 Agent 文件读写权限" };
            var browseOnly = new CheckBox { Content="仅浏览目录，不允许添加工作区" };
            var create = new CheckBox { Content="允许新建子目录" };
            var exclude = new TextBox { ToolTip="排除目录名，英文逗号分隔" };
            list.Children.Add(queryOnly);
            list.Children.Add(browseOnly);
            list.Children.Add(create);
            list.Children.Add(SectionLabel("排除目录名，英文逗号分隔"));
            list.Children.Add(exclude);
            async void AddRoot()
            {
                var picker = new Microsoft.Win32.OpenFolderDialog();
                if (picker.ShowDialog(dialog) != true) return;
                var engines = new JsonArray();
                foreach (var (engine, check) in choices)
                    if (check.IsChecked == true) engines.Add(engine);
                if (engines.Count==0 && browseOnly.IsChecked!=true && queryOnly.IsChecked!=true) return;
                dialog.Close();
                await SetScopeAsync(new("setPhoneDirectory",device,new JsonObject {
                    ["path"]=picker.FolderName, ["engines"]=engines, ["queryOnly"]=queryOnly.IsChecked==true,
                    ["browseOnly"]=browseOnly.IsChecked==true, ["create"]=create.IsChecked==true, ["exclude"]=exclude.Text
                }));
            }
            list.Children.Add(LibraryButton("添加授权目录…",AddRoot));
        }

        if (data["bot"] is JsonObject bot)
        {
            foreach (var item in bot["requests"]!.AsArray().OfType<JsonObject>())
            {
                var device = (string)item["deviceId"]!;
                var id = (string)item["requestId"]!;
                var requestLabel = ToText(item["label"]);
                ShowDetails(device, (string.IsNullOrWhiteSpace(requestLabel) ? "手机" : $"「{requestLabel}」") +
                    "申请使用 Bot 主控工作区。请选择允许此手机使用的 Agent 工作区。");
                var picker = new ComboBox { DisplayMemberPath = "Content", Margin = new(0, 0, 0, 6) };
                foreach (var project in bot["projects"]!.AsArray().OfType<JsonObject>())
                {
                    var engine = ToText(project["engineId"]) ?? "未知 Agent";
                    var path = ToText(project["path"]) ?? "";
                    picker.Items.Add(new ComboBoxItem { Content = $"{engine} · {path}", Tag = project });
                }
                list.Children.Add(picker);
                var approve = LibraryButton("允许使用所选项目", () =>
                {
                    if (picker.SelectedItem is ComboBoxItem { Tag: JsonNode project })
                        Decide(device, id, true, true, project);
                });
                approve.IsEnabled = false;
                picker.SelectionChanged += (_, _) => approve.IsEnabled = picker.SelectedIndex >= 0;
                if (picker.Items.Count == 0) list.Children.Add(SectionLabel("请先为支持主控的 Agent 添加工作区。"));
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
            var organized = (string?)group["operation"] == "organize";
            var state = organized
                ? ((bool?)group["preparedReady"] == true ? "项目已同步" : "等待项目同步")
                : group["grants"]!.AsArray().Count == 0 ? "等待 Worker 就绪" : "已批准";
            var paths = group["paths"]!.AsArray().Select(item => {
                var path = (string)item!;
                if (!organized || group["prepared"]?[path] is not JsonArray prepared || prepared.Count == 0) return path;
                return $"{path} · {string.Join(", ", prepared)}";
            });
            var engineText = organized ? "" : " · " + string.Join(", ", group["engines"]!.AsArray());
            ShowDetails(device, $"{state} · {group["name"]}{engineText}\n" + string.Join("\n", paths));
            if (key == "dir:system-default") continue;
            list.Children.Add(LibraryButton("撤回此项授权", () => Decide(device, key, false, revoke: true)));
        }
        dialog.ShowDialog();
    }

    internal static async Task<bool> AcknowledgeDirectoryAsync(string device)
    {
        try
        {
            var reply = await LinkProtocol.CallAsync(new("acknowledgePhoneDirectory", device,
                new JsonObject { ["device"] = device }));
            if (!reply.Ok) return false;
            DirectoryAccessRequests.Remove(device);
            return true;
        }
        catch (Exception error) when (IsUnavailable(error)) { return false; }
    }
}
