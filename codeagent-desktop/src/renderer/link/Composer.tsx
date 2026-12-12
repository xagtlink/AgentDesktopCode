import { useEffect, useImperativeHandle, useReducer, useRef, useState, type RefObject } from 'react';
import type { ProviderPin, LinkCapabilities, LinkSession, SendRequest } from '../../../electron/shared/link';
import { StudioTools, type StudioInput } from './StudioTools';
import { Icon } from '../app/Icon';
import { errorText, readLocal, readOutgoing, storageKey, writeLocal, type Selection } from './state';

// One in-flight mutation per binding, including across unmount/remount.
const sending = new Set<string>();
const changed = 'link-outbox-changed';

interface Props {
  instance: string;
  store?:string;
  reload():void;
  target: Selection;
  label: string;
  sessions: LinkSession[];
  models: LinkCapabilities['models'];
  caps?:LinkCapabilities;
  appendQuote: RefObject<((value:string) => boolean) | null>;
  refresh(): void;
  openSession(sessionId: string): void;
}

interface PickModel {model:string;effort:string;provider?:ProviderPin;providerName?:string;selectedFrom?:string;route?:string}
const levels:Record<string,string>={minimal:'极低',low:'低',medium:'中',high:'高',xhigh:'极高',max:'最高'};
export function Composer({instance,target,label,sessions,models:globalModels,caps,appendQuote,refresh,openSession,store,reload}: Props) {
  const cc=caps?.ccSwitch;
  const scope=store||cc?.backendStoreId;
  const prefix=scope?[scope,target.agentKey]:[target.agentKey];
  const draftIdKey=storageKey(instance,'current-draft',...prefix);
  const [draftId]=useState(()=>{
    if(target.sessionId||!scope)return '';
    const id=readLocal<string>(draftIdKey)||crypto.randomUUID();writeLocal(draftIdKey,id);return id;
  });
  const parts = [...prefix,target.sessionId ?? draftId];
  // Only legacy, unscoped drafts are eligible for a one-time migration.
  if(scope)for(const kind of ['draft','model','outgoing','input-options']){
    const oldKey=storageKey(instance,kind,target.agentKey,target.sessionId??'');
    const old=readLocal(oldKey),dest=storageKey(instance,kind,...parts);
    if(old!==null&&readLocal(dest)===null&&writeLocal(dest,old))writeLocal(oldKey,null);
  }
  const draftKey = storageKey(instance,'draft',...parts);
  const outKey = storageKey(instance,'outgoing',...parts);
  const [text,setText] = useState(() => {
    const saved = readLocal<string>(draftKey);
    return typeof saved === 'string' ? saved : '';
  });
  const modelKey = storageKey(instance,'model',...parts);
  const [localPick,setPick] = useState(() => readLocal<PickModel>(modelKey));
  const history=target.sessionId?sessions.find(item=>item.id===target.sessionId):undefined;
  const saved=history?.providerBinding;
  const pick:PickModel|null=localPick??(saved?{model:saved.model||'',effort:saved.effort||'',
    ...(saved.ref==='follow'?{selectedFrom:saved.revision,route:cc?.hostRouteRevision}:
      {provider:{ref:saved.ref,revision:saved.revision},providerName:cc?.providers.find(p=>p.ref===saved.ref)?.name})}:null);
  const running=history?.live||['RUNNING','PREPARING','WAITING_INPUT','PAUSED'].includes(history?.runState||'');
  const fixed=pick?.provider;
  const selected=cc?.providers.find(p=>p.ref===fixed?.ref);
  const models=fixed?selected?.models??[]:globalModels;
  const model=models.find(m=>m.modelRef===pick?.model);
  const effort=model?.efforts.find(e=>e===pick?.effort);
  const changedConfig=fixed ? !selected||fixed.revision!==selected.revision||!selected.models.length :
    !!pick?.model && (pick.selectedFrom!==cc?.revision || pick.route!==cc?.hostRouteRevision);
  const warning=scope&&cc&&cc.backendStoreId!==scope?'STORE_IDENTITY_CHANGED':
    (fixed||pick?.selectedFrom)&&!cc?'CC_UNSUPPORTED':
    !fixed&&cc?.error?cc.error:changedConfig?'CC_PROVIDER_CHANGED':
    pick?.model&&!model?'MODEL_REF_UNKNOWN':pick?.effort&&!effort?'MODEL_EFFORT_UNSUPPORTED':'';
  const follow=cc?.mode==='proxy'?'经 CC Switch 路由':cc?.mode==='aggregate'?'经 CC Switch 聚合':
    cc?.current?'跟随本机 · '+cc.current:'跟随本机 CLI';
  function choose(next:PickModel){setPick(next);writeLocal(modelKey,next);setNotice('');}
  function selectProvider(ref:string){
    const item=cc?.providers.find(p=>p.ref===ref);
    choose({model:'',effort:'',...(item?{provider:{ref:item.ref,revision:item.revision},providerName:item.name}:{})});
  }
  function selectModel(name:string,level:string){
    choose({...pick,model:name,effort:level,...(!fixed&&cc?{selectedFrom:cc.revision,route:cc.hostRouteRevision}:{})});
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
  // Reconcile an interrupted provider send on remount without sending again.
  useEffect(()=>{
    const request=pending?.request;
    if(!request?.workbenchProvider||!request.backendStoreId||pending?.taskId||sending.has(outKey))return;
    let live=true;
    void window.agentLink.providerReceipt({agentKey:target.agentKey,backendStoreId:request.backendStoreId,requestKey:request.requestKey}).then(reply=>{
      if(!live||!reply.ok||sending.has(outKey)||readOutgoing(outKey,target)?.request.requestKey!==request.requestKey)return;
      if(!target.sessionId)writeLocal(outKey,{request,taskId:reply.data.taskId});
      else{
        if(readLocal(draftKey)===request.text){writeLocal(draftKey,null);setText('');saveOptions({...options,files:[]});}
        writeLocal(outKey,null);
      }
      invalidate();refresh();
    }).catch(()=>{});
    return ()=>{live=false;};
  },[outKey,pending?.request.requestKey]);
  useImperativeHandle(appendQuote,() => (value:string) => {
    if (pending || sending.has(outKey)) return false;
    update((text ? text + '\n\n' : '') + value + '\n');
    return true;
  },[text,pending,outKey]);
  const taskId = pending?.taskId;
  const match = !target.sessionId && taskId ? sessions.find(item => item.taskId === taskId) : undefined;
  useEffect(()=>{
    const request=pending?.request;
    if(!taskId||match||target.sessionId||!request?.workbenchProvider||!request.backendStoreId)return;
    let live=true;
    const backendStoreId=request.backendStoreId;
    const check=async()=>{
      const result=await window.agentLink.providerReceipt({backendStoreId,agentKey:target.agentKey,requestKey:request.requestKey});
      if(!live||!result.ok||!result.data.failed||result.data.taskId!==taskId||readOutgoing(outKey,target)?.taskId!==taskId)return;
      writeLocal(outKey,null);setText(request.text);invalidate();
      setNotice('此轮执行失败，已保留输入。请检查本机 CLI 的登录、模型及 Windows 沙箱是否可用。');
    };
    const timer=setInterval(()=>void check().catch(()=>{}),5000);
    return ()=>{live=false;clearInterval(timer);};
  },[taskId,match?.id,outKey]);
  useEffect(() => {
    if (!match) return;
    // Move navigation first so a crash cannot lose the accepted task binding.
    writeLocal(optionKey,{...options,files:[]});
    const original=pending!.request;
    const pin=original.workbenchProvider;
    if(pin||original.model){
      const saved:PickModel={model:original.model||'',effort:original.effort||'',
        ...(pin?.ref==='follow'?{selectedFrom:pin.revision,route:original.hostRouteRevision}:pin?{provider:pin,providerName:pick?.providerName}:{})};
      if(!writeLocal(storageKey(instance,'model',...prefix,match.id),saved))return;
    }
    writeLocal(storageKey(instance,'input-options',...prefix,match.id),{...options,files:[]});
    writeLocal(modelKey,null);writeLocal(draftIdKey,null);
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
    if(!pending&&cc&&target.sessionId&&!history){setNotice('正在核对原生会话，请等待历史加载。');refresh();return;}
    if(!pending&&(warning||fixed&&!model)){setNotice(errorText(warning||'MODEL_REF_REQUIRED'));return;}
    const request: SendRequest = pending?.request ?? {...target,text,requestKey:'desktop-' + crypto.randomUUID(),
      ...(cc?{workbenchProvider:fixed??{ref:'follow',revision:cc.revision},backendStoreId:cc.backendStoreId,hostRouteRevision:cc.hostRouteRevision}:{}),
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
      const lookup=()=>window.agentLink.providerReceipt({agentKey:request.agentKey,requestKey:request.requestKey,backendStoreId:request.backendStoreId!});
      const prior=pending&&request.workbenchProvider?await lookup():null;
      let result=prior&&(prior.ok||prior.error!=='REQUEST_NOT_FOUND')?prior:await window.agentLink.send(request);
      if(request.workbenchProvider&&!result.ok&&['LINK_TIMEOUT','LINK_UNAVAILABLE','LINK_PROTOCOL'].includes(result.error)){
        const recovered=await lookup();
        if(recovered.ok)result=recovered;
      }
      if (!result.ok) {
        if (['CC_PROVIDER_CHANGED','CC_POLICY_CONFLICT','CC_UNSUPPORTED','CC_CATALOG_UNAVAILABLE','CC_ROUTE_UNAVAILABLE','MODEL_REF_REQUIRED',
          'INVALID_PROVIDER','INVALID_REQUEST','WORKSPACE_OFFLINE','SHARED_SESSION_BUSY','SESSION_NOT_FOUND','SHARED_SESSION_UNSUPPORTED','MODEL_REF_UNKNOWN','MODEL_EFFORT_UNSUPPORTED','ACCESS_POLICY_REQUIRES_IDLE','MODEL_OVERRIDE_REQUIRES_IDLE','WORKBENCH_POLICY_UNAVAILABLE','MATERIAL_UPLOAD_UNCONFIRMED','MATERIAL_SCOPE_MISMATCH'].includes(result.error)) writeLocal(outKey,null);
        if (mounted.current) {setNotice(errorText(result.error));reload();}
        return;
      }
      if (!target.sessionId) writeLocal(outKey,{request,taskId:result.data.taskId});
      else {
        if(readLocal(draftKey)===request.text){
          saveOptions({...options,files:[]});writeLocal(draftKey,null);
        }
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
    <textarea aria-label="消息" placeholder={target.sessionId ? '继续这段对话…' : '想在这个工作区做什么？'}
      value={pending?.request.text ?? text} readOnly={!!pending || working} onChange={event => update(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
          event.preventDefault(); void submit();
        }
      }}/>
    {caps?.desktopComposer && <StudioTools target={target} label={label} caps={caps} options={options} save={saveOptions} text={text} update={update} notice={setNotice} working={working} setWorking={setWorking} locked={!!pending}/>}
    <div className="compose-actions"><small><Icon name="terminal"/> {label} · 本机</small>
      {(caps?.desktopComposer || !target.sessionId) && (cc||fixed||models.length>0) && <div className="model-picks">
        {(cc||fixed)&&<>
          <select aria-label="供应商" disabled={!!pending||running||!cc} value={fixed?.ref||'follow'} onFocus={reload} onChange={e=>selectProvider(e.target.value)}>
            <option value="follow">{follow}</option>
            {fixed&&!selected&&<option value={fixed.ref} disabled>{pick.providerName||'原供应商'} · 不可用</option>}
            {cc?.providers.map(p=><option key={p.ref} value={p.ref} disabled={!p.models.length}>{p.name} · {p.models.length?'仅此会话':'仅支持在 CC Switch 中切换'}</option>)}
          </select>
          <button type="button" title="重新读取 CC Switch" aria-label="刷新供应商" onClick={reload}>刷新</button>
        </>}
        <select aria-label="模型" onFocus={reload} value={pending?.request.model ?? (changedConfig?'':model?.modelRef) ?? ''} disabled={!!pending||running||!!fixed&&changedConfig}
          onChange={e => selectModel(e.target.value,'')}><option value="">选择模型</option>
          {models.map(m => <option key={m.modelRef} value={m.modelRef}>{m.displayName||m.modelRef}</option>)}</select>
        {!!model?.efforts.length && <select aria-label="推理强度" value={pending?.request.effort ?? effort ?? ''} disabled={!!pending||running}
          onChange={e => selectModel(model.modelRef,e.target.value)}><option value="">选择思考强度</option>
          {model.efforts.map(e => <option key={e} value={e}>{levels[e]||e}</option>)}</select>}
      </div>}
      <button className="send" type="submit" disabled={busy || working || !!taskId || !(pending?.request.text ?? text).trim()}>
        <Icon name="send"/>{busy ? '发送中' : taskId ? '已提交' : pending ? '用原请求重试' : '发送'}
      </button>
    </div></form>
    <div className="composer-status" role="status">{warning&&<>{errorText(warning)} {pick?.providerName} {pick?.model} {pick?.effort}
      {fixed&&!!selected?.models.length&&<button disabled={!!pending} onClick={()=>selectProvider(fixed.ref)}>重新选择此供应商</button>}</>}
      {!cc&&['Claude Code','Codex'].includes(label)&&'升级 Windows Link 和 CLI bridge 后可独立选择供应商。'}
      {fixed&&cc?.mode!=='direct'&&'仅此会话直连，可能不计入 CC Switch 代理统计。'}
      {[notice, taskId ? '正在等待新会话出现在 Link 历史中…' :
      pending && !busy ? '上次提交的结果待确认，重试会沿用原请求。' : ''].filter(Boolean).join(' ')}</div>
    {pending && !busy && <div className="pending-actions">
      {confirmClear && <small>请先在 Link 核对结果。清除后，下一次发送将使用新请求。</small>}
      <button type="button" onClick={clearPending}>{confirmClear ? '确认清除本机记录' : '清除待确认记录'}</button>
      {confirmClear && <button type="button" onClick={() => setConfirmClear(false)}>取消</button>}
    </div>}
  </div>;
}
