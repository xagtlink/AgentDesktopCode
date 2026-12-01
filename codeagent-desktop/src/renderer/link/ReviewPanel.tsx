import { useState } from 'react';
import type { LinkAgent } from '../../../electron/shared/link';
import { Icon } from '../app/Icon';
import { TurnReview } from './TurnReview';
import { WorkspaceReview } from './WorkspaceReview';
import { readLocal, storageKey, writeLocal } from './state';
import './review.css';

export { useWorkspaceGit } from './workspaceGit';

interface Props {
  instance: string;
  agent: LinkAgent;
  sessionId?: string;
  canReviewTurn: boolean;
  quote(text: string): boolean;
  close(): void;
  agents?: LinkAgent[];
}

export function ReviewPanel({instance,agent,sessionId,canReviewTurn,quote,close,agents}:Props) {
  const prefKey = storageKey(instance,'review-source');
  const [preferred,setPreferred] = useState(() => readLocal<string>(prefKey) === 'turn' ? 'turn' : 'git');
  const [notice,setNotice] = useState('');
  const [worktree,setWorktree] = useState<string>();
  const turnAvailable = !!sessionId && canReviewTurn;
  const source = turnAvailable ? preferred : 'git';
  function show(next: 'turn'|'git') {
    setPreferred(next);
    writeLocal(prefKey,next);
    setNotice('');
  }
  function quoteLine(value:string) {
    setNotice(quote(value) ? '已引用到当前会话的消息草稿' : '当前会话暂时无法写入草稿。');
  }
  return <aside className="workspace-review" aria-label="审阅变更">
    <header className="workspace-review-head"><h2>审阅变更</h2>
      <button aria-label="关闭变更" title="关闭变更 (Esc)" onClick={close}><Icon name="x" size={17}/></button></header>
    <div className="review-sources" role="group" aria-label="变更来源">
      <button disabled={!turnAvailable} title={!turnAvailable ? '当前会话没有轮次审阅能力' : undefined}
        aria-pressed={source === 'turn'} onClick={() => show('turn')}>本轮变更</button>
      <button aria-pressed={source === 'git'} onClick={() => show('git')}>工作区 Git</button>
    </div>
    {source === 'turn' && sessionId ?
      <TurnReview key={agent.key + '/' + sessionId} instance={instance} target={{agentKey:agent.key,sessionId}} quote={quoteLine}/> :
      <WorkspaceReview key={JSON.stringify([agent.key,worktree])} agent={agent} agents={agents} worktree={worktree} instance={instance}
        selectWorktree={next => {setWorktree(next);setNotice('');}} quote={quoteLine}/>}
    {notice && <small className="review-notice" role="status">{notice}</small>}
  </aside>;
}
