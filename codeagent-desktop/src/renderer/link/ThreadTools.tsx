import { useEffect, useRef, useState, type ReactNode } from 'react';
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApprovalRef, LinkAction, LinkCapabilities, LinkReceipt, LinkResult, LinkRun, LinkTarget } from '../../../electron/shared/link';
import { errorText, readLocal, runLabel, storageKey, writeLocal } from './state';

async function result<T>(pending:Promise<LinkResult<T>>) {
  const r = await pending;
  if (!r.ok) throw new Error(errorText(r.error));
  return r.data;
}
interface Props {
  instance:string; target:LinkTarget; caps?:LinkCapabilities | null; approval?:ApprovalRef; focusVersion:number;
}
export function runQuery(instance:string,target:LinkTarget,approval?:ApprovalRef) {
  return queryOptions({queryKey:['link-run',instance,target.agentKey,target.sessionId,approval?.taskId ?? '',approval?.inputId ?? ''],
    queryFn:() => result(window.agentLink.run(approval ? {...target,taskId:approval.taskId,inputId:approval.inputId} : target)),
    refetchInterval:q => q.state.data?.requests.length || q.state.data?.stop ? 1500 : 4000,retry:false});
}
function ApprovalCard({selected,focusVersion,children}:{selected:boolean;focusVersion:number;children:ReactNode}) {
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) { card.current?.focus({preventScroll:true}); card.current?.scrollIntoView?.({block:'nearest'}); }
  },[selected,focusVersion]);
  return <div ref={card} tabIndex={-1} className={'request-card'+(selected?' selected-request':'')}>{children}</div>;
}
function receiptText(r:LinkReceipt) {
  if (r.state === 'EXPIRED') return '已失效';
  if (r.state === 'DISPATCH_STARTED') return '答复已提交，等待 Agent 确认';
  const actor = ({phone:'手机',desktop:'桌面',controller:'控制端'} as Record<string,string>)[r.actor ?? ''];
  const value = r.answer === true ? '确认' : r.answer === false ? '拒绝' : r.answer;
  return [actor ? actor+'已处理' : '已处理',value].filter(Boolean).join(' · ');
}
export function ThreadTools({instance,target,caps,approval,focusVersion}:Props) {
  const queryClient = useQueryClient();
  const run = useQuery({...runQuery(instance,target,approval),enabled:!!caps?.controls});
  const refresh = () => {
    void queryClient.invalidateQueries({queryKey:['link-run',instance,target.agentKey,target.sessionId]});
    void queryClient.invalidateQueries({queryKey:['link-sessions',instance,target.agentKey]});
  };
  if (!caps?.controls || (!run.data && !run.error && !approval)) return null;
  const matches = (id:string,generation?:string,commandId?:string) => !!approval && run.data?.taskId === approval.taskId &&
    generation === approval.generation && commandId === approval.commandId && id === approval.inputId;
  const pending = run.data?.requests ?? [];
  const history = run.data?.history ?? [];
  const selected = pending.some(q=>matches(q.id,run.data?.generation,run.data?.commandId)) || history.some(q=>matches(q.id,q.generation,q.commandId));
  return <><div className="thread-tools">
    <span>{run.error?.message || (run.data && (run.data.requests.length ? '等待答复' :
      (run.data.stop ? '' : 'Link 最近一轮 · ') + runLabel(run.data.state)))}</span>
    {run.data?.stop && <RunAction key={run.data.commandId} instance={instance} target={target} run={run.data} refresh={refresh}/>}
  </div>
  {approval && run.isSuccess && !selected && <p role="status" className="link-notice">源端已无这条审批记录。</p>}
  {(pending.length > 0 || history.length > 0) && <div className="thread-requests" aria-label="会话审批">
  {pending.map(q => <ApprovalCard key={JSON.stringify([run.data!.generation,run.data!.commandId,q.id])}
    selected={matches(q.id,run.data!.generation,run.data!.commandId)} focusVersion={focusVersion}>
    <RunAction instance={instance} target={target} run={run.data!} question={q} refresh={refresh}/>
  </ApprovalCard>)}
  {history.map(q => <ApprovalCard key={JSON.stringify([q.generation,q.commandId,q.id])}
    selected={matches(q.id,q.generation,q.commandId)} focusVersion={focusVersion}>
    <strong>{q.title}</strong><span role="status">{receiptText(q)}</span>
    {q.respondedAt && <small>{new Date(q.respondedAt).toLocaleString()}</small>}
  </ApprovalCard>)}</div>}</>;
}

function RunAction({instance,target,run,question,refresh}:{instance:string;target:LinkTarget;run:LinkRun;
  question?:LinkRun['requests'][number];refresh():void}) {
  const [value,setValue] = useState('');
  const [notice,setNotice] = useState('');
  const [busy,setBusy] = useState(false);
  const inflight = useRef(false);
  const outKey = storageKey(instance,'control',target.agentKey,target.sessionId,run.taskId,run.generation,run.commandId,question?.id ?? 'stop');
  const pending = readLocal<LinkAction>(outKey);
  const expired = question?.expiresAt !== undefined && question.expiresAt <= Date.now();
  async function act(answer?:string) {
    if (inflight.current || expired) return;
    const payload:LinkAction = pending ?? {...target,taskId:run.taskId,generation:run.generation,commandId:run.commandId,
      kind:question ? 'respond' : 'stop',inputId:question?.id,answer,requestKey:'desktop-' + crypto.randomUUID()};
    if (!writeLocal(outKey,payload)) { setNotice('无法保存操作记录。'); return; }
    inflight.current = true;
    setBusy(true);
    try {
      const r = await window.agentLink.action(payload);
      if (r.ok || (!r.ok && ['NATIVE_INPUT_EXPIRED','NATIVE_TARGET_CHANGED','INVALID_REQUEST'].includes(r.error))) writeLocal(outKey,null);
      setNotice(r.ok ? '已提交' : errorText(r.error));
    } catch { setNotice('操作结果待确认。'); }
    finally { inflight.current = false; setBusy(false); refresh(); }
  }
  const disabled = busy || expired;
  const choices = question?.method === 'confirm' ? [{text:'确认',value:'yes'},{text:'拒绝',value:'no'}]
    : question?.options.map(s => ({text:s,value:s})) ?? [];
  return <div className={question ? 'request-actions' : 'stop-action'}>
    {question && <><strong>{question.title}</strong><small>{question.createdAt && new Date(question.createdAt).toLocaleTimeString()}
      {question.expiresAt && ' · 有效至 ' + new Date(question.expiresAt).toLocaleTimeString()}</small>
      {question.tool && <code>{question.tool} {question.target}{!question.complete && '（目标信息不完整）'}</code>}</>}
    {question?.externalDecision ? <small>等待已授权的审批端处理</small> : pending ? <button disabled={disabled} onClick={() => void act()}>重试原操作</button> :
      !question ? <button disabled={disabled} onClick={() => void act()}>停止本轮</button> :
      choices.length ? choices.map(c => <button key={c.value} disabled={disabled} onClick={() => void act(c.value)}>{c.text}</button>) :
      <form onSubmit={e => { e.preventDefault(); void act(value); }}><input aria-label="答复" value={value} maxLength={4096}
        onChange={e => setValue(e.target.value)}/><button disabled={disabled || !value.trim()}>提交答复</button></form>}
    {notice && <small role="status">{notice}</small>}
  </div>;
}
