import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { PiApi, PiAction, PiView } from '../../../electron/shared/piWorkbench';
import {Icon} from '../app/Icon';
import {ReviewPane,restoreSelection,type Location,type ReviewQuote,type Selection} from './ReviewPane';
import {TurnTranscript} from './TurnTranscript';
import {SurfacePane} from './SurfacePane';
import './style.css';

declare global { interface Window { sagePi:PiApi } }
const api = window.sagePi;
const errorText = (e:unknown) => e instanceof Error ? e.message : String(e);
const labels:Record<string,string> = {RUNNING:'运行中',PREPARING:'准备中',SUCCEEDED:'已完成',FAILED:'失败',CANCELLED:'已停止',CONNECTED:'实时连接',RECONNECTING:'正在重连',DISCONNECTED:'已断开',PASSED:'通过',DISPATCHING:'已受理',ACKNOWLEDGED:'已入队',CONSUMED:'已消费',APPLIED:'已生效'};

function App() {
  const [tasks,setTasks]=useState<{taskId:string; projectId:string; state:string}[]>([]);
  const [id,select]=useState('');
  const [error,setError]=useState('');
  const [reload,setReload]=useState(0);
  useEffect(()=>{
    let live=true;
    api.list().then(page=>{
      if(!live) return;
      setTasks(page.items);
      select(old=>old || page.selected || page.items[0]?.taskId || '');
      setError('');
    }).catch(e=>live&&setError(errorText(e)));
    return ()=>{live=false;};
  },[reload]);
  return <div className="layout">
    <header><span className="brand-mark"><Icon name="code" size={18}/></span><b>Sage Code</b><span className="header-divider"/><span>本机工作台</span></header>
    <aside><div className="heading"><h2><Icon name="list" size={15}/>任务</h2><button className="icon" aria-label="刷新任务" onClick={()=>setReload(n=>n+1)}><Icon name="refresh" size={14}/></button></div>
      {tasks.map(t=><button className={'thread '+(id===t.taskId?'selected':'')} key={t.taskId} onClick={()=>select(t.taskId)}>
        <strong><Icon name="folder" size={16}/>{t.projectId}</strong><code>{t.taskId.slice(0,15)}</code></button>)}
      {error && <p role="alert">{error}</p>}</aside>
    {id ? <Thread key={id} taskId={id}/> : <main><h1>等待本机任务</h1><p>通过 Sage Pi CLI 发起任务后刷新列表。</p></main>}
  </div>;
}

function Thread({taskId}:{taskId:string}) {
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
  const [draft,setDraft]=useState('');
  const [reference,setReference]=useState<ReviewQuote|null>(null);
  const [reviewError,setReviewError]=useState('');
  const uncertain=useRef<PiAction|null>(null);
  const [answer,setAnswer]=useState('');
  const [receipt,setReceipt]=useState('');
  const [busy,setBusy]=useState(false);
  const [revision,update]=useState(0);
  const receiptRef=useRef('');
  useEffect(()=>{
    let live=true, reading=false, dirty=true, subscribe=true, cursor=0;
    let tail:{cursor:number;text:string}[]=[];
    let current:PiView|null=null;
    const refresh=async()=>{
      dirty=true;
      if(reading)return;
      reading=true;
      try {
        while(live && dirty) {
          dirty=false;
          const snapshot=await api.snapshot(taskId);
          if(!live)return;
          current=snapshot; cursor=snapshot.cursor;
          tail=tail.filter(d=>d.cursor>cursor);
          setView(snapshot);setPreview((snapshot.preview+tail.map(d=>d.text).join('')).slice(-12000));setError('');
          if(subscribe) {subscribe=false;await api.watch(taskId,cursor);}
          if(receiptRef.current) {
            const op=await api.receipt(taskId,receiptRef.current);
            if(live)setReceipt(labels[op.state]||op.state);
          }
        }
      } catch(e){if(live)setError(errorText(e));}
      finally{reading=false;}
    };
    const off=api.onPush(p=>{
      if(!live||p.taskId!==taskId)return;
      if(p.status) setStatus(labels[p.status]||p.status);
      if(p.status==='RESYNC')subscribe=true;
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
  async function submit(question?:string,value?:string|boolean) {
    if(!view||busy)return;
    const {generation,nativeSessionId,nativeTurnId,targetCommandId}=view;
    const previous=uncertain.current;
    const action:PiAction=!question && previous && previous.text===draft && previous.reviewAnchor===reference?.anchor
      ? previous : {taskId,guard:{generation,nativeSessionId,nativeTurnId,targetCommandId},requestId:crypto.randomUUID(),
          ...(question?{question,answer:value}:{text:draft,reviewAnchor:reference?.anchor,intent:view.canFollowUp?'followUp':'steer'})};
    const {requestId}=action;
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
        const rejected=errorText(e).match(/PI_REJECTED ([A-Z0-9_]+)/)?.[1];
        if(!question && rejected){
          uncertain.current=null;
          setReceipt('未发送');
          setReviewError('Pi 未受理此操作（'+rejected+'），请核对当前任务状态。');
          return;
        }
        try{op=await api.receipt(taskId,requestId);}catch{if(!question)uncertain.current=action;throw e;}
      }
      if(!question){uncertain.current=null;receiptRef.current=requestId;setReceipt(labels[op.state]||op.state);setDraft('');setReference(null);}
      setAnswer('');
    } catch(e){setError(errorText(e));if(!question)setReceipt('待核对');}
    finally{setBusy(false);update(n=>n+1);}
  }
  return <>
    <main className="conversation"><div className="conversation-head"><div><span className="context-title"><Icon name="chat" size={14}/>会话</span><h1>{view?.projectId||'任务'}</h1></div><span className="status">{view ? labels[view.state]||view.state : status}</span></div>
      <div ref={transcript} className="transcript" onScroll={e=>{const el=e.currentTarget;followTail.current=el.scrollHeight-el.clientHeight-el.scrollTop<52;}}>
        {view && !view.messages.length && <p>{view.goal}</p>}
        {view && <TurnTranscript view={view} preview={preview} open={open}/>}
      </div>
      <div className="compose-area">
      {view?.questions.map(q=><section className="question" key={q.inputRequestId}><h2>{q.title}</h2><p>{q.message}</p>
        {q.method==='confirm'?<><button disabled={busy} onClick={()=>submit(q.inputRequestId,true)}>确认继续</button> <button disabled={busy} onClick={()=>submit(q.inputRequestId,false)}>拒绝</button></>:
        q.method==='select'?(q.options||[]).map(o=><button disabled={busy} key={o} onClick={()=>submit(q.inputRequestId,o)}>{o}</button>):
        <><input aria-label="答复" value={answer} onChange={e=>setAnswer(e.target.value)}/><button disabled={busy||!answer.trim()} onClick={()=>submit(q.inputRequestId,answer)}>提交答复</button></>}</section>)}
      <form onSubmit={e=>{e.preventDefault();void submit();}}><label htmlFor="steer">{view?.canFollowUp?'继续同一会话':'补充当前轮'}</label>
        {reference && <div className="review-reference"><span data-testid="review-reference">{reference.label}</span>
          <button type="button" aria-label="移除引用" disabled={busy} onClick={()=>{setReference(null);setReviewError('');}}>移除</button><code>{reference.text}</code></div>}
        {reviewError && <div className="review-error" role="alert">{reviewError} {reference && <button type="button" onClick={()=>choose({scope:'turn',turn:null,file:reference.anchor?.path ?? null})}>查看最新一轮</button>}</div>}
        <textarea ref={input} rows={2} id="steer" value={draft} onChange={e=>setDraft(e.target.value)} disabled={busy||(!view?.canSteer&&!view?.canFollowUp)}/>
        <button className="primary" disabled={busy||(!view?.canSteer&&!view?.canFollowUp)||!draft.trim()}>{view?.canFollowUp?'发送下一轮':'发送纠偏'}</button> <span data-testid="receipt">{receipt}</span></form>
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
