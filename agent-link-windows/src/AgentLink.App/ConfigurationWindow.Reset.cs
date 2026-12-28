using System.IO;
using System.Text.Json;
using System.Windows;

namespace AgentLink;

public partial class ConfigurationWindow
{
    private async void ResetLocal_Click(object sender, RoutedEventArgs e) => await RestartLinkAsync(true);
    private async void Reconnect_Click(object sender, RoutedEventArgs e) => await RestartLinkAsync(false);

    private async Task RestartLinkAsync(bool clear)
    {
        if (busy || !MayDiscard()) return;
        var owner = Window.GetWindow(this);
        var title = clear ? "清除本机 Link 数据" : "重新连接";
        var prompt = clear
            ? "将退出本机登录，清除当前环境的本机身份、手机配对、任务文件授权、Worker 连接、工作区配置、任务索引和定时规则，然后重启。需要重新登录和配对。\n\n保留云端设备记录、Agent 会话、项目、已传文件、文件与会话解密密钥、模型配置、连接安全设置和 VPN 还原数据。此操作无法撤销，确定继续？"
            : "将重启 Link，断开当前连接并重新发现网络。保留登录、配对和授权。确定继续？";
        if (MessageBox.Show(owner, prompt, title, MessageBoxButton.YesNo,
            clear ? MessageBoxImage.Warning : MessageBoxImage.Question, MessageBoxResult.No) != MessageBoxResult.Yes) return;
        busy = true;
        IsEnabled = false;
        try
        {
            var id = Guid.NewGuid().ToString("N");
            using var transition = LinkUpdateTransition.Acquire(id);
            var reply = await LinkProtocol.CallAsync(new(clear ? "prepare-reset" : "prepare-update", id));
            if (!reply.Ok)
            {
                MessageBox.Show(owner, reply.Error is "GATEWAY_UNCONFIRMED" or "后台网关暂未就绪"
                    ? "暂时无法确认网关已停止，请等后台就绪后重试。"
                    : "后台正在处理任务、登录或文件传输，请完成后重试。", title);
                return;
            }
            if (reply.Data?.Deserialize<LinkUpdateHandoff>(LinkProtocol.Json) is not { } expected ||
                expected.OperationId != id) throw new IOException();
            for (var i = 0; i < 125; i++)
            {
                await Task.Delay(200);
                using var host = new Mutex(false, LinkProtocol.HostLock);
                try { if (!host.WaitOne(0)) continue; }
                catch (AbandonedMutexException) { }
                try
                {
                    // Only inspect this run's receipt after the Host releases
                    // its mutex. A stale or truncated old receipt is irrelevant.
                    var receipt = JsonSerializer.Deserialize<LinkUpdateHandoff>(
                        File.ReadAllBytes(LinkUpdateTransition.StoppedReceipt), LinkProtocol.Json);
                    if (receipt != expected || !LinkUpdateTransition.Matches(id)) throw new IOException();
                    if (clear && !LocalDataReset.Clear(LinkProtocol.Root))
                        MessageBox.Show(owner, "本机配置已重置，但部分隔离文件未能删除。请检查数据目录中的 reset-* 文件夹。", title);
                }
                finally { host.ReleaseMutex(); }
                Program.RestartRequested = true;
                Application.Current.Shutdown();
                return;
            }
            throw new TimeoutException();
        }
        catch (Exception)
        {
            MessageBox.Show(owner, "操作未完成。请检查运行中的任务、文件传输或数据目录占用，稍后重试。", title);
        }
        finally { busy = false; IsEnabled = true; }
    }
}
