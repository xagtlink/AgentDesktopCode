import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { PiApi, PiAction, PiView, PiActivity, PiTaskSummary } from '../../../electron/shared/piWorkbench';
import {Icon} from '../app/Icon';
import {ReviewPane,restoreSelection,type Location,type ReviewQuote,type Selection} from './ReviewPane';
import {TurnTranscript} from './TurnTranscript';
import {SurfacePane} from './SurfacePane';
import {NewTask,explain} from './NewTask';
import {MemberBar} from './MemberBar';
import './style.css';

declare global { interface Window { sagePi:PiApi } }
const api = window.sagePi;
const errorText=explain;
const labels:Record<string,string> = {QUEUED:'已排队',UNKNOWN:'待核对',RUNNING:'运行中',PREPARING:'准备中',SUCCEEDED:'已完成',FAILED:'失败',CANCELLED:'已停止',CONNECTED:'实时连接',RECONNECTING:'正在重连',DISCONNECTED:'已断开',PASSED:'通过',DISPATCHING:'已受理',ACKNOWLEDGED:'已入队',CONSUMED:'已消费',APPLIED:'已生效'};

function App() {
  const [tasks,setTasks]=useState<PiTaskSummary[]>([]);
  const [seed,setSeed]=useState<string>();
  const [home,setHome]=useState(false);
  const [store,setStore]=useState('');
  const [pages,setPages]=useState(1),[more,setMore]=useState(false);
  const [id,select]=useState('');
  const initialized=useRef(false);
  const [error,setError]=useState('');
  const [reload,setReload]=useState(0);
  useEffect(()=>{
    let live=true;
    let reading=false,dirty=true,timer:ReturnType<typeof setTimeout>|undefined;
    async function refresh(){
      dirty=true;if(reading)return;reading=true;
      try{while(live&&dirty){
        dirty=false;
        const page=await api.list();
        let cursor=page.nextCursor;
        const items=[...page.items];
        for(let i=1;i<pages&&cursor;i++){const next=await api.list(cursor);items.push(...next.items);cursor=next.nextCursor;}
        if(!live)return;
        const remembered=localStorage.getItem('sage.pi.selected/'+page.storeId);
        const unique=new Map([...items,...(page.pending||[])].map(t=>[t.taskId,t]));
        setTasks([...unique.values()].sort((a,b)=>Number(!!b.hasPendingInput)-Number(!!a.hasPendingInput)));setMore(!!cursor);setStore(page.storeId);
        if(!initialized.current){
          initialized.current=true;
          select(old=>old || page.selected || remembered || items[0]?.taskId || '');
        }
        setError('');
      }}catch(e){if(live){setError(errorText(e));timer=setTimeout(refresh,8000);}}finally{reading=false;}
    }
    const off=api.onDirectory(()=>void refresh());void refresh();
    return ()=>{live=false;clearTimeout(timer);off();};
  },[reload,pages]);
  function enter(task:string){setHome(false);select(task);if(store)localStorage.setItem('sage.pi.selected/'+store,task);}
  return <div className="layout">
    <header><span className="brand-mark"><Icon name="code" size={18}/></span><b>Sage Code</b><span className="header-divider"/><span>本机工作台</span><MemberBar api={api} onChanged={()=>setReload(n=>n+1)}/></header>
    <aside><div className="heading"><h2><Icon name="list" size={15}/>任务</h2><button className="icon" aria-label="刷新任务" onClick={()=>setReload(n=>n+1)}><Icon name="refresh" size={14}/></button></div>
      <button className="new-thread" onClick={()=>{setSeed(undefined);setHome(true);}}>＋ 新建任务</button>
      {tasks.map(t=><button className={'thread '+(id===t.taskId?'selected':'')} key={t.taskId} onClick={()=>enter(t.taskId)}>
        <strong title={t.title||t.projectName||t.projectId}>{t.title||t.projectName||t.projectId}</strong><small>{t.projectName||t.projectId} · {t.hasPendingInput?'需要你决定':labels[t.state]||t.state}</small></button>)}
      {more&&<button onClick={()=>setPages(p=>p+1)}>更多任务</button>}{error && <p role="alert" className="pi-offline">{error}（自动重连中）<button onClick={()=>setReload(n=>n+1)}>立即重试</button></p>}</aside>
    {id&&!home ? <Thread key={store+id} taskId={id} store={store} onNew={project=>{setSeed(project);setHome(true);}}/> : <NewTask key={store+(seed||'')} api={api} store={store}
      seed={seed?{projectId:seed,name:tasks.find(t=>t.projectId===seed)?.projectName||seed,hasUncommittedChanges:false}:undefined} onCreated={task=>{enter(task);setReload(n=>n+1);}}/>}
  </div>;
}

interface QueueSubmission {
  action: PiAction & { intent: 'enqueue'; text: string };
  confirmed: boolean;
}

function readQueueSubmission(key: string, taskId: string): QueueSubmission | null {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null') as QueueSubmission | null;
    return saved?.action?.taskId === taskId && saved.action.intent === 'enqueue' && typeof saved.action.text === 'string'
      && typeof saved.action.requestId === 'string' ? saved : null;
  } catch { return null; }
}

function Thread({taskId,store,onNew}:{taskId:string;store:string;onNew:(project:string)=>void}) {
  const [view,setView]=useState<PiView|null>(null);
  const [preview,setPreview]=useState('');
  const [status,setStatus]=useState('连接中');
  const [error,setError]=useState('');
  const key=view ? 'sage.pi.review/2/'+view.storeId+'/'+taskId : '';
  const restored=useMemo(()=>restoreSelection(key),[key]);
  const [chosen,setChosen]=useState<{key:string;value:Selection}|null>(null);
  const selection=chosen?.key===key ? chosen.value : restored;
  const choose=useCallback((value:Selection)=>{
    setChosen({key,value});
    try {if(key)localStorage.setItem(key,JSON.stringify(value));} catch { /* Optional UI preferences. */ }
  },[key]);
  const [pane,setPane]=useState<'diff'|'browser'|'window'>('diff');
  const open=useCallback((turn:string,path?:string,location?:Location)=>{setPane('diff');choose({scope:'turn',turn,file:path || null,location});},[choose]);
  const input=useRef<HTMLTextAreaElement>(null);
  const transcript=useRef<HTMLDivElement>(null);
  const followTail=useRef(true);
  const draftKey='sage.pi.draft/'+store+'/'+taskId;
  const [draft,setDraft]=useState(()=>localStorage.getItem(draftKey)||'');
  useEffect(()=>{if(draft)localStorage.setItem(draftKey,draft);else localStorage.removeItem(draftKey);},[draftKey,draft]);
  const [reference,setReference]=useState<ReviewQuote|null>(null);
  const [reviewError,setReviewError]=useState('');
  const uncertain=useRef<PiAction|null>(null);
  const [answer,setAnswer]=useState('');
  const queueKey = 'sage.pi.queue-submission/'+store+'/'+taskId;
  const [queueSubmission,setQueueSubmission] = useState(() => readQueueSubmission(queueKey,taskId));
  const [receipt,setReceipt]=useState(queueSubmission?'待核对':'');
  const [busy,setBusy]=useState(false);
  const [revision,update]=useState(0);
  const receiptRef=useRef(queueSubmission?.action.requestId || '');
  const recoveredDraft = queueSubmission && !queueSubmission.confirmed && queueSubmission.action.text === draft && !reference;
  function saveQueueSubmission(value: QueueSubmission | null) {
    if (value) localStorage.setItem(queueKey, JSON.stringify(value));
    else localStorage.removeItem(queueKey);
    setQueueSubmission(value);
  }
  useEffect(()=>{
    let live=true, reading=false, dirty=true, subscribe=true, cursor=0;
    let tail:{cursor:number;text:string}[]=[];
    let current:PiView|null=null;
    let tools:PiActivity[]=[];
    const refresh=async()=>{
      dirty=true;
      if(reading)return;
      reading=true;
      try {
        while(live && dirty) {
          dirty=false;
          const snapshot=await api.snapshot(taskId);
          if(!live)return;
          cursor=snapshot.cursor;tools=tools.filter(t=>Number(t.cursor)>cursor);
          if(tools.length)snapshot.recentTools=[...(snapshot.recentTools||[]),...tools].slice(-120);
          current=snapshot;
          tail=tail.filter(d=>d.cursor>cursor);
          setView(snapshot);setPreview((snapshot.preview+tail.map(d=>d.text).join('')).slice(-12000));setError('');
          if(subscribe) {subscribe=false;await api.watch(taskId,cursor);}
          if(receiptRef.current) {
            const requestKey = receiptRef.current;
            try {
              const op=await api.receipt(taskId,requestKey);
              if(live && receiptRef.current===requestKey)setReceipt(labels[op.state]||op.state);
            } catch {
              if(live && receiptRef.current===requestKey)setReceipt('待核对');
            }
          }
        }
      } catch(e){if(live)setError(errorText(e));}
      finally{reading=false;}
    };
    const off=api.onPush(p=>{
      if(!live||p.taskId!==taskId)return;
      if(p.status) setStatus(labels[p.status]||p.status);
      if(p.status==='RESYNC')subscribe=true;
      if(p.tools?.length){const fresh=p.tools.filter(t=>Number(t.cursor)>cursor);tools=tools.concat(fresh).slice(-120);setView(v=>v?{...v,recentTools:[...(v.recentTools||[]),...fresh].slice(-120)}:v);}
      if(p.deltas?.length) {
        tail.push(...p.deltas.filter(d=>d.cursor>cursor));
        if(tail.length>2500){void refresh();}
        setPreview(((current?.preview||'')+tail.map(d=>d.text).join('')).slice(-12000));
      }
      if(p.refresh)void refresh();
    });
    void refresh();
    return ()=>{live=false;off();};
  },[taskId,revision]);

  useEffect(()=>{
    const el=transcript.current;
    if(el && followTail.current)el.scrollTop=el.scrollHeight;
  },[view?.cursor,preview]);
  const quote=useCallback((value:ReviewQuote)=>{
    setReviewError('');
    setReceipt('');
    setReference(value.anchor ? value : null);
    if (!value.anchor) setDraft(text=>(text?text+'\n\n':'')+value.label+'（文本摘录）\n> '+value.text+'\n');
    requestAnimationFrame(()=>input.current?.focus());
  },[]);
  async function submit(question?:string,value?:string|boolean,intent:PiAction['intent']=view?.canFollowUp?'followUp':'steer',retry?:QueueSubmission['action']) {
    if(!view||busy)return;
    const {generation,nativeSessionId,nativeTurnId,targetCommandId}=view;
    const previous=uncertain.current;
    const recovered = !question && intent!=='stop' && recoveredDraft ? queueSubmission.action : undefined;
    const retryExisting = retry || recovered;
    const action:PiAction = retryExisting ?? (!question && previous && previous.intent===intent && previous.text===draft && previous.reviewAnchor===reference?.anchor
      ? previous : {taskId,guard:{generation,nativeSessionId,nativeTurnId,targetCommandId},requestId:crypto.randomUUID(),
          ...(question?{question,answer:value}:{text:draft,reviewAnchor:reference?.anchor,intent})});
    const {requestId}=action;
    const queuedAction = action.intent==='enqueue' && typeof action.text==='string'
      ? {...action,intent:'enqueue' as const,text:action.text} : null;
    if (queuedAction && !retryExisting) {
      try {
        // The request key and original turn guard must survive before the host can accept the request.
        saveQueueSubmission({action:queuedAction,confirmed:false});
      } catch {
        setError('无法保存排队请求，请检查桌面存储后重试。');
        return;
      }
    }
    setBusy(true);setError('');
    if(!question){setReceipt('已提交');setReviewError('');receiptRef.current='';}
    try {
      let op;
      try {op=await api.submit(action);}
      catch(e){
        const anchorError=errorText(e).match(/\b(REVIEW_ANCHOR_(?:STALE|INVALID|UNAVAILABLE)|TURN_NOT_FOUND)\b/)?.[1];
        if(!question && action.reviewAnchor && anchorError){
          uncertain.current=null;
          setReceipt('未发送');
          setReviewError(anchorError==='REVIEW_ANCHOR_STALE'?'文件已变化，请重新选择要评论的行。':'无法核验此引用，请重新选择要评论的行。');
          return;
        }
        const rejected=String(e).match(/PI_REJECTED ([A-Z0-9_]+)/)?.[1];
        if(!question && rejected){
          uncertain.current=null;
          setReceipt('未发送');
          if(queuedAction)saveQueueSubmission(null);
          setReviewError(rejected.startsWith('MODEL_')?errorText(e):'Pi 未受理此操作（'+rejected+'），请核对当前任务状态。');
          return;
        }
        try{op=await api.receipt(taskId,requestId);}catch{
          if(!question) {
            if(queuedAction)receiptRef.current=requestId;
            else uncertain.current=action;
          }
          throw e;
        }
      }
      if(!question){
        uncertain.current=null;receiptRef.current=requestId;setReceipt(labels[op.state]||op.state);
        if(queuedAction) {
          if(draft===queuedAction.text) {
            localStorage.removeItem(draftKey);
            setDraft('');
          }
          saveQueueSubmission({action:queuedAction,confirmed:true});
        } else if(intent!=='stop') {setDraft('');setReference(null);}
      }
      setAnswer('');
    } catch(e){setError(errorText(e));if(!question)setReceipt('待核对');}
    finally{setBusy(false);update(n=>n+1);}
  }
  return <>
    <main className="conversation"><div className="conversation-head"><div><span className="context-title"><Icon name="chat" size={14}/>会话</span><h1>{view?.goal?.split('\n')[0]?.slice(0,100)||'任务'}</h1>
      {view?.binding&&<div className="task-binding">已绑定 · {view.binding.providerName||view.binding.source} / {view.binding.configuredModel}
        {view.binding.actualModel&&<> · 本轮实际 · {view.binding.actualModel}{view.binding.actualEffort?' · '+view.binding.actualEffort:''}</>}
        {view.binding.state==='unavailable'&&<strong> 原模型配置失效，请恢复后再续聊。</strong>}
        <button onClick={()=>onNew(view.projectId)}>同项目新建任务</button></div>}
      </div><span className="status">{view ? labels[view.state]||view.state : status}</span></div>
      <div ref={transcript} className="transcript" onScroll={e=>{const el=e.currentTarget;followTail.current=el.scrollHeight-el.clientHeight-el.scrollTop<52;}}>
        {view && !view.messages.length && <p>{view.goal}</p>}
        {view && <TurnTranscript view={view} preview={preview} open={open}/>}
      </div>
      <div className="compose-area">
      {view?.questions.map(q=><section className="question" key={q.inputRequestId}><h2>{q.title}</h2><p>{q.message}</p>
        {q.method==='confirm'?<><button disabled={busy} onClick={()=>submit(q.inputRequestId,true)}>确认继续</button> <button disabled={busy} onClick={()=>submit(q.inputRequestId,false)}>拒绝</button></>:
        q.method==='select'?(q.options||[]).map(o=><button disabled={busy} key={o} onClick={()=>submit(q.inputRequestId,o)}>{o}</button>):
        <><input aria-label="答复" value={answer} onChange={e=>setAnswer(e.target.value)}/><button disabled={busy||!answer.trim()} onClick={()=>submit(q.inputRequestId,answer)}>提交答复</button></>}</section>)}
      {view?.heldTurns?.map(q=><p key={q.requestKey} className="turn-queue">配置变化，未发送 · {q.text} <button onClick={()=>setDraft(v=>v?v+'\\n'+q.text:q.text)}>取回文字</button></p>)}
      {!!view?.queuedTurns?.length&&<ol className="turn-queue" aria-label="下一轮队列">{view.queuedTurns.map(q=><li key={q.requestKey}>待执行 · {q.text}</li>)}</ol>}
      <form onSubmit={e=>{e.preventDefault();void submit();}}><label htmlFor="steer">{view?.canFollowUp?'继续同一会话':'补充当前轮'}</label>
        {reference && <div className="review-reference"><span data-testid="review-reference">{reference.label}</span>
          <button type="button" aria-label="移除引用" disabled={busy} onClick={()=>{setReference(null);setReviewError('');}}>移除</button><code>{reference.text}</code></div>}
        {reviewError && <div className="review-error" role="alert">{reviewError} {reference && <button type="button" onClick={()=>choose({scope:'turn',turn:null,file:reference.anchor?.path ?? null})}>查看最新一轮</button>}</div>}
        <textarea ref={input} rows={2} id="steer" value={draft} onChange={e=>setDraft(e.target.value)} disabled={busy||(!view?.canSteer&&!view?.canFollowUp)}/>
        <button className="primary" disabled={busy||!!recoveredDraft||(!view?.canSteer&&!view?.canFollowUp)||!draft.trim()}>{view?.canFollowUp?'发送下一轮':'发送纠偏'}</button> {view?.canSteer&&<button type="button" disabled={busy||!draft.trim()||!!reference} onClick={()=>void submit(undefined,undefined,'enqueue')}>排入下一轮</button>} {view?.canStop&&<button type="button" disabled={busy} onClick={()=>void submit(undefined,undefined,'stop')}>停止运行</button>} {queueSubmission&&!queueSubmission.confirmed&&(!recoveredDraft||!view?.canSteer)&&<button type="button" disabled={busy||!view} onClick={()=>void submit(undefined,undefined,'enqueue',queueSubmission.action)}>核对排队回执</button>} <span role="status" data-testid="receipt">{receipt}</span></form>
      <details className="identity"><summary>会话信息 · {status}</summary><code data-testid="identity">{JSON.stringify({taskId,storeId:view?.storeId,turn:view?.targetCommandId,segment:view?.segmentId,session:view?.nativeSessionId,model:view?.model},null,2)}</code></details>
      {view?.reason&&<p>{view.reason}</p>}{error&&<p role="alert">{error} <button onClick={()=>update(n=>n+1)}>重连</button></p>}
      </div>
    </main>
    {view && <div className="workpane">{view.supportsSurfaces && <nav aria-label="工作区面板">{(['diff','browser','window'] as const).map((p,i)=><button key={p} aria-pressed={pane===p} onClick={()=>setPane(p)}>{['Diff','浏览器','原生窗口'][i]}</button>)}</nav>}
      {pane==='diff' || !view.supportsSurfaces ? <ReviewPane api={api} view={view} selection={selection} choose={choose} onQuote={!busy&&(view.canSteer||view.canFollowUp)?quote:undefined}/> : <SurfacePane key={pane} api={api} task={taskId} turn={view.targetCommandId} kind={pane}/>}
    </div>}

  </>;
}
createRoot(document.getElementById('pi-root')!).render(<App/>);
