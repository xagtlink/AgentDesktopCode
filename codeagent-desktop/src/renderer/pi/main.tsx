import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { PiApi, PiAction, PiView } from '../../../electron/shared/piWorkbench';
import {Icon} from '../app/Icon';
import {ReviewPane,restoreSelection,type Selection} from './ReviewPane';
import {TurnTranscript} from './TurnTranscript';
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
  const open=useCallback((turn:string,path?:string)=>choose({scope:'turn',turn,file:path || null}),[choose]);
  const input=useRef<HTMLTextAreaElement>(null);
  const transcript=useRef<HTMLDivElement>(null);
  const followTail=useRef(true);
  const [draft,setDraft]=useState('');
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
  const quote=useCallback((line:string)=>{
    const turn=selection.turn ?? view?.targetCommandId;
    const ordinal=view?.reviewTurns?.indexOf(turn ?? '') ?? -1;
    const origin=selection.scope==='workspace'?'工作区':ordinal>=0?'第 '+(ordinal+1)+' 轮':'本轮';
    setDraft(text=>(text?text+'\n\n':'')+origin+' · '+line+'\n');
    requestAnimationFrame(()=>input.current?.focus());
  },[selection.scope,selection.turn,view?.targetCommandId,view?.reviewTurns]);
  async function submit(question?:string,value?:string|boolean) {
    if(!view||busy)return;
    const {generation,nativeSessionId,nativeTurnId,targetCommandId}=view;
    const requestId=crypto.randomUUID();
    const action:PiAction={taskId,guard:{generation,nativeSessionId,nativeTurnId,targetCommandId},requestId,
      ...(question?{question,answer:value}:{text:draft,intent:view.canFollowUp?'followUp':'steer'})};
    setBusy(true);setError('');
    if(!question){setReceipt('已提交');receiptRef.current=requestId;}
    try {
      let op;
      try {op=await api.submit(action);}
      catch(e){try{op=await api.receipt(taskId,requestId);}catch{throw e;}}
      if(!question){setReceipt(labels[op.state]||op.state);setDraft('');}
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
        <textarea ref={input} rows={2} id="steer" value={draft} onChange={e=>setDraft(e.target.value)} disabled={!view?.canSteer&&!view?.canFollowUp}/>
        <button className="primary" disabled={busy||(!view?.canSteer&&!view?.canFollowUp)||!draft.trim()}>{view?.canFollowUp?'发送下一轮':'发送纠偏'}</button> <span data-testid="receipt">{receipt}</span></form>
      <details className="identity"><summary>会话信息 · {status}</summary><code data-testid="identity">{JSON.stringify({taskId,storeId:view?.storeId,turn:view?.targetCommandId,segment:view?.segmentId,session:view?.nativeSessionId,model:view?.model},null,2)}</code></details>
      {view?.reason&&<p>{view.reason}</p>}{error&&<p role="alert">{error} <button onClick={()=>update(n=>n+1)}>重连</button></p>}
      </div>
    </main>
    {view && <ReviewPane api={api} view={view} selection={selection} choose={choose} onQuote={view.canSteer||view.canFollowUp?quote:undefined}/>}

  </>;
}
createRoot(document.getElementById('pi-root')!).render(<App/>);
