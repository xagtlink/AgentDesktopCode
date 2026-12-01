import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { LinkTarget } from '../../../electron/shared/link';
import { Icon } from '../app/Icon';
import { ReviewDiff } from './ReviewDiff';
import { errorText, readLocal, storageKey, writeLocal } from './state';

interface Props {
  instance: string;
  target: LinkTarget;
  quote(text: string): void;
}

export function TurnReview({instance,target,quote}:Props) {
  const turnKey = storageKey(instance,'review-turn',target.agentKey,target.sessionId);
  const [turn,setTurn] = useState(() => readLocal<string>(turnKey) || '');
  const [chosen,setChosen] = useState('');
  const review = useQuery({
    queryKey:['link-review',instance,target.agentKey,target.sessionId,turn],
    queryFn:async () => {
      const result = await window.agentLink.review({...target,turnId:turn || undefined});
      if (!result.ok) throw new Error(errorText(result.error));
      return result.data;
    },retry:false,refetchInterval:turn ? false : 6000
  });
  const data = review.data;
  const files = data?.files ?? [];
  const paths = [...new Set(files.map(file => file.path))];
  const selected = paths.includes(chosen) ? chosen : paths[0];
  return <div className="workspace-review-scroll">
    <div className="review-line">
      <select aria-label="审阅轮次" value={turn} onChange={event => {
        setTurn(event.target.value);
        writeLocal(turnKey,event.target.value || null);
      }}>
        <option value="">最近一轮</option>
        {turn && !data?.turns.some(t => t.id === turn) && <option value={turn}>所选轮次 · {turn.slice(-6)}</option>}
        {data?.turns.map(t => <option key={t.id} value={t.id}>{new Date(t.at).toLocaleString()} · {t.id.slice(-6)}</option>)}
      </select>
      <button aria-label="刷新轮次" onClick={() => void review.refetch()}><Icon name="refresh" size={15}/></button>
    </div>
    {review.isPending && <p>正在读取轮次…</p>}
    {review.error && <p role="alert">{review.error.message}</p>}
    {data && !files.length && <p>{turn && !data.turnId ? '所选轮次已超出近期记录范围。' : '本轮没有可审阅的原生文件变更记录。'}</p>}
    {data?.partial && <p>本轮仅显示部分变更。</p>}
    {data?.limitedHistory && <small>仅显示近期轮次。</small>}
    {paths.length > 0 && <section className="review-files">
      <h3>本轮涉及文件 <span>{paths.length}</span></h3>
      {paths.map(path => <button type="button" className="review-turn-file" key={path} aria-pressed={path === selected} onClick={() => setChosen(path)}>
        <Icon name="file" size={14}/>{path}
      </button>)}
    </section>}
    {files.filter(file => file.path === selected).map((file,i) =>
      <article className="review-patch" key={data?.turnId + '/' + file.path + '/' + i}>
        <h4>{file.path}{file.movedTo && ' → ' + file.movedTo}</h4>
        <ReviewDiff path={file.movedTo || file.path} oldPath={file.path} patch={file.patch} quote={quote}/>
      </article>)}
  </div>;
}
