import { useEffect, useImperativeHandle, useReducer, useRef, useState, type RefObject } from 'react';
import type { LinkCapabilities, LinkSession, SendRequest } from '../../../electron/shared/link';
import { StudioTools, type StudioInput } from './StudioTools';
import { Icon, type IconName } from '../app/Icon';
import { errorText, readLocal, readOutgoing, storageKey, writeLocal, type Selection } from './state';

// One in-flight mutation per binding, including across unmount/remount.
const sending = new Set<string>();
const changed = 'link-outbox-changed';

interface Props {
  instance: string;
  target: Selection;
  label: string;
  modelDetail?: string;
  sessions: LinkSession[];
  models: LinkCapabilities['models'];
  caps?:LinkCapabilities;
  appendQuote: RefObject<((value:string) => boolean) | null>;
  refresh(): void;
  openSession(sessionId: string): void;
}

const starters: {icon:IconName; label:string; prompt:string}[] = [
  {icon:'folder',label:'了解项目',prompt:'请带我了解这个项目，先说入口、主要模块和本地运行方式。'},
  {icon:'branch',label:'审阅改动',prompt:'请审阅工作区里的改动，列出值得注意的问题和需要补充的测试。'},
  {icon:'thinking',label:'梳理思路',prompt:'我想和你一起梳理一个实现思路。我的目标是：'}
];

export function Composer({instance,target,label,modelDetail,sessions,models,caps,appendQuote,refresh,openSession}: Props) {
  const input = useRef<HTMLTextAreaElement>(null);
  const parts = [target.agentKey,target.sessionId ?? ''];
  const draftKey = storageKey(instance,'draft',...parts);
  const outKey = storageKey(instance,'outgoing',...parts);
  const [text,setText] = useState(() => {
    const saved = readLocal<string>(draftKey);
    return typeof saved === 'string' ? saved : '';
  });
  const modelKey = storageKey(instance,'model',...parts);
  const [pick,setPick] = useState(() => readLocal<{model:string;effort:string}>(modelKey));
  const model = models.find(m => m.modelRef === pick?.model);
  const effort = model?.efforts.find(e => e === pick?.effort);
  function selectModel(name:string, level:string) {
    const next = {model:name, effort:level};
    setPick(next);
    writeLocal(modelKey,next);
  }
  const optionKey=storageKey(instance,'input-options',...parts);
  const [options,setOptions]=useState<StudioInput>(()=>readLocal<StudioInput>(optionKey) ?? {mode:'workspace',files:[]});
  const [working,setWorking]=useState(false);
  function saveOptions(next:StudioInput){setOptions(next);writeLocal(optionKey,next)}
  const [notice,setNotice] = useState('');
  const [confirmClear,setConfirmClear] = useState(false);
  const [,invalidate] = useReducer(n => n + 1,0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const listener = (event: Event) => {
      if ((event as CustomEvent).detail !== outKey) return;
      if (!readOutgoing(outKey,target) && readLocal(draftKey) === null) setText('');
      invalidate();
    };
    window.addEventListener(changed,listener);
    return () => { mounted.current = false; window.removeEventListener(changed,listener); };
  },[outKey,draftKey]);
  const pending = readOutgoing(outKey,target);
  useImperativeHandle(appendQuote,() => (value:string) => {
    if (pending || sending.has(outKey)) return false;
    update((text ? text + '\n\n' : '') + value + '\n');
    return true;
  },[text,pending,outKey]);
  const taskId = pending?.taskId;
  const match = !target.sessionId && taskId ? sessions.find(item => item.taskId === taskId) : undefined;
  useEffect(() => {
    if (!match) return;
    // Move navigation first so a crash cannot lose the accepted task binding.
    writeLocal(optionKey,{...options,files:[]});
    openSession(match.id);
    writeLocal(draftKey,null);
    writeLocal(outKey,null);
  },[match?.id,openSession,draftKey,outKey]);

  function update(value: string) {
    setText(value);
    setNotice(writeLocal(draftKey,value || null) ? '' : '本机暂时无法保存草稿。');
  }
  async function submit() {
    if (sending.has(outKey) || pending?.taskId) return;
    const request: SendRequest = pending?.request ?? {...target,text,requestKey:'desktop-' + crypto.randomUUID(),
      ...((caps?.desktopComposer || !target.sessionId) && model ? {model:model.modelRef,effort} : {}),
      ...(caps?.policyModes?.includes(options.mode) ? {accessMode:options.mode} : {}),
      ...(options.files.length ? {materials:options.files} : {})};
    if (working || !request.text.trim()) return;
    if (!pending && options.mode !== 'workspace' && !caps?.policyModes?.includes(options.mode)) {
      setNotice('执行端不支持已保存的权限模式，请重新选择。');return;
    }
    if (!pending && options.files.length && !caps?.materials) {setNotice('执行端当前不支持已选附件。');return;}
    if (!pending && pick?.model && !model) {setNotice('所选模型已不可用，请重新选择。');return;}
    if (new TextEncoder().encode(request.text).length > 16384) { setNotice('单条消息最多 16 KiB，请缩短后发送。'); return; }
    if (!writeLocal(outKey,{request})) { setNotice('无法保存请求记录，请释放本机存储空间后重试。'); return; }
    sending.add(outKey);
    invalidate();
    if (mounted.current) setNotice('');
    try {
      const result = await window.agentLink.send(request);
      if (!result.ok) {
        if (['INVALID_REQUEST','WORKSPACE_OFFLINE','SHARED_SESSION_BUSY','SESSION_NOT_FOUND','SHARED_SESSION_UNSUPPORTED','MODEL_REF_UNKNOWN','MODEL_EFFORT_UNSUPPORTED','ACCESS_POLICY_REQUIRES_IDLE','MODEL_OVERRIDE_REQUIRES_IDLE','WORKBENCH_POLICY_UNAVAILABLE','MATERIAL_UPLOAD_UNCONFIRMED','MATERIAL_SCOPE_MISMATCH'].includes(result.error)) writeLocal(outKey,null);
        if (mounted.current) setNotice(errorText(result.error));
        return;
      }
      if (!target.sessionId) writeLocal(outKey,{request,taskId:result.data.taskId});
      else {
        saveOptions({...options,files:[]});
        writeLocal(draftKey,null);
        writeLocal(outKey,null);
        if (mounted.current) { setText(''); setNotice('已提交，正在同步会话。'); }
      }
      refresh();
    } catch { if (mounted.current) setNotice('发送结果尚未确认。'); }
    finally {
      sending.delete(outKey);
      window.dispatchEvent(new CustomEvent(changed,{detail:outKey}));
    }
  }
  const busy = sending.has(outKey);
  function clearPending() {
    if (busy) return;
    if (!confirmClear) { setConfirmClear(true); return; }
    if (!writeLocal(outKey,null)) { setNotice('无法清除本机记录。'); return; }
    writeLocal(draftKey,null);
    setText('');
    setConfirmClear(false);
    setNotice('已清除本机发送记录。');
    invalidate();
  }
  return <div className="composer-area"><form onSubmit={event => { event.preventDefault(); void submit(); }}>
    <textarea ref={input} rows={1} aria-label="消息" placeholder={target.sessionId ? '继续这段对话…' : '描述任务，或从下面选一个起点…'}
      value={pending?.request.text ?? text} readOnly={!!pending || working} onChange={event => update(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
          event.preventDefault(); void submit();
        }
      }}/>
    {caps?.desktopComposer && <StudioTools target={target} label={label} caps={caps} options={options} save={saveOptions} text={text} update={update} notice={setNotice} working={working} setWorking={setWorking} locked={!!pending}/>}
    <div className="compose-actions compose-footer"><small className="composer-engine"><Icon name="terminal" size={14}/>{label}</small>
      {(caps?.desktopComposer || !target.sessionId) && models.length > 0 && <div className="model-picks">
        <select aria-label="模型" value={pending?.request.model ?? model?.modelRef ?? ''} disabled={!!pending}
          onChange={e => selectModel(e.target.value,'')}><option value="">选择模型</option>
          {models.map(m => <option key={m.modelRef}>{m.modelRef}</option>)}</select>
        {!!model?.efforts.length && <select aria-label="推理强度" value={pending?.request.effort ?? effort ?? ''} disabled={!!pending}
          onChange={e => selectModel(model.modelRef,e.target.value)}><option value="">选择思考强度</option>
          {model.efforts.map(e => <option key={e}>{e}</option>)}</select>}
      </div>}
      <button className="send" type="submit" title="发送 (Ctrl / ⌘ + Enter)" disabled={busy || working || !!taskId || !(pending?.request.text ?? text).trim()}>
        <span>{busy ? '发送中' : taskId ? '已提交' : pending ? '用原请求重试' : '发送'}</span><Icon name="arrow-up" size={16}/>
      </button>
    </div></form>
    <div className="compose-caption"><span>{modelDetail || '本机工作区'}</span><span>{navigator.platform.startsWith('Mac')?'⌘':'Ctrl'} + Enter 发送</span></div>
    {!target.sessionId && <div className="draft-starters" data-inactive={!!text || !!pending || undefined}>{starters.map(starter =>
      <button type="button" key={starter.label} onClick={() => { update(starter.prompt); input.current?.focus(); }}>
        <Icon name={starter.icon} size={14}/>{starter.label}</button>)}</div>}
    <div className="composer-status" role="status">{[notice, taskId ? '正在等待新会话出现在 Link 历史中…' :
      pending && !busy ? '上次提交的结果待确认，重试会沿用原请求。' : ''].filter(Boolean).join(' ')}</div>
    {pending && !busy && <div className="pending-actions">
      {confirmClear && <small>请先在 Link 核对结果。清除后，下一次发送将使用新请求。</small>}
      <button type="button" onClick={clearPending}>{confirmClear ? '确认清除本机记录' : '清除待确认记录'}</button>
      {confirmClear && <button type="button" onClick={() => setConfirmClear(false)}>取消</button>}
    </div>}
  </div>;
}
