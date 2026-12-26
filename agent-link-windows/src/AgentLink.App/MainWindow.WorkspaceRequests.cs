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
    internal async Task ShowBotRequestsAsync()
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
            MessageBox.Show(this, "无法读取 Bot 申请，请检查电脑连接后重试。");
            return;
        }
        var list = new StackPanel { Margin = new Thickness(20) };
        var dialog = new Window
        {
            Owner = this, WindowStartupLocation = WindowStartupLocation.CenterOwner,
            Title = "Bot 工作区申请", Width = 610, Height = 510,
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
            scopeBusy = true;
            try
            {
                var reply = await LinkProtocol.CallAsync(new("decidePhoneWorkspace", device, args));
                if (!reply.Ok) ShowError(reply.Error ?? "无法处理 Bot 申请。");
            }
            catch (Exception error) when (IsUnavailable(error)) { ShowError("暂时无法确认 Bot 申请状态，请刷新后检查。"); }
            finally { scopeBusy = false; }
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
        foreach (var group in data["groups"]!.AsArray().OfType<JsonObject>())
        {
            var device = (string)group["device"]!;
            var key = (string)group["groupId"]!;
            if (!key.StartsWith("bot:", StringComparison.Ordinal)) continue;
            ShowDetails(device, "已批准 · " + string.Join("、", group["paths"]!.AsArray().Select(p => (string)p!)));
            list.Children.Add(LibraryButton("撤回 Bot 授权", () => Decide(device, key, false, revoke: true)));
        }
        if (list.Children.Count == 0) list.Children.Add(SectionLabel("暂无 Bot 工作区申请"));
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
