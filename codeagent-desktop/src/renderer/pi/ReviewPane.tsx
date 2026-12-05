import {memo,useEffect,useMemo,useRef,useState} from 'react';
import type {PiApi,PiReview,PiReviewAnchor,PiView} from '../../../electron/shared/piWorkbench';
import {Icon} from '../app/Icon';
import {parseUnifiedPatch} from '../app/diff/diffParse';

export type Location = Pick<PiReviewAnchor,'side'|'line'>;
export type Selection = {scope:'turn'|'workspace';turn:string|null;file:string|null;location?:Location};
export const latest:Selection = {scope:'turn',turn:null,file:null};
export function restoreSelection(key:string):Selection {
  try {
    const value=JSON.parse(localStorage.getItem(key) || 'null');
    if(value && ['turn','workspace'].includes(value.scope) && (value.turn===null || typeof value.turn==='string') && (value.file===null || typeof value.file==='string')) return value;
  } catch { /* Storage can be disabled by the desktop profile. */ }
  return latest;
}

const cache=new Map<string,PiReview>();
function remember(key:string,review:PiReview) {
  cache.delete(key);
  cache.set(key,review);
  if(cache.size>12)cache.delete(cache.keys().next().value!);
}

const statusLabel:Record<string,string>={PASSED:'通过',FAILED:'失败',RUNNING:'运行中',WITHHELD:'此文件内容受保护',LIMIT:'变更超出预览范围',UNAVAILABLE:'无法读取此文件的变更'};
export interface ReviewQuote {label:string; text:string; anchor?:PiReviewAnchor}
const FilePatch=memo(function FilePatch({file,location,onQuote}:{file:PiReview['files'][number];location?:Location;onQuote?:(side:'old'|'new',line:number,text:string)=>void}) {
  const selectedLine=useRef<HTMLDivElement>(null);
  const [limit,more]=useState(160);
  const lines=useMemo(()=>{
    const parsed=parseUnifiedPatch(file.patch);
    if (!parsed.some(l=>l.kind==='hunk')) return parsed.filter(l=>l.text);
    return parsed.filter(l=>!['meta','file'].includes(l.kind) || l.text.startsWith('\\'));
  },[file.patch]);
  const index=useMemo(()=>location ? lines.findIndex(row=>(location.side==='old'?row.oldNo:row.newNo)===location.line) : -1,[lines,location]);
  const visible=Math.max(limit,index+1);
  useEffect(()=>{if(index>=0)selectedLine.current?.scrollIntoView({block:'nearest'});},[location,index]);
  if(!file.patch) return <p className="panel-note">{statusLabel[file.status] || file.status}</p>;
  return <div className="patch-scroll" aria-label={'文件差异 '+file.path} tabIndex={0}>
    <div className="patch-lines">{lines.slice(0,visible).map((line,i)=>{
      if(line.oldNo===null && line.newNo===null)return <div className="patch-hunk" key={i}>{line.text}</div>;
      const number=(line.newNo ?? line.oldNo)!;
      return <div key={i} ref={i===index?selectedLine:undefined} className={'patch-line '+line.kind} data-kind={line.kind} data-highlighted={i===index || undefined}>
        <span aria-hidden="true">{line.oldNo}</span><span aria-hidden="true">{line.newNo}</span>
        {onQuote ? <button className="quote-line" title={'引用第 '+number+' 行'} aria-label={'引用第 '+number+' 行'} onClick={()=>onQuote(line.newNo===null?'old':'new',number,line.text)}>{line.sign || '·'}</button> : <i>{line.sign || ' '}</i>}
        <code>{line.text}</code></div>;
    })}</div>
    {lines.length>visible && <button className="more-lines" onClick={()=>more(visible+160)}>显示更多行 · 剩余 {lines.length-visible}</button>}
  </div>;
});

export const ReviewPane=memo(function ReviewPane({api,view,selection,choose,onQuote}:{api:PiApi;view:PiView;selection:Selection;choose:(s:Selection)=>void;onQuote?:(quote:ReviewQuote)=>void}) {
  const history=view.reviewTurns || [];
  const workspace=selection.scope==='workspace' || !view.reviewTurns;
  const turn=selection.turn ?? view.targetCommandId;
  const summary=view.reviewSummaries?.find(s=>s.turn===turn);
  const waiting=!workspace && turn===view.targetCommandId && !summary && ['RUNNING','PREPARING','QUEUED','PAUSED','PAUSE_REQUESTED'].includes(view.state);
  const key=JSON.stringify([view.storeId,view.taskId,workspace?'workspace':'turn',workspace?view.targetCommandId:turn,workspace?'current':summary?.digest]);
  const latestTool=workspace ? view.activity.filter(e=>e.kind==='TOOL_END').at(-1)?.cursor : undefined;
  const workspaceState=workspace ? view.state : undefined;
  const [retry,setRetry]=useState(0);
  const [response,setResponse]=useState<{key:string;review?:PiReview;error?:string}|null>(null);
  useEffect(()=>{
    let live=true;
    if(waiting || (!workspace && cache.has(key)))return;
    const read=()=>api.review(view.taskId,workspace?undefined:turn).then(review=>{
      if (!live) return;
      if (!workspace && (review.taskId!==view.taskId || review.turn!==turn || review.scope!=='TURN')) throw Error('服务返回的轮次与所选轮次不一致');
      if (!workspace && review.digest && review.coverage!=='PENDING') remember(key,review);
      setResponse({key,review});
    }).catch(e=>{if(live)setResponse({key,error:e instanceof Error?e.message:String(e)});});
    const timer=workspace && latestTool ? setTimeout(read,120) : undefined;
    if(!timer)void read();
    return ()=>{live=false;clearTimeout(timer);};
  },[api,key,turn,workspace,waiting,retry,view.taskId,latestTool,workspaceState]);
  const result=response?.key===key?response:null;
  const review=waiting?undefined:(!workspace && cache.get(key) || result?.review);
  const file=selection.file ? review?.files.find(f=>f.path===selection.file) : review?.files[0];
  const changeScope=(scope:Selection['scope'])=>choose({turn:selection.turn,scope,file:null});
  const ordinal=history.indexOf(turn)+1;
  const titles=view.messages.reduce<Record<string,string>>((acc,m)=>{
    if(m.role==='user' && m.turn && !Object.hasOwn(acc,m.turn))acc[m.turn]=m.text.replace(/\s+/g,' ').slice(0,50);
    return acc;
  },Object.create(null));
  return <article className="review-pane" aria-label="工作区审阅">
    <div className="review-top"><h2><Icon name="branch"/>变更审阅</h2>
      {workspace && <button className="icon" aria-label="刷新工作区" onClick={()=>{setResponse(null);setRetry(n=>n+1);}}><Icon name="refresh" size={15}/></button>}</div>
    {view.reviewTurns && <div className="scope-switch" aria-label="比较范围">
      <button aria-pressed={!workspace} onClick={()=>changeScope('turn')}>按轮次</button>
      <button aria-pressed={workspace} onClick={()=>changeScope('workspace')}>工作区</button></div>}
    {!workspace && <div className="turn-picker"><select aria-label="审阅轮次" value={turn} onChange={e=>choose({scope:'turn',turn:e.target.value,file:null})}>
      {!history.includes(turn) && <option value={turn}>所选轮次</option>}
      {history.map((id,i)=><option key={id} value={id}>第 {i+1} 轮{titles[id]?' · '+titles[id]:''}</option>)}</select>
      {selection.turn && <button title="自动跟随最新一轮" onClick={()=>choose(latest)}>跟随最新</button>}</div>}
    {workspace && <p className="panel-note">相对任务起点的工作区变更</p>}
    {result?.error && <p role="alert">{result.error} <button onClick={()=>{setResponse(null);setRetry(n=>n+1);}}>重试</button></p>}
    {waiting && <div className="panel-note" role="status">第 {ordinal || '当前'} 轮运行中，结束后保存 Diff。 <button onClick={()=>changeScope('workspace')}>查看工作区</button></div>}
    {!waiting && !review && !result?.error && <p className="panel-note" role="status">正在读取变更…</p>}
    {review && <>
      {review.coverage==='PENDING' && <p className="panel-note">此轮尚未保存结束快照。</p>}
      {review.coverage==='UNAVAILABLE' && <p className="panel-note">此轮缺少可核验的边界快照。</p>}
      {(review.coverage==='PARTIAL' || review.bounded) && <p className="panel-note">部分文件超出预览范围或受保护。</p>}
      <div className="section-label"><h3>变更文件</h3><span>{review.files.length}</span>
        {!workspace && summary && <span className="counts"><b>+{summary.added}</b> <i>−{summary.removed}</i></span>}</div>
      <div data-testid="diff">
        <div className="file-list">{review.files.map(f=>{
          const slash=f.path.lastIndexOf('/');
          return <button className="file-row" key={f.path} title={f.path} aria-label={'审阅文件 '+f.path} aria-pressed={file?.path===f.path} onClick={()=>choose({scope:selection.scope,turn:workspace?selection.turn:turn,file:f.path})}>
            <Icon name="file" size={15}/><strong>{f.path.slice(slash+1)}</strong><small>{f.path.slice(0,slash<0?0:slash)}</small>
          </button>;
        })}</div>
        {!review.files.length && !['UNAVAILABLE','PENDING'].includes(review.coverage || '') && <p className="panel-note">没有可显示的文件变更</p>}
      {!workspace && <section className="test-block"><div className="section-label"><h3>测试记录</h3><span>{review.tests.length}</span>{review.tests.length>0 && <small className={'test-latest '+(review.tests.at(-1)?.status==='PASSED'?'pass':'fail')}>最近{statusLabel[review.tests.at(-1)!.status] || review.tests.at(-1)!.status}</small>}</div>
        <div data-testid="tests">{review.tests.map(t=><details key={t.id}><summary><b className={t.status==='PASSED'?'pass':'fail'}>{statusLabel[t.status] || t.status}</b> · {t.command}</summary><pre>{t.output}</pre></details>)}
        {!review.tests.length && <p className="panel-note">本轮没有已记录的测试命令</p>}</div></section>}
        {selection.file && !file && <p className="panel-note">当前范围没有 {selection.file} 的可见变更。</p>}
        {file && <section className="file-diff"><h4 title={file.path}>{file.path}</h4>
          <FilePatch key={key+file.path} file={file} location={selection.location} onQuote={onQuote && ((side,line,text)=>{
            const label=(workspace?'工作区':'第 '+ordinal+' 轮')+' · '+file.path+':'+line+(side==='old'?'（原文件）':'');
            const anchor=view.supportsReviewAnchors && !workspace && review.endTree && review.digest
              ? {taskId:view.taskId,turn:review.turn,digest:review.digest,path:file.path,side,line} : undefined;
            onQuote({label,text,anchor});
          })}/></section>}
      </div>

    </>}
  </article>;
});
