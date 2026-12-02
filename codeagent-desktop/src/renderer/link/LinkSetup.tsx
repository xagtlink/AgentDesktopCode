import { useCallback, useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Icon } from '../app/Icon';
import { errorText } from './state';
import { PiModelSetup } from './PiModelSetup';

interface Props {
  stage: 'disconnected' | 'empty' | 'disabled' | 'stopped' | 'unsupported';
  detail?: string;
  instance?: string;
}

const instructions = {
  disconnected: '先打开本机 Agent Link，再连接工作台。',
  empty: '在 Agent Link 的“配置管理”中选择“注册工作区”，选好 Agent 和目录并应用配置，然后返回这里。',
  disabled: '在 Agent Link 中启用这个 Agent 的工作区，再回到这里开始对话。',
  stopped: '这个工作区的 Worker 未运行。请在 Agent Link 中查看启动状态。',
  unsupported: '这个 Agent 未提供共享会话。请在 Agent Link 中配置支持会话的 Agent，或选择其他工作区。'
};

export function LinkSetup({stage,detail,instance}:Props) {
  const client = useQueryClient();
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState('');
  const [configure,setConfigure] = useState(false);
  const pi = useQuery({queryKey:['link-pi-setup',instance], enabled:stage !== 'disconnected', queryFn:async () => {
    const result = await window.agentLink.sagePiStatus();
    return result.ok ? result.data : 'missing';
  },retry:false,refetchInterval:3000});
  const install = useQuery({queryKey:['link-installation'], queryFn:async () => {
    const result = await window.agentLink.installed();
    if (!result.ok) throw new Error(errorText(result.error));
    return result.data;
  }});
  const refresh = useCallback(async () => {
    const keys: unknown[][] = [['link-installation'],['link-catalog']];
    if (instance) keys.push(['link-capabilities',instance],['link-sessions',instance]);
    await Promise.all(keys.map(queryKey => client.invalidateQueries({queryKey})));
  },[client,instance]);
  useEffect(() => {
    const onFocus = () => { setMessage(''); void refresh(); };
    window.addEventListener('focus',onFocus);
    return () => window.removeEventListener('focus',onFocus);
  },[refresh]);

  const missing = stage === 'disconnected' && install.data === false;
  const openError = missing ? '无法打开下载页，请在浏览器访问 steercrew.com/downloads。' : errorText('LINK_OPEN_FAILED');
  async function startPi() {
    setBusy(true);
    setMessage('');
    try {
      const result = await window.agentLink.startSagePi();
      if (!result.ok) setMessage(errorText(result.error));
      await pi.refetch();
      await refresh();
    } catch { setMessage(errorText('LINK_UNAVAILABLE')); }
    finally { setBusy(false); }
  }
  async function open() {
    setBusy(true);
    setMessage('');
    try {
      const result = await (missing ? window.agentLink.openDownloads() : window.agentLink.openLink());
      if (!result.ok) {
        setMessage(missing ? openError : errorText(result.error));
        await refresh();
      }
    } catch {
      setMessage(openError);
    } finally { setBusy(false); }
  }
  return <section className="link-setup" aria-label="连接本机工作区">
    <Icon name={stage === 'disconnected' ? 'panel' : 'folder'} size={28}/>
    <h2>{missing ? '安装 Windows 版 Agent Link' : stage === 'disconnected' ? '连接 Agent Link' :
      stage === 'empty' ? (pi.data === 'unconfigured' ? '开始使用 Sage Pi' : '添加第一个工作区') : '工作区尚未就绪'}</h2>
    <p>{missing ? '从官方下载页获取 Windows 版 Agent Link。安装后打开它，再返回 Sage Code。' :
      stage === 'empty' && pi.data === 'unconfigured' ? '选择模型来源，开始本机的第一段对话。' : instructions[stage]}</p>
    {detail && !missing && <small role="status">{detail}</small>}
    {install.error && <small role="status">{install.error.message}</small>}
    {message && <small role="alert">{message}</small>}
    {(configure || pi.data === 'unconfigured') && <PiModelSetup instance={instance} done={()=>{setConfigure(false);void pi.refetch();void refresh()}}/>}
    <div className="setup-actions">
      {pi.data && !['missing','unconfigured'].includes(pi.data) && !configure && <button type="button" disabled={busy || pi.data === 'preparing'} onClick={() => void startPi()}>
        {pi.data === 'preparing' ? '正在准备 Sage Pi…' : '启用本机 Sage Pi'}
      </button>}
      {pi.data && !['preparing','missing','unconfigured'].includes(pi.data) && !configure && <button type="button" onClick={()=>setConfigure(true)}>配置 Sage Pi 模型</button>}
      {(missing || install.data === true) && <button type="button" disabled={busy} onClick={() => void open()}>
        {missing ? '查看官方下载页' : '打开 Agent Link'}
      </button>}
      {stage === 'disconnected' && <button type="button" onClick={async () => {
        try { const reply = await window.agentLink.openCloudDevelopment(); if (!reply.ok) setMessage(errorText(reply.error)); }
        catch { setMessage('无法打开云开发工作区。'); }
      }}>打开云开发</button>}
      <button type="button" onClick={() => { setMessage(''); void refresh(); }}>重新连接</button>
    </div>
  </section>;
}
