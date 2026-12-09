import {memo,useMemo,useState} from 'react';
import {ContentRenderer} from '../app/ContentRenderer';
import {Icon} from '../app/Icon';
import type {PiActivity,PiReviewSummary,PiView} from '../../../electron/shared/piWorkbench';
import type {Location} from './ReviewPane';
type OpenReview=(turn:string,path?:string,location?:Location)=>void;

function Messages({items,turns,open}:{items:PiView['messages'];turns:string[];open:OpenReview}) {
  return <>{items.map((m,i)=><div className={'message '+(m.role==='user'?'user':'assistant')} key={i}>
    <b className="author">{m.role==='user'?'你':'Sage Pi'}</b>
    {m.reviewAnchor && <button className="review-source" onClick={()=>{const a=m.reviewAnchor!;open(a.turn,a.path,{side:a.side,line:a.line});}}>第 {turns.indexOf(m.reviewAnchor.turn)+1} 轮 · {m.reviewAnchor.path}:{m.reviewAnchor.line}{m.reviewAnchor.side==='old'?'（原文件）':''}</button>}
    {m.role==='user'?<p>{m.text}</p>:<ContentRenderer text={m.text}/>}
  </div>)}</>;
}

function ChangeCard({summary,n,open}:{summary:PiReviewSummary;n:number;open:(turn:string,path?:string)=>void}) {
  return <div className="change-card">
    <button className="card-action" aria-label={'审阅第 '+n+' 轮变更'} onClick={()=>open(summary.turn)}>
      <Icon name="branch" size={17}/><strong>{summary.coverage==='UNAVAILABLE'?'轮次记录':summary.files+' 个变更文件'}</strong>
      {summary.files>0 && <span className="counts"><b>+{summary.added}</b> <i>−{summary.removed}</i></span>}
      <span className="card-link">审阅 ›</span></button>
    {(summary.paths.length>0 || summary.tests>0) && <div className="card-files">
      {summary.paths.map(path=><button key={path} title={path} onClick={()=>open(summary.turn,path)}>{path.split('/').pop()}</button>)}
      {summary.tests>0 && <span className={'test-caption '+(summary.latestTest==='PASSED'?'pass':'fail')}>最近测试{summary.latestTest==='PASSED'?'通过':summary.latestTest==='FAILED'?'失败':'执行中'}</span>}</div>}
  </div>;
}

function ToolSteps({events,running}:{events:PiActivity[];running:boolean}){
  const steps=new Map<string,{start?:PiActivity;end?:PiActivity}>();
  for(const event of events){
    if(event.kind!=='TOOL_START'&&event.kind!=='TOOL_END')continue;
    const key=event.toolCallId||event.cursor,step=steps.get(key)||{};
    if(event.kind==='TOOL_START')step.start=event;else step.end=event;
    steps.set(key,step);
  }
  const rows=[...steps].map(([id,{start,end}])=>{
    const event=end??start!;
    const outcome=end?.result||end?.detail;
    const verb:Record<string,string>={read:'读取',edit:'编辑',write:'写入',bash:'执行',grep:'搜索',ask_user:'等待确认'};
    return <details key={id} data-tool-cursor={event.cursor} className={'tool-step '+(end?.isError?'failed':end?'done':'active')} open={end?.isError||undefined}>
      <summary><span>{end?(end.isError?'失败':'完成'):running?'进行中':'已中断'}</span><b>{verb[event.toolName||'']||event.toolName}</b> <code>{event.toolName==='ask_user'?'':start?.detail||''}</code></summary>
      {outcome&&<pre>{outcome}</pre>}
    </details>;
  });
  if(!rows.length)return null;
  return <div className="tool-steps" aria-label="工具过程">{rows.length>6&&<details><summary>较早的 {rows.length-6} 步</summary>{rows.slice(0,-6)}</details>}{rows.slice(-6)}</div>;
}

export const TurnTranscript=memo(function TurnTranscript({view,preview,open}:{view:PiView;preview:string;open:OpenReview}) {
  const [visibleCount,setVisibleCount]=useState(12);
  const turns=view.reviewTurns || [];
  const groups=useMemo(()=>{
    const grouped=new Map<string,PiView['messages']>();
    for(const m of view.messages) {
      const key=m.turn || '';
      const list=grouped.get(key) || [];
      list.push(m);grouped.set(key,list);
    }
    return grouped;
  },[view.messages]);
  const summaries=useMemo(()=>new Map(view.reviewSummaries?.map(s=>[s.turn,s])),[view.reviewSummaries]);
  const known=useMemo(()=>new Set(view.reviewTurns),[view.reviewTurns]);
  const start=Math.max(0,turns.length-visibleCount);
  return <>
    <Messages items={view.messages.filter(m=>!m.turn || !known.has(m.turn))} open={open} turns={turns}/>
    {start>0 && <button onClick={()=>setVisibleCount(n=>n+12)}>查看更早的轮次</button>}
    {turns.slice(start).map((id,index)=>{
      const i=start+index;
      const messages=groups.get(id) || [],summary=summaries.get(id),current=id===view.targetCommandId;
      if(!messages.length && !summary && !current)return null;
      return <section className="turn-section" key={id}>
        <div className="turn-label"><span>第 {i+1} 轮</span><hr/></div>
        <Messages items={messages.filter(m=>m.role==='user')} open={open} turns={turns}/>
        <ToolSteps events={view.recentTools?.filter(e=>e.targetCommandId===id)??(current?view.activity:[])} running={current&&view.state==='RUNNING'}/>
        {current && preview && <p className="live">{preview}</p>}
        <Messages items={messages.filter(m=>m.role!=='user')} open={open} turns={turns}/>
        {summary && <ChangeCard summary={summary} n={i+1} open={open}/>}
      </section>;
    })}
    {!turns.length && preview && <p className="live">{preview}</p>}
  </>;
});
