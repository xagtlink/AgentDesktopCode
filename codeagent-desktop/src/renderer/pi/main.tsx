import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { PiApi, PiAction, PiView, PiReview } from '../../../electron/shared/piWorkbench';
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
    <header><b>Sage Code</b><span>本机 Pi 工作台</span></header>
    <aside><div className="heading"><h2>任务</h2><button onClick={()=>setReload(n=>n+1)}>刷新</button></div>
      {tasks.map(t=><button className={'thread '+(id===t.taskId?'selected':'')} key={t.taskId} onClick={()=>select(t.taskId)}>
        <strong>{t.projectId}</strong><code>{t.taskId}</code></button>)}
      {error && <p role="alert">{error}</p>}</aside>
    {id ? <Thread key={id} taskId={id}/> : <main><h1>等待本机任务</h1><p>通过 Sage Pi CLI 发起任务后刷新列表。</p></main>}
  </div>;
}

function Thread({taskId}:{taskId:string}) {
  const [view,setView]=useState<PiView|null>(null);
  const [preview,setPreview]=useState('');
  const [status,setStatus]=useState('连接中');
  const [error,setError]=useState('');
  const [loadedReview,setReview]=useState<PiReview|null>(null);
  const [pinnedTurn,setPinnedTurn]=useState('');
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

  const settled=view?.state==='SUCCEEDED'||view?.state==='FAILED'||view?.state==='CANCELLED';
  const turnHistory = view?.reviewTurns;
  const selectedTurn = pinnedTurn || view?.targetCommandId;
  const canReview = !!selectedTurn && (selectedTurn !== view?.targetCommandId || settled);
  const review = canReview && loadedReview?.turn === selectedTurn ? loadedReview : null;
  const supportsTurnReview = Array.isArray(turnHistory);
  useEffect(()=>{
    let live=true;
    setReview(null);
    if(!canReview)return;
    api.review(taskId,supportsTurnReview ? selectedTurn : undefined)
      .then(r=>{if(live)setReview(r);}).catch(e=>{if(live)setError(errorText(e));});
    return ()=>{live=false;};
  },[taskId,canReview,supportsTurnReview,selectedTurn,revision]);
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
    <main><div className="heading"><h1>{view?.projectId||'任务'}</h1><span className="status">{view ? labels[view.state]||view.state : status}</span></div>
      <p className="goal">{view?.goal}</p>
      <details className="identity"><summary>会话身份 · {status}</summary><code data-testid="identity">{JSON.stringify({taskId,storeId:view?.storeId,turn:view?.targetCommandId,segment:view?.segmentId,session:view?.nativeSessionId,model:view?.model},null,2)}</code></details>
      <section aria-label="执行时间线"><h2>执行时间线</h2>{view?.activity.map(e=><div className="event" key={e.cursor}>
        <span>{e.kind==='TOOL_START'?'执行':e.kind==='TOOL_END'?(e.isError?'失败':'返回'):e.kind}</span>
        <b>{e.toolName}</b> {e.detail || (e.kind==='INPUT_ACCEPTED'?e.requestKey:'')}</div>)}</section>
      <section aria-label="消息">{view?.messages.map((m,i)=><div className="message" key={i}><b>{m.role==='user'?'你':'Sage Pi'}</b><p>{m.text}</p></div>)}
        {preview && <p className="live">{preview}</p>}</section>
      {view?.questions.map(q=><section className="question" key={q.inputRequestId}><h2>{q.title}</h2><p>{q.message}</p>
        {q.method==='confirm'?<><button disabled={busy} onClick={()=>submit(q.inputRequestId,true)}>确认继续</button> <button disabled={busy} onClick={()=>submit(q.inputRequestId,false)}>拒绝</button></>:
        q.method==='select'?(q.options||[]).map(o=><button disabled={busy} key={o} onClick={()=>submit(q.inputRequestId,o)}>{o}</button>):
        <><input aria-label="答复" value={answer} onChange={e=>setAnswer(e.target.value)}/><button disabled={busy||!answer.trim()} onClick={()=>submit(q.inputRequestId,answer)}>提交答复</button></>}</section>)}
      <form onSubmit={e=>{e.preventDefault();void submit();}}><label htmlFor="steer">{view?.canFollowUp?'继续同一会话':'补充当前轮'}</label>
        <textarea id="steer" value={draft} onChange={e=>setDraft(e.target.value)} disabled={!view?.canSteer&&!view?.canFollowUp}/>
        <button className="primary" disabled={busy||(!view?.canSteer&&!view?.canFollowUp)||!draft.trim()}>{view?.canFollowUp?'发送下一轮':'发送纠偏'}</button> <span data-testid="receipt">{receipt}</span></form>
      {view?.reason&&<p>{view.reason}</p>}{error&&<p role="alert">{error} <button onClick={()=>update(n=>n+1)}>重连</button></p>}
    </main>
    <article><div className="heading"><h2>工作区审阅</h2><button onClick={()=>update(n=>n+1)}>刷新</button></div>
      {supportsTurnReview && <label>审阅轮次 <select aria-label="审阅轮次" value={selectedTurn || ''} onChange={e=>setPinnedTurn(e.target.value === view?.targetCommandId ? '' : e.target.value)}>
        {turnHistory.map((turn,i)=><option key={turn} value={turn}>第 {i+1} 轮{turn===view?.targetCommandId?' · 当前':''}</option>)}
      </select></label>}
      <h3>测试结果</h3><div data-testid="tests">{review?.tests.map(t=><details key={t.id}><summary><b>{labels[t.status]||t.status}</b> · {t.command}</summary><pre>{t.output}</pre></details>)}
        {!review?.tests.length&&<p>{review?'本轮没有已记录的测试命令':canReview?'正在读取本轮测试记录':'完成后显示本轮的测试命令及输出'}</p>}</div>
      <h3>Diff</h3>{review && <small>{review.scope==='TURN'?'本轮开始至结束':'相对任务起点'} {review.baseline.slice(0,10)}{review.bounded || review.coverage==='PARTIAL'?' · 采集范围受限':''}</small>}
      <div data-testid="diff">{review?.files.map(f=><details key={f.path} open><summary>{f.path}</summary><pre>{f.patch ? f.patch.split('\n').map((line,index) => {
        const kind = line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : undefined;
        return <span key={index} className={kind}>{line}{'\n'}</span>;
      }) : f.status}</pre></details>)}
        {!review?.files.length&&<p>{review?.coverage==='UNAVAILABLE'?'此轮缺少可核验的边界快照':review?.coverage==='PENDING'?'本轮正在执行':review?'无可显示的文件变更':'等待本轮审阅结果'}</p>}</div>
    </article>
  </>;
}
createRoot(document.getElementById('pi-root')!).render(<App/>);
