using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;

namespace AgentLink;

public partial class MainWindow
{
    internal void OpenPhoneDirectories(string device)
    {
        directoryDevice = device;
        Open("可查询目录");
    }

    private async Task RenderPhoneDirectoriesAsync(int version)
    {
        if (directoryDevice is not { Length: > 0 } device) { Open("手机列表"); return; }
        var back = LibraryButton("‹  " + Ui.PageLabel("手机列表"), () => Open("手机列表"));
        var refresh = LibraryButton(Ui.T("刷新", "Refresh"), () => _ = RenderAsync());
        SetPage(Ui.PhoneDirectories, Ui.ReadingData, back);
        PhoneDirectoryList? data = null;
        string? error = null;
        try
        {
            var reply = await LinkProtocol.CallAsync(new("phoneDirectories", device));
            if (reply.Ok) data = reply.Data?.Deserialize<PhoneDirectoryList>(LinkProtocol.Json);
            else error = reply.Error;
        }
        catch (Exception ex) when (IsUnavailable(ex)) { error = Ui.ReadFailed; }
        if (version != pageVersion) return;
        if (data is null || data.Device != device)
        {
            SetPage(Ui.PhoneDirectories, error ?? Ui.ReadFailed,
                LibraryButton("‹  " + Ui.PageLabel("手机列表"), () => Open("手机列表")), refresh);
            return;
        }
        ShowPhoneDirectories(data, refresh);
        if (DirectoryAccessRequests.Contains(device) && !await AcknowledgeDirectoryAsync(device) && version == pageVersion)
            MessageBox.Show(this, Ui.T("已显示目录，暂未确认手机的查询申请。请刷新重试。", "Could not acknowledge the request. Refresh to retry."), Ui.Name);
    }

    private void ShowPhoneDirectories(PhoneDirectoryList data, Button refresh)
    {
        var add = LibraryButton(Ui.T("＋ 添加目录", "＋ Add folder"), () =>
        {
            var picker = new Microsoft.Win32.OpenFolderDialog { Title = Ui.T("选择可查询目录", "Choose a searchable folder") };
            if (picker.ShowDialog(this) == true) EditPhoneDirectory(data.Device, picker.FolderName, null);
        });
        add.Style = (Style)Resources["PhoneEntry"];
        var body = SetPage(Ui.PhoneDirectories, Ui.T("这部手机可浏览、搜索自定义目录及其子目录。",
            "This phone can browse and search the folders you add and their subfolders."), refresh, add);
        var trail = new DockPanel { Margin = new(-8, 0, 0, 14) };
        trail.Children.Add(LibraryButton(Ui.PageLabel("手机列表"), () => Open("手机列表")));
        trail.Children.Add(Text("  ›   ", 15, "LinkSecondary"));
        var phone = Text(data.Label, 14);
        phone.FontWeight = FontWeights.SemiBold;
        phone.TextTrimming = TextTrimming.CharacterEllipsis;
        phone.ToolTip = data.Label + " · " + data.Device[..Math.Min(8, data.Device.Length)];
        trail.Children.Add(phone);
        body.Children.Insert(0, trail);

        body.Children.Add(SectionLabel(Ui.T("默认工作区", "Default workspace")));
        var system = data.Roots.FirstOrDefault(r => r.System);
        if (system is null)
            body.Children.Add(Text(Ui.T("默认工作区尚未就绪，请稍后刷新。", "Default workspace is not ready yet. Refresh to retry."), 13, "LinkWarn"));
        else
            body.Children.Add(DirectoryRow("Sessions", system.Path, Text(Ui.T("系统管理", "Managed by Link"), 12, "LinkSecondary"), true, true));
        body.Children.Add(DirectoryHint(Ui.T("未指定项目时，新会话会在这里创建独立文件夹。续聊沿用原目录。",
            "Without a project, each new session gets its own folder here. Follow-ups reuse that folder.")));

        body.Children.Add(SectionLabel(Ui.T("自定义查询目录", "Searchable folders")));
        var custom = data.Roots.Where(r => !r.System).ToArray();
        if (custom.Length == 0)
            body.Children.Add(DirectoryHint(Ui.T("尚未添加目录。你仍可以使用默认工作区。", "No folders added. You can still use the default workspace.")));
        for (var i = 0; i < custom.Length; i++)
        {
            var root = custom[i];
            var title = root.Remark ?? Path.GetFileName(root.Path);
            if (root.Legacy) title += Ui.T("  ·  旧版配置", "  ·  Legacy");
            var buttons = new StackPanel { Orientation = Orientation.Horizontal };
            var edit = LibraryButton(Ui.T("编辑", "Edit"), () => EditPhoneDirectory(data.Device, root.Path, root));
            var remove = LibraryButton(Ui.T("移除", "Remove"), async () =>
            {
                var message = root.Legacy
                    ? Ui.T("旧版目录授权也会撤回，依赖它的旧版工作区可能不可用。电脑文件会保留。",
                        "This also revokes legacy access for this folder. Legacy workspaces may stop working. Files are kept.")
                    : Ui.T("这部手机将无法再浏览和搜索此目录。已保存的项目和电脑文件都会保留。",
                        "This phone will no longer discover this folder. Saved projects and files are kept.");
                if (MessageBox.Show(this, root.Path + Environment.NewLine + Environment.NewLine + message,
                    Ui.T("移出查询范围？", "Remove from search?"), MessageBoxButton.YesNo,
                    MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes)
                    await SaveDirectoryAsync(data.Device, new() { ["path"] = root.Path, ["remove"] = true });
            });
            AutomationProperties.SetName(edit, $"{edit.Content} {root.Path}");
            AutomationProperties.SetName(remove, $"{remove.Content} {root.Path}");
            edit.SetResourceReference(ForegroundProperty, "LinkLibraryAccent");
            buttons.Children.Add(edit);
            buttons.Children.Add(remove);
            body.Children.Add(DirectoryRow(title, root.Path, buttons, i == 0, i == custom.Length - 1));
        }
        body.Children.Add(DirectoryHint(Ui.T("添加目录不会改变 Agent 的文件读写和命令执行权限。",
            "Adding a folder does not change the Agent’s file or command permissions.")));
    }

    private static TextBlock DirectoryHint(string message)
    {
        var hint = Text(message, 12.5, "LinkSecondary");
        hint.TextWrapping = TextWrapping.Wrap;
        hint.Margin = new(0, 9, 0, 6);
        return hint;
    }

    private static Border DirectoryRow(string name, string path, FrameworkElement actions, bool first, bool last)
    {
        var folder = FolderIcon();
        folder.Width = 23;
        folder.Height = 20;
        folder.Fill = new SolidColorBrush(Color.FromRgb(0xff, 0xc7, 0x53));
        folder.Stroke = new SolidColorBrush(Color.FromRgb(0xdf, 0x9c, 0x27));
        var row = SettingsRow(name, path, folder, actions);
        row.Padding = new(9, 5, 7, 5);
        row.BorderThickness = new(1, first ? 1 : 0, 1, 1);
        row.CornerRadius = new(first ? 8 : 0, first ? 8 : 0, last ? 8 : 0, last ? 8 : 0);
        row.SetResourceReference(Border.BackgroundProperty, "LinkCard");
        return row;
    }

    private async void EditPhoneDirectory(string device, string path, PhoneDirectory? root)
    {
        var panel = new StackPanel { Margin = new(20) };
        var editor = new Window
        {
            Title = root is null ? Ui.T("添加可查询目录", "Add searchable folder") : Ui.T("编辑可查询目录", "Edit searchable folder"),
            Owner = this, Width = 490, SizeToContent = SizeToContent.Height, ResizeMode = ResizeMode.NoResize,
            WindowStartupLocation = WindowStartupLocation.CenterOwner, ShowInTaskbar = false, Content = panel,
        };
        LinkTheme.Apply(editor.Resources);
        editor.SetResourceReference(BackgroundProperty, "LinkSubtle");
        panel.Children.Add(DirectoryHint(path));
        TextBox Field(string label, string value, int limit)
        {
            panel.Children.Add(SectionLabel(label));
            var field = new TextBox { Text = value, Padding = new(8, 6, 8, 6), MaxLength = limit };
            AutomationProperties.SetName(field, label);
            panel.Children.Add(field);
            return field;
        }
        var remark = Field(Ui.T("显示备注（选填）", "Display name (optional)"), root?.Remark ?? "", 60);
        var exclude = Field(Ui.T("排除的子目录（用逗号分隔）", "Excluded subfolders (comma-separated)"),
            string.Join(", ", root?.Exclude ?? []), 1024);
        if (root?.Legacy == true)
        {
            exclude.IsReadOnly = true;
            panel.Children.Add(DirectoryHint(Ui.T("旧版配置只允许修改备注。如需更改查询范围，请移除后重新添加。",
                "Legacy folders only support renaming. Remove and add again to change exclusions.")));
        }
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right,
            Margin = new(0, 18, 0, 0) };
        var cancel = LibraryButton(Ui.T("取消", "Cancel"), () => editor.DialogResult = false);
        cancel.IsCancel = true;
        var save = LibraryButton(Ui.T("保存", "Save"), () => editor.DialogResult = true);
        save.IsDefault = true;
        save.Style = (Style)Resources["PhoneEntry"];
        buttons.Children.Add(cancel);
        buttons.Children.Add(save);
        panel.Children.Add(buttons);
        if (editor.ShowDialog() == true)
            await SaveDirectoryAsync(device, new() { ["path"] = path, ["edit"] = root is not null,
                ["queryOnly"] = true, ["remark"] = remark.Text, ["exclude"] = exclude.Text });
    }

    private async Task SaveDirectoryAsync(string device, JsonObject args)
    {
        if (scopeBusy || directoryDevice != device || current != "可查询目录") return;
        var version = pageVersion;
        scopeBusy = true;
        var view = Page.Content as FrameworkElement;
        if (view is not null) view.IsEnabled = false;
        try
        {
            var reply = await LinkProtocol.CallAsync(new("setPhoneDirectory", device, args));
            if (!reply.Ok && version == pageVersion)
                MessageBox.Show(this, reply.Error ?? Ui.T("无法保存目录。", "Could not save the folder."), Ui.Name);
        }
        catch (Exception ex) when (IsUnavailable(ex))
        {
            if (version == pageVersion)
                MessageBox.Show(this, Ui.T("暂时无法确认保存结果，请检查目录列表。", "Save could not be confirmed. Check the list."), Ui.Name);
        }
        finally
        {
            scopeBusy = false;
            if (view is not null) view.IsEnabled = true;
        }
        if (pageVersion == version) await RenderAsync();
    }

    private static TextBlock SectionLabel(string name)
    {
        var caption = Text(name, 13, "LinkSecondary");
        caption.FontWeight = FontWeights.SemiBold;
        caption.Margin = new(0, 15, 0, 5);
        return caption;
    }

    private static Border SettingsRow(string title, string? detail, FrameworkElement icon, FrameworkElement? trailing = null)
    {
        var row = new DockPanel { Margin = new(5, 9, 5, 9), MinHeight = 35 };
        if (trailing is not null) { DockPanel.SetDock(trailing, Dock.Right); row.Children.Add(trailing); }
        icon.Margin = new(0, 0, 12, 0);
        icon.VerticalAlignment = VerticalAlignment.Center;
        row.Children.Add(icon);
        var labels = Labels(title, detail);
        labels.VerticalAlignment = VerticalAlignment.Center;
        labels.Margin = new(0, 0, 8, 0);
        labels.ToolTip = detail;
        ((TextBlock)labels.Children[0]).FontWeight = FontWeights.SemiBold;
        row.Children.Add(labels);
        var line = new Border { Child = row, BorderThickness = new(0, 0, 0, 1) };
        line.SetResourceReference(Border.BorderBrushProperty, "LinkLine");
        return line;
    }
}
