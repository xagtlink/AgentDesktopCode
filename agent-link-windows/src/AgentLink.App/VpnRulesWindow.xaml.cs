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
    private readonly Site[] defaults;
    private readonly bool compared;
    internal DirectPlan? ReviewManaged { get; private set; }
    internal bool TestAgain { get; private set; }
    private VpnClient SelectedClient => (VpnClient)Clients.SelectedItem;
    private Site[] Sites => Enum.GetValues<Site>().Where(s =>
        (s == Site.Relay ? RelayNode : ServiceNode).IsChecked == true).ToArray();

    internal VpnRulesWindow(DirectPlan? plan, VpnClient? detected, Site[] suggested, bool compared)
    {
        InitializeComponent();
        LinkTheme.Apply(Resources);
        MaxHeight = Math.Max(MinHeight, SystemParameters.WorkArea.Height - 24);
        this.plan = plan;
        this.compared = compared;
        defaults = suggested.Length > 0 ? suggested : Enum.GetValues<Site>();
        Title = Heading.Text = T("优化配置 · Beta", "Optimize settings · Beta");
        Status.Text = detected == null ? T("请选择客户端。预览和导出不会修改正在运行的配置。",
            "Choose a client. Preview and export leave running profiles unchanged.") :
            T($"检测到 {detected.Name}。可为其他客户端准备规则。", $"Detected {detected.Name}. You can also prepare rules for another client.");
        RelayNode.Content = ConnectionTestWindow.NodeTitle(Site.Relay);
        ServiceNode.Content = ConnectionTestWindow.NodeTitle(Site.Service);
        Retest.Content = T("返回并重测", "Retest");
        Guide.Content = T("使用说明", "Guide");
        Clients.ItemsSource = VpnClient.All;
        Clients.SelectedItem = detected ?? VpnClient.All[0];
    }

    private bool CanReview => plan is { Sites.Length: > 0 } && plan.Client.Name == SelectedClient.Name;
    private void Selected(object sender, SelectionChangedEventArgs e)
    {
        if (Clients.SelectedItem == null) return;
        var managed = SelectedClient.Managed;
        bool Selectable(Site site) => !managed || CanReview && !plan!.Restore && plan.Sites.Contains(site);
        RelayNode.IsEnabled = Selectable(Site.Relay);
        ServiceNode.IsEnabled = Selectable(Site.Service);
        var sites = CanReview ? plan!.Sites : defaults;
        RelayNode.IsChecked = sites.Contains(Site.Relay);
        ServiceNode.IsChecked = sites.Contains(Site.Service);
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
        var copyDomains = client.Managed || hiddify;
        Action.IsEnabled = sites.Length != 0 && (!client.Managed || CanReview);
        Action.Content = client.Managed
            ? (CanReview && plan!.Restore ? T("预览恢复…", "Review undo…") : T("保存并应用", "Save and apply"))
            : hiddify ? T("合并导出…", "Merge export…") : T("保存规则…", "Save rules…");
        Copy.Content = copyDomains ? T("复制域名", "Copy domains") : T("复制规则", "Copy rules");
        Copy.IsEnabled = sites.Length != 0;
        Preview.Text = sites.Length == 0 ? T("请至少选择一个节点。", "Select a node.") :
            string.Join(Environment.NewLine, VpnRules.Hosts(sites).Select(h => $"{h}  →  DIRECT"));
        Scope.Text = sites.Contains(Site.Service)
            ? T("匹配所有应用访问的选中域名。服务节点也用于 Beta 登录。",
                "Applies to these hosts in all apps. The service node also handles Beta sign-in.")
            : T("仅匹配选中域名，对所有应用生效。", "Matches the selected host across all apps.");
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
                      + T("可直接保存所选域名，无需直连测速结果。新连接未确认直连时自动撤销。", "Save selected domains without a baseline. Unverified connections trigger rollback.")
                    : CanReview ? T("确认弹窗中的域名后，Link 会备份并重载当前规则。可能需要重新连接。",
                    "Review the domains before confirming. Link backs up changes and reloads the profile. Connections may restart.") :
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
        if (Sites.Length == 0) return;
        try
        {
            var client = SelectedClient;
            Clipboard.SetText(client.Managed || client.Kind == VpnKind.Hiddify
                ? string.Join(Environment.NewLine, VpnRules.Hosts(Sites)) : VpnRules.Export(client.Kind, Sites));
            Feedback.Text = T("已复制", "Copied");
        }
        catch (ExternalException) { Feedback.Text = T("剪贴板忙，请重试。", "Clipboard busy. Retry."); }
    }

    private void Action_Click(object sender, RoutedEventArgs e)
    {
        var client = SelectedClient;
        if (Sites.Length == 0) return;
        if (client.Managed)
        {
            if (CanReview)
            {
                ReviewManaged = plan! with { Sites = Sites };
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
            var output = VpnRules.Export(client.Kind, Sites, source);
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
