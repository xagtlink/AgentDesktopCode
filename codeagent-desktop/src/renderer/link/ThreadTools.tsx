import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { LinkAction, LinkCapabilities, LinkResult, LinkRun, LinkTarget } from '../../../electron/shared/link';
import { errorText, readLocal, runLabel, storageKey, writeLocal } from './state';

async function result<T>(pending:Promise<LinkResult<T>>) {
  const r = await pending;
  if (!r.ok) throw new Error(errorText(r.error));
  return r.data;
}
interface Props {
  instance:string; target:LinkTarget; caps?:LinkCapabilities | null;
}
export function ThreadTools({instance,target,caps}:Props) {
  const queryClient = useQueryClient();
  const key = [instance,target.agentKey,target.sessionId];
  const run = useQuery({queryKey:['link-run',...key],queryFn:() => result(window.agentLink.run(target)),
    enabled:!!caps?.controls, refetchInterval:q => q.state.data?.stop ? 1500 : 4500, retry:false});
  const refresh = () => {
    void run.refetch();
    void queryClient.invalidateQueries({queryKey:['link-sessions',instance,target.agentKey]});
  };
  if (!caps?.controls || (!run.data && !run.error)) return null;
  return <><div className="thread-tools">
    <span>{run.error?.message || (run.data && (run.data.requests.length ? '等待答复' :
      (run.data.stop ? '' : 'Link 最近一轮 · ') + runLabel(run.data.state)))}</span>
    {run.data?.stop && <RunAction key={run.data.commandId} instance={instance} target={target} run={run.data} refresh={refresh}/>}
  </div>
  {run.data?.requests.map(q => <RunAction key={run.data!.commandId + q.id} instance={instance} target={target}
    run={run.data!} question={q} refresh={refresh}/>)}</>;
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
  return <div className={question ? 'request-card' : 'stop-action'}>
    {question && <><strong>{question.title}</strong><small>{new Date(question.createdAt).toLocaleTimeString()}
      {question.expiresAt && ' · 有效至 ' + new Date(question.expiresAt).toLocaleTimeString()}</small>
      {question.tool && <code>{question.tool} {question.target}{!question.complete && '（目标信息不完整）'}</code>}</>}
    {pending ? <button disabled={disabled} onClick={() => void act()}>重试原操作</button> :
      !question ? <button disabled={disabled} onClick={() => void act()}>停止本轮</button> :
      choices.length ? choices.map(c => <button key={c.value} disabled={disabled} onClick={() => void act(c.value)}>{c.text}</button>) :
      <form onSubmit={e => { e.preventDefault(); void act(value); }}><input aria-label="答复" value={value} maxLength={4096}
        onChange={e => setValue(e.target.value)}/><button disabled={disabled || !value.trim()}>提交答复</button></form>}
    {notice && <small role="status">{notice}</small>}
  </div>;
}
