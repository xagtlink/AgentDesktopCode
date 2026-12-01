import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { LinkAction, LinkCapabilities, LinkResult, LinkRun, LinkTarget } from '../../../electron/shared/link';
import { parseUnifiedPatch } from '../app/diff/diffParse';
import { errorText, readLocal, runLabel, storageKey, writeLocal } from './state';

async function result<T>(pending:Promise<LinkResult<T>>) {
  const r = await pending;
  if (!r.ok) throw new Error(errorText(r.error));
  return r.data;
}
interface Props {
  instance:string; target:LinkTarget; caps?:LinkCapabilities | null;
  quote(value:string):boolean;
}
export function ThreadTools({instance,target,caps,quote}:Props) {
  const panelKey = storageKey(instance,'review-open',target.agentKey,target.sessionId);
  const [open,setOpen] = useState(() => readLocal<boolean>(panelKey) === true);
  function showReview(value:boolean) { setOpen(value); writeLocal(panelKey,value); }
  const queryClient = useQueryClient();
  const key = [instance,target.agentKey,target.sessionId];
  const run = useQuery({queryKey:['link-run',...key],queryFn:() => result(window.agentLink.run(target)),
    enabled:!!caps?.controls, refetchInterval:q => q.state.data?.stop ? 1500 : 4500, retry:false});
  const refresh = () => {
    void run.refetch();
    void queryClient.invalidateQueries({queryKey:['link-sessions',instance,target.agentKey]});
  };
  if (!caps?.controls && !caps?.review) return null;
  return <><div className="thread-tools">
    <span>{run.error?.message || (run.data && (run.data.requests.length ? '等待答复' :
      (run.data.stop ? '' : 'Link 最近一轮 · ') + runLabel(run.data.state)))}</span>
    {run.data?.stop && <RunAction key={run.data.commandId} instance={instance} target={target} run={run.data} refresh={refresh}/>}
    {caps.review && <button aria-expanded={open} onClick={() => showReview(!open)}>轮次变更</button>}
  </div>
  {run.data?.requests.map(q => <RunAction key={run.data!.commandId + q.id} instance={instance} target={target}
    run={run.data!} question={q} refresh={refresh}/>)}
  {open && caps.review && <Review target={target} instance={instance} revision={run.data?.commandId + '/' + run.data?.state}
    close={() => showReview(false)} quote={quote}/>}</>;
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

function Review({instance,target,revision,close,quote}:{instance:string;target:LinkTarget;revision:string;close():void;quote(value:string):boolean}) {
  const turnKey = storageKey(instance,'review-turn',target.agentKey,target.sessionId);
  const [turn,setTurn] = useState(() => readLocal<string>(turnKey) || '');
  const [notice,setNotice] = useState('');
  const review = useQuery({queryKey:['link-review',instance,target.agentKey,target.sessionId,turn,revision],
    queryFn:() => result(window.agentLink.review({...target,turnId:turn || undefined})),retry:false});
  const data = review.data;
  const groups = new Map<string, NonNullable<typeof data>['files']>();
  for (const file of data?.files ?? []) {
    const group = groups.get(file.path);
    if (group) group.push(file); else groups.set(file.path,[file]);
  }
  return <aside className="review-panel" aria-label="轮次变更"><header><h2>轮次变更</h2>
    <button aria-label="刷新变更" onClick={() => void review.refetch()}>刷新</button><button aria-label="关闭变更" onClick={close}>关闭</button></header>
    <select aria-label="审阅轮次" value={turn} onChange={e => { setTurn(e.target.value); writeLocal(turnKey,e.target.value || null); setNotice(''); }}><option value="">最近一轮</option>
      {data?.turns.map(t => <option key={t.id} value={t.id}>{new Date(t.at).toLocaleString()} · {t.id.slice(-6)}</option>)}</select>
    {review.isPending ? <p>正在读取轮次…</p> : review.error ? <p role="alert">{review.error.message}</p> :
      !data?.files.length && <p>{turn && !data?.turnId ? '所选轮次已超出近期记录范围。' : '本轮没有可审阅的原生文件变更记录。'}</p>}
    {data?.partial && <p>本轮仅显示部分变更。</p>}
    {data?.limitedHistory && <small>仅显示近期轮次。</small>}
    {[...groups].map(([path,files]) => <details open key={turn + path}><summary>{path}{files.at(-1)?.movedTo && ' → ' + files.at(-1)?.movedTo}</summary>
      {files.map((f,i) => <div className="diff-lines" key={i}>{parseUnifiedPatch(f.patch).map((line,j) => {
        const number = line.newNo ?? line.oldNo;
        return number === null ? <div className="diff-hunk" key={j}>{line.text}</div> :
          <button key={j} className={'diff-line ' + line.kind} title="引用此行到消息" onClick={() => {
            const side = line.kind === 'del' ? '原文件' : '新文件';
            setNotice(quote((f.movedTo && line.kind !== 'del' ? f.movedTo : f.path) + ':' + number + '（' + side + '）\n> ' + line.sign + line.text)
              ? '已引用到消息草稿' : '请先处理待确认的发送记录。');
          }}><span>{number}</span><code>{line.sign}{line.text}</code></button>;
      })}</div>)}</details>)}
    <small role="status">{notice}</small>
  </aside>;
}
