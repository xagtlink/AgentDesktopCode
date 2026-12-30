using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using Microsoft.Win32;
using static AgentLink.ConnectionProbe;
using static AgentLink.Ui;

namespace AgentLink;

internal partial class VpnRulesWindow : Window
{
    private readonly DirectPlan? plan;
    private readonly ProbeNode[] defaults;
    private readonly ProbeNode[] allNodes;
    private readonly List<(ProbeNode Node, CheckBox Box)> choices = [];
    private readonly bool compared;
    internal DirectPlan? ReviewManaged { get; private set; }
    internal bool TestAgain { get; private set; }
    private VpnClient SelectedClient => (VpnClient)Clients.SelectedItem;
    private ProbeNode[] Sites => choices.Where(choice => choice.Box.IsChecked == true)
        .Select(choice => choice.Node).ToArray();

    private static ProbeNode[] MergeSources(params IEnumerable<ProbeNode>?[] sources)
    {
        var result = new List<ProbeNode>();
        foreach (var node in sources.Where(source => source != null).SelectMany(source => source!))
            if (!result.Any(existing => existing.Matches(node))) result.Add(node);
        return result.ToArray();
    }

    internal VpnRulesWindow(DirectPlan? plan, VpnClient? detected, ProbeNode[] suggested, bool compared,
        IReadOnlyList<ProbeNode>? catalog = null)
    {
        InitializeComponent();
        LinkTheme.Apply(Resources);
        MaxHeight = Math.Max(MinHeight, SystemParameters.WorkArea.Height - 24);
        this.plan = plan;
        this.compared = compared;
        allNodes = MergeSources(catalog, plan?.Coverage, plan?.Nodes, suggested);
        defaults = suggested.Length > 0 ? suggested : allNodes;
        Title = Heading.Text = T("优化配置 · Beta", "Optimize settings · Beta");
        Status.Text = detected == null ? T("请选择客户端。预览和导出不会修改正在运行的配置。",
            "Choose a client. Preview and export leave running profiles unchanged.") :
            T($"检测到 {detected.Name}。可为其他客户端准备规则。", $"Detected {detected.Name}. You can also prepare rules for another client.");
        foreach (var node in allNodes)
        {
            var box = new CheckBox
            {
                Content = ConnectionTestWindow.NodeTitle(node),
                Margin = new Thickness(0, 0, 22, 6),
                VerticalContentAlignment = VerticalAlignment.Center
            };
            box.SetResourceReference(Control.ForegroundProperty, "LinkText");
            box.Click += Changed;
            choices.Add((node, box));
            NodeChoices.Children.Add(box);
        }
        Retest.Content = T("返回并重测", "Retest");
        Guide.Content = T("使用说明", "Guide");
        Clients.ItemsSource = VpnClient.All;
        Clients.SelectedItem = detected ?? VpnClient.All[0];
    }

    private bool CanReview => plan is { Nodes.Length: > 0 } && plan.Client.Name == SelectedClient.Name;
    private void Selected(object sender, SelectionChangedEventArgs e)
    {
        if (Clients.SelectedItem == null) return;
        var managed = SelectedClient.Managed;
        bool Selectable(ProbeNode node) =>
            !managed || CanReview && !plan!.Restore && plan.Nodes.Any(selected => selected.Matches(node));
        var sites = CanReview ? plan!.Nodes : defaults;
        foreach (var (node, box) in choices)
        {
            box.IsEnabled = Selectable(node);
            box.IsChecked = sites.Any(selected => selected.Matches(node));
        }
        ContentScroll.ScrollToTop();
        Draw();
    }

    private void Changed(object sender, RoutedEventArgs e) => Draw();

    private void Draw()
    {
        var client = SelectedClient;
        Feedback.Text = "";
        var sites = Sites;
        var hiddify = client.Kind == VpnKind.Hiddify;
        var copyAddresses = client.Managed || hiddify;
        Action.IsEnabled = sites.Length != 0 && (!client.Managed || CanReview);
        Action.Content = client.Managed
            ? (CanReview && plan!.Restore ? T("预览恢复…", "Review undo…") : T("保存并应用", "Save and apply"))
            : hiddify ? T("合并导出…", "Merge export…") : T("保存规则…", "Save rules…");
        Copy.Content = copyAddresses ? T("复制地址", "Copy addresses") : T("复制规则", "Copy rules");
        Copy.IsEnabled = sites.Length != 0;
        Preview.Text = choices.Count == 0 ? T("暂无可用中继节点。", "No relay nodes available.") :
            sites.Length == 0 ? T("请至少选择一个节点。", "Select a node.") :
            string.Join(Environment.NewLine, VpnRules.Hosts(sites).Select(h => $"{h}  →  DIRECT"));
        Scope.Text = sites.Any(ConnectionProbe.IsServiceNode)
            ? T("匹配所有应用访问的选中域名或 IP 地址。服务节点也用于 Beta 登录。",
                "Applies to these hosts or IP addresses in all apps. The service node also handles Beta sign-in.")
            : T("仅匹配选中的域名或 IP 地址，对所有应用生效。", "Matches the selected hosts or IP addresses across all apps.");
        (Method.Text, Steps.Text, Undo.Text) = client.Kind switch
        {
            VpnKind.FlClash => (T("FlClash · 扩展脚本", "FlClash · Profile script"),
                T("保存 JS 文件，在脚本管理中导入。打开当前订阅的扩展设置，选中该脚本并应用。如果已经用了其他脚本，请先备份并合并逻辑。",
                  "Import the JS file in Scripts. Select it in the active profile’s extensions and apply. Back up and merge any existing script first."),
                T("撤销时切回原脚本或取消选择，重新应用订阅。", "To undo, reselect the previous script or clear the selection and reapply.")),
            VpnKind.Nyanpasu => (T("Clash Nyanpasu · 合并配置", "Clash Nyanpasu · Merge overlay"),
                T("将 YAML 文件导入为合并配置（Merge），加入当前订阅的处理链并启用。确认直连规则排在通配规则前。",
                  "Import the YAML as a Merge overlay, enable it in the active profile’s chain and check that the rules precede catch-all rules."),
                T("撤销时从处理链移除此合并配置并重新加载。", "To undo, remove this overlay from the chain and reload.")),
            VpnKind.V2rayN => (T("v2rayN · 路由规则", "v2rayN · Routing rules"),
                T("备份当前路由。在路由设置中编辑当前方案，从文件或剪贴板导入规则。选择追加，保留原有规则。把 XAGT Link Beta DIRECT 移到顶部并保存。",
                  "Back up the active routing scheme. Edit it and import from file or clipboard. Append to existing rules. Move XAGT Link Beta DIRECT to the top and save."),
                T("撤销时只删除新增的 XAGT Link Beta DIRECT 规则。", "To undo, remove only the new XAGT Link Beta DIRECT rule.")),
            VpnKind.Hiddify => (T("Hiddify · 合并路由规则", "Hiddify · Merge routing rules"),
                T("从 Hiddify 路由设置导出当前规则 JSON，保留原件。点“合并导出”选择原文件，将合并结果另存，再在 Hiddify 中导入新文件。导入会替换整份规则。",
                  "Export current routing rules as JSON and keep the original. Merge that file here, save a new copy and import it in Hiddify. Import replaces the whole list."),
                T("合并文件包含你的原规则，请勿分享。撤销时重新导入原件。", "The merged file contains private rules. Keep it local. Reimport the original to undo.")),
            _ => (client.Name + T(" · 本机规则", " · Local rules"),
                CanReview && client.Kind == VpnKind.Sparkle && !plan!.Restore
                    ? (plan.SwitchMode ? T("当前为全局模式。确认后临时切换到规则模式，影响所有应用。", "Global mode. Confirm to temporarily use rules for all apps.") : "")
                      + T("可直接保存所选地址，无需直连测速结果。新连接未确认直连时自动撤销。", "Save selected addresses without a baseline. Unverified connections trigger rollback.")
                    : CanReview ? T("确认弹窗中的地址后，Link 会备份并重载当前规则。可能需要重新连接。",
                    "Review the addresses before confirming. Link backs up changes and reloads the profile. Connections may restart.") :
                    plan == null ? T("无法核对当前订阅和运行规则。请确认仅运行此客户端、已开启规则模式，然后返回重测。",
                        "Could not verify the profile and active rules. Run only this client in Rule mode, then retest.") :
                    !compared ? T("点“返回并重测”比较直连和代理，再预览可用的优化方案。",
                        "Select Retest to compare direct and proxy connections before reviewing changes.") :
                    T("未找到可应用的直连优化。请检查直连测速结果、当前出口和代理接管状态。",
                      "No eligible direct route. Check the direct test, current exit and proxy coverage."),
                T("恢复时请选择同一客户端和订阅，点“预览恢复”。", "Use Restore with the same client and subscription to undo."))
        };
    }

    private void Retest_Click(object sender, RoutedEventArgs e)
    {
        TestAgain = true;
        Close();
    }

    private void Guide_Click(object sender, RoutedEventArgs e) =>
        new VpnGuideWindow { Owner = this }.ShowDialog();

    private void Copy_Click(object sender, RoutedEventArgs e)
    {
        var sites = Sites;
        if (sites.Length == 0) return;
        try
        {
            var client = SelectedClient;
            Clipboard.SetText(client.Managed || client.Kind == VpnKind.Hiddify
                ? string.Join(Environment.NewLine, VpnRules.Hosts(sites))
                : VpnRules.Export(client.Kind, sites, known: allNodes));
            Feedback.Text = T("已复制", "Copied");
        }
        catch (ExternalException) { Feedback.Text = T("剪贴板忙，请重试。", "Clipboard busy. Retry."); }
    }

    private void Action_Click(object sender, RoutedEventArgs e)
    {
        var client = SelectedClient;
        var sites = Sites;
        if (sites.Length == 0) return;
        if (client.Managed)
        {
            if (CanReview)
            {
                ReviewManaged = plan! with { Nodes = sites };
                Close();
            }
            return;
        }
        try
        {
            string? source = null;
            if (client.Kind == VpnKind.Hiddify)
            {
                var open = new OpenFileDialog { Title = T("选择 Hiddify 导出的路由规则", "Select Hiddify routing export"), Filter = "JSON|*.json" };
                if (open.ShowDialog(this) != true) return;
                using var input = File.OpenRead(open.FileName);
                if (input.Length > 4 * 1024 * 1024) throw new InvalidDataException();
                using var reader = new StreamReader(input, ClashProfile.Utf8);
                source = reader.ReadToEnd();
            }
            var output = VpnRules.Export(client.Kind, sites, source, allNodes);
            var ext = client.Extension!;
            var save = new SaveFileDialog
            {
                Title = T("另存为新的规则文件", "Save as a new rule file"),
                DefaultExt = "." + ext, Filter = $"{client.Name}|*.{ext}",
                FileName = $"xagt-link-{client.Kind}-{DateTime.Now:yyyyMMdd-HHmmss}.{ext}",
                OverwritePrompt = false
            };
            if (save.ShowDialog(this) != true) return;
            VpnRules.SaveNew(save.FileName, ext, output);
            Feedback.Text = T("已保存。请在客户端导入后重测。", "Saved. Import in the client, then retest.");
        }
        catch (Exception ex) when (ex is InvalidDataException or JsonException or InvalidOperationException or FormatException)
        {
            Feedback.Text = T("请使用原始路由导出文件并核对格式。", "Check the original routing export and its format.");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException)
        {
            Feedback.Text = T("请选择可写位置和未使用的新文件名。", "Use a writable folder and a new file name.");
        }
    }
}
