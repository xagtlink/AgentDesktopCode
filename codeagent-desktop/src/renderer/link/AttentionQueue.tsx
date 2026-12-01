import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import type { LinkAgent, LinkSession } from '../../../electron/shared/link';
import { Icon } from '../app/Icon';
import { engineLabel, projectName, type Selection } from './state';
import { runQuery } from './ThreadTools';
import './attention.css';

interface AttentionEntry { agent:LinkAgent; session:LinkSession; controls:boolean }
interface Props { instance:string; entries:AttentionEntry[]; select(target:Selection):void }

export function AttentionQueue({instance,entries,select}:Props) {
  const [open,setOpen] = useState(true);
  const candidates = entries.filter(({session,agent,controls}) => controls &&
    (session.runState === 'WAITING_INPUT' || session.paused || session.runState === 'PAUSED'
      || (agent.engine === 'sage-pi' && session.runState === 'RUNNING')));
  const queries = useQueries({queries:candidates.map(({agent,session}) =>
    runQuery(instance,{agentKey:agent.key,sessionId:session.id}))});
  const rows = candidates.flatMap(({agent,session},index) => {
    const selection:Selection = {agentKey:agent.key,sessionId:session.id};
    const run = queries[index]?.data;
    const detail = [projectName(agent.project), engineLabel(agent.engine), session.title].join(' · ');
    if (run?.requests.length) return run.requests.map(q => ({
      title:q.title,detail,status:'待答复',target:{...selection,approval:{
        taskId:run.taskId,generation:run.generation,commandId:run.commandId,inputId:q.id
      }} as Selection
    }));
    return session.paused || session.runState === 'PAUSED'
      ? [{title:session.title,detail,status:'已暂停',target:selection}] : [];
  });
  if (!rows.length) return null;
  return <section className="attention-queue" aria-label="待处理会话">
    <button className="attention-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Icon name="pause" size={13}/>待处理 <strong>{rows.length}</strong><Icon name="chevron" size={12}/>
    </button>
    {open && <div className="attention-groups">{rows.map(row =>
      <button key={JSON.stringify(row.target)} className="attention-item" title={row.detail}
        onClick={() => select(row.target)}>
        <span>{row.title}</span><small>{row.status}</small>
      </button>)}</div>}
  </section>;
}
