import { useState } from 'react';
import type { LinkAgent, LinkSession } from '../../../electron/shared/link';
import { Icon } from '../app/Icon';
import { engineLabel, projectKey, projectName, type Selection } from './state';
import './attention.css';

export interface AttentionEntry { agent:LinkAgent; session:LinkSession }
interface Props { entries:AttentionEntry[]; select(target:Selection):void }

export function AttentionQueue({entries,select}:Props) {
  const [open,setOpen] = useState(true);
  const pending = entries.filter(({session}) =>
    session.runState === 'WAITING_INPUT' || session.runState === 'PAUSED' || session.paused);
  if (!pending.length) return null;
  const grouped = new Map<string,AttentionEntry[]>();
  for (const entry of pending) {
    const key = JSON.stringify([projectKey(entry.agent.project),entry.agent.key]);
    const group = grouped.get(key);
    if (group) group.push(entry);
    else grouped.set(key,[entry]);
  }
  return <section className="attention-queue" aria-label="待处理会话">
    <button className="attention-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Icon name="pause" size={13}/>待处理会话 <strong>{pending.length}</strong><Icon name="chevron" size={12}/>
    </button>
    {open && <div className="attention-groups">{[...grouped].map(([groupKey,items]) => {
      const {agent} = items[0]!;
      return <div key={groupKey} className="attention-group" role="group" aria-label={agent.project + ' · ' + engineLabel(agent.engine)}>
        <small title={agent.project}>{projectName(agent.project)} <span>／</span> {engineLabel(agent.engine)}</small>
        {items.map(({session}) => <button key={session.id} className="attention-item"
          onClick={() => select({agentKey:agent.key,sessionId:session.id})}>
          <span title={session.title}>{session.title || session.id}</span>
          <small>{session.runState === 'WAITING_INPUT' ? '等待答复' : '已暂停'}</small>
        </button>)}
      </div>;
    })}</div>}
  </section>;
}
