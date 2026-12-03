import {useCallback,useEffect,useRef,useState} from 'react';
import type {PiApi,SurfaceAction,SurfaceInfo,SurfaceKind,SurfaceObservation,WindowTarget} from '../../../electron/shared/piWorkbench';

const errors:Record<string,string>={HUMAN_IN_CONTROL:'当前由人控制',SURFACE_TARGET_CHANGED:'目标已更换，请刷新后重试',OBSERVATION_EXPIRED:'页面已变化，请重新观察',WINDOW_CHANGED:'授权的窗口已关闭或发生变化',INPUT_NOT_GRANTED:'此窗口当前为只读',WINDOW_ALREADY_SHARED:'此窗口正被另一条任务使用',SURFACE_BUSY:'上一步操作仍在执行',DESKTOP_LOCKED:'请先解锁 Windows 桌面',CHROMIUM_INSTALL_REQUIRED:'请在 Pi 安装目录运行 npx playwright install chromium',LOCAL_DEV_URL_REQUIRED:'请输入带端口的本机开发服务地址',WINDOWS_DESKTOP_REQUIRED:'此版本的原生窗口功能需要 Windows',SURFACE_OPERATION_UNCONFIRMED:'操作结果待核对，请重新观察',CONTROL_CHANGED:'控制权已更换，请重新观察'};
function message(e:unknown){const raw=e instanceof Error?e.message:String(e);return Object.entries(errors).find(([k])=>raw.includes(k))?.[1]||raw;}
export function SurfacePane({api,task,turn,kind}:{api:PiApi;task:string;turn:string;kind:SurfaceKind}){
  const [surface,setSurface]=useState<SurfaceInfo|null>(null);
  const [observation,setObservation]=useState<SurfaceObservation|null>(null);
  const [address,setAddress]=useState('');
  const [targets,setTargets]=useState<WindowTarget[]>([]);
  const [selected,select]=useState('');
  const [allowInput,permit]=useState(false);
  const [text,setText]=useState('');
  const [jpeg,setFrame]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [ready,setReady]=useState(false);
  const live=useRef(false);
  const sequence=useRef(0);
  const reload=useCallback(async()=>{
    const token=++sequence.current;
    try{
      const current=(await api.surfaces(task)).find(s=>s.kind===kind)||null;
      if(live.current && token===sequence.current){setSurface(current);setReady(true);}
    }catch(e){if(live.current)setError(message(e));}
  },[api,task,kind]);
  useEffect(()=>{
    live.current=true;void reload();
    const off=api.onPush(push=>{if(push.taskId===task && (push.surfaceChanged||push.status==='CONNECTED'))void reload();});
    return ()=>{live.current=false;off();};
  },[api,task,reload]);
  const session=surface?.session;
  useEffect(()=>{
    setFrame('');
    if(kind!=='browser'||!session)return;
    let watching=true;
    const off=api.onFrame(f=>{
      if(f.task!==task||f.session!==session)return;
      if(f.jpeg)setFrame(f.jpeg);
      if(f.closed){setFrame('');void reload();}
    });
    void api.frames(task,session).catch(e=>{if(watching)setError(message(e));});
    return ()=>{watching=false;off();void api.frames(task,null).catch(()=>{});};
  },[api,task,kind,session,reload]);
  const observed=observation && surface && observation.session===surface.session && observation.epoch===surface.epoch ? observation:null;
  async function act(action:SurfaceAction['action'],data:Partial<SurfaceAction>={}){
    if(busy)return;
    setBusy(true);setError('');
    try{
      const result=await api.surfaceAction(task,crypto.randomUUID(),{kind,action,turn,session:surface?.session,epoch:surface?.epoch,observation:observed?.observation,...data});
      if(live.current){setObservation(result?.observation?result:null);if(result?.session)setSurface(result);}
      if(live.current && (action==='open'||action==='take') && result.session){
        const observed=await api.surfaceAction(task,crypto.randomUUID(),{kind,action:'observe',turn,session:result.session,epoch:result.epoch});
        if(live.current)setObservation(observed);
      }
    }catch(e){if(live.current){setError(message(e));setObservation(null);}}
    finally{if(live.current){setBusy(false);void reload();}}
  }
  async function list(){
    setBusy(true);setError('');
    try{const items=await api.windows(task);if(live.current){setTargets(items);select('');}}
    catch(e){if(live.current)setError(message(e));}finally{if(live.current)setBusy(false);}
  }
  const canAct=!!surface?.mine && !busy;
  return <section className="surface-pane" aria-label={kind==='browser'?'任务浏览器':'原生窗口'}>
    {!ready&&!error&&<p role="status">正在连接 Pi…</p>}
    {ready&&!surface && (kind==='browser'?<form onSubmit={e=>{e.preventDefault();void act('open',{url:address});}}>
      <label>开发服务地址<input aria-label="开发服务地址" type="url" placeholder="http://localhost:5173" required value={address} onChange={e=>setAddress(e.target.value)}/></label>
      <button className="primary" disabled={busy}>打开任务浏览器</button></form>:<>
      <button disabled={busy} onClick={list}>查找 Windows 窗口</button>
      {targets.length>0&&<><label>测试窗口<select value={selected} onChange={e=>select(e.target.value)}><option value="">选择窗口</option>
        {targets.map((w,i)=><option key={w.pid+'/'+w.windowId} value={i}>{w.title} · {w.appName} · {w.windowId}</option>)}</select></label>
        <label><input type="checkbox" checked={allowInput} onChange={e=>permit(e.target.checked)}/>允许点击此窗口的控件</label>
        <button disabled={busy||selected===''} onClick={()=>void act('open',{target:targets[Number(selected)],allowInput})}>共享此窗口十分钟</button></>}
    </>)}
    {surface&&<><div className="surface-head"><strong>{surface.title}</strong><span>{surface.owner==='pi'?'Pi 在控制':surface.mine?'你在控制':'其他窗口在控制'}</span></div>
      <div className="surface-actions"><button disabled={busy} onClick={()=>void act(surface.mine?'give':'take')}>{surface.mine?'交给 Pi':'接手'}</button>
        <button disabled={!canAct} onClick={()=>void act('observe')}>观察控件</button><button disabled={busy} onClick={()=>void act('close')}>结束共享</button></div>
      {kind==='browser'&&(jpeg?<img className="page-frame" alt="任务浏览器实时画面" src={'data:image/jpeg;base64,'+jpeg}
        onClick={e=>{if(!canAct||!observed?.observation)return;const r=e.currentTarget.getBoundingClientRect();void act('point',{x:Math.min(959,Math.floor((e.clientX-r.left)*960/r.width)),y:Math.min(599,Math.floor((e.clientY-r.top)*600/r.height))});}}/>:<p role="status">等待页面画面…</p>)}
      {observed&&<>{observed.url&&<small>{observed.url}</small>}{observed.text&&<p className="surface-text">{observed.text}</p>}
        {kind==='browser'&&<label>填写内容<input value={text} onChange={e=>setText(e.target.value)}/></label>}
        <ul>{observed.elements?.map(el=><li key={el.id}><span><small>{el.role}</small> {el.label}</span>
          {canAct && surface.allowInput && el.actionable!==false && <button onClick={()=>void act('click',{element:el.id})}>点击</button>}
          {kind==='browser' && canAct && ['input','textarea','textbox'].includes(el.role)&&<button onClick={()=>void act('fill',{element:el.id,text})}>填写</button>}</li>)}</ul></>}
    </>}
    {busy&&<p role="status">正在执行…</p>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
