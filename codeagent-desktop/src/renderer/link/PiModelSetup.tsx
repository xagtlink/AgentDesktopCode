import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { LinkResult, PiModelView } from '../../../electron/shared/link';
import { errorText } from './state';

async function read<T>(op: Promise<LinkResult<T>>) {
  const result = await op;
  if (!result.ok) throw new Error(errorText(result.error));
  return result.data;
}

export function PiModelSetup({instance, done}:{instance?:string; done():void}) {
  const saved = useQuery({queryKey:['pi-model',instance],queryFn:()=>read(window.agentLink.sagePiModel()),retry:false});
  if (!saved.data) return <p role="status">{saved.error?.message ?? '正在读取模型设置…'}</p>;
  return <ModelForm initial={saved.data} instance={instance} done={done}/>;
}

function ModelForm({initial,instance,done}:{initial:PiModelView;instance?:string;done():void}) {
  const client = useQueryClient();
  const [mode,setMode] = useState<'member'|'custom'>(initial.mode ?? 'member');
  const [endpoint,setEndpoint] = useState(initial.endpoint ?? '');
  const [custom,setCustom] = useState(initial.mode === 'custom' ? initial.model ?? '' : '');
  const [key,setKey] = useState('');
  const [session,setSession] = useState('');
  const [choice,setChoice] = useState(initial.mode === 'member' ? initial.model : undefined);
  const [busy,setBusy] = useState(false);
  const [loggingIn,setLoggingIn] = useState(false);
  const [notice,setNotice] = useState('');
  const member = useQuery({queryKey:['pi-member-models',instance],enabled:mode==='member',
    queryFn:()=>read(window.agentLink.sagePiMemberModels()),retry:false,
    refetchInterval:q=>loggingIn && !q.state.data?.signedIn ? 2000 : false});
  const account = useQuery({queryKey:['pi-model-balance',instance,member.data?.memberId],
    enabled:mode==='member' && !!member.data?.signedIn, queryFn:()=>read(window.agentLink.studio({op:'member'})),retry:false});
  const models = member.data?.models ?? [];
  const selected = choice && models.includes(choice) ? choice : models[0];
  const credits = account.data?.memberId === member.data?.memberId ? account.data?.credits : undefined;
  let openCode = false;
  try { openCode = new URL(endpoint).hostname === 'opencode.ai'; } catch { /* Incomplete input. */ }
  async function login() {
    setNotice('');
    try {
      await read(window.agentLink.studio({op:'login'}));
      setLoggingIn(true);
      await member.refetch();
    } catch(error) { setNotice((error as Error).message); }
  }
  async function submit(e:React.FormEvent) {
    e.preventDefault();
    setNotice(''); setBusy(true);
    try {
      if (mode === 'member' && (!selected || !member.data?.memberId || member.error)) return;
      await read(window.agentLink.configureSagePi(mode === 'custom'
        ? {mode,endpoint:endpoint.trim(),model:custom.trim(),key:key.trim(),...(openCode ? {session:session.trim()}: {})}
        : {mode,memberId:member.data!.memberId!,model:selected!}));
      setKey(''); setSession('');
      await Promise.all(['pi-model','link-pi-setup','link-catalog','link-capabilities'].map(k=>client.invalidateQueries({queryKey:[k]})));
      done();
    } catch(error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }
  return <form className="pi-model-form" aria-label="Sage Pi 模型设置" onSubmit={submit}>
    <fieldset disabled={busy}><legend>Sage Pi 的模型来源</legend>
      <div className="pi-model-options">{(['member','custom'] as const).map(option=><label key={option}>
        <input type="radio" name="pi-model-source" checked={mode===option} onChange={()=>{
          setMode(option);setNotice('');setKey('');setSession('');
        }}/>{option==='member'?'会员额度':'自己的模型'}</label>)}</div>
      {mode==='custom' ? <>
        <label>接口地址<input required type="url" placeholder="https://…/v1" value={endpoint} onChange={e=>setEndpoint(e.target.value)}/></label>
        <label>模型名称<input required maxLength={256} value={custom} onChange={e=>setCustom(e.target.value)}/></label>
        <label>API 密钥<input required type="password" autoComplete="off" maxLength={4096} value={key} onChange={e=>setKey(e.target.value)}/></label>
        {openCode && <label>OpenCode 会话标识<input required type="password" autoComplete="off" value={session} onChange={e=>setSession(e.target.value)}/></label>}
        <small>支持兼容 OpenAI 聊天接口的服务。费用由供应商结算，密钥加密保存在本机。</small>
      </> : <>
        {member.isPending && <small role="status">正在读取会员模型…</small>}
        {member.error && <p role="alert">{member.error.message}</p>}
        {member.data && !member.error && (member.data.signedIn ? <>
          <label>会员模型<select value={selected ?? ''} onChange={e=>setChoice(e.target.value)}>{models.map(m=><option key={m}>{m}</option>)}</select></label>
          <small>{credits!==undefined ? '可用额度 '+credits+'。' : ''}{credits==='0' ? '可选择自己的模型继续。' : '发送消息后按实际用量结算。'}</small>
        </> : <div>
          {member.data.userCode ? <><p>设备授权码 <strong>{member.data.userCode}</strong></p>
            <button type="button" onClick={()=>void read(window.agentLink.openMemberDevice(member.data!.userCode!)).catch(e=>setNotice(e.message))}>在会员中心授权</button></> :
            <button type="button" onClick={()=>void login()}>{loggingIn?'重新获取授权码':'登录会员'}</button>}
        </div>)}
        <button type="button" onClick={()=>void member.refetch()}>刷新会员状态</button>
      </>}
      {notice && <p role="alert">{notice}</p>}
      {initial.mode && <small>修改后新建会话即可使用新配置。原会话保留原模型绑定。</small>}
      <button type="submit" disabled={mode==='member' && (!selected || !member.data?.signedIn || !!member.error || credits==='0')}>
        {busy?'正在应用…':'保存并启用 Sage Pi'}</button>
    </fieldset>
  </form>;
}
