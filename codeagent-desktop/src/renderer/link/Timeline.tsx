import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { LinkTarget } from '../../../electron/shared/link';
import { ContentRenderer } from '../app/ContentRenderer';
import { Icon } from '../app/Icon';
import { SageMark } from './SageMark';
import { VirtualMessageWindow } from '../app/conversation/VirtualMessageWindow';
import { writeLocal } from './state';
import type { ReadDirection, TranscriptRow } from './transcript';
import { useTranscript } from './useTranscript';
import { captureStreamSelection } from './streamSelection';
import './timeline.css';

interface Props extends LinkTarget {
  engine: string;
  anchorKey: string;
  activeTurn?: boolean;
  refreshToken?: number;
  activityView?: 'inline' | 'side';
  onModel(sessionId: string, model: string, effort?: string, configured?: string, funding?: string): void;
}

const activityLabels = new Map([['thinking','思考过程'],['tool_use','工具调用'],['tool_result','工具结果']]);
const TranscriptMessage = memo(function TranscriptMessage({row,agent,engine,writing,continuation,expanded,toggle}:{
  row: TranscriptRow; agent:string; engine: string; writing: boolean; continuation:boolean; expanded: boolean; toggle(key: string): void;
}) {
  const isUser = row.role === 'user';
  const environment = isUser && /^\s*<environment_context>[\s\S]*<\/environment_context>\s*$/.test(row.text);
  const detail = environment ? '运行环境' : activityLabels.get(row.kind);
  if (detail) return <details className="activity" open={expanded}><summary onClick={event => {
    event.preventDefault();
    toggle(row.displayKey);
  }}><Icon name={row.kind === 'thinking' ? 'thinking' : environment ? 'settings' : 'terminal'} size={14}/>{row.tool || detail}<Icon name="chevron" size={12}/></summary><pre>{row.text}</pre>
    {row.truncated && <small>来源已截断</small>}</details>;
  return <article className={'message ' + (isUser ? 'from-user' : 'from-agent')} data-writing={writing || undefined}
    data-continuation={continuation && !writing && !row.error || undefined}>
    <small className="message-author">{!isUser && <SageMark/>}{isUser ? '你' : engine}{writing && <span className="writing-label">回复中</span>}{row.error && ' · 错误'}</small>
    <ContentRenderer text={row.text} workspace={agent}/>{row.truncated && <small>来源已截断</small>}
  </article>;
});

interface Anchor {
  node: HTMLElement;
  offset: number;
  height: number;
  scrollTop: number;
}
function visibleAnchor(area: HTMLElement): Anchor | null {
  const top = area.getBoundingClientRect().top;
  const candidates = Array.from(area.querySelectorAll<HTMLElement>('[data-vrow-id]')).filter(el => el.getBoundingClientRect().bottom > top);
  // Body rows remain in this pane when the user moves tool output to the side.
  const node = candidates.find(el => !el.querySelector(':scope > .activity')) ?? candidates[0];
  return node ? {node,offset:node.getBoundingClientRect().top-top,height:area.scrollHeight,scrollTop:area.scrollTop} : null;
}

function SessionTimeline(props: Props) {
  const scroll = useRef<HTMLDivElement>(null);
  const activityScroll = useRef<HTMLDivElement>(null);
  const [expanded,setExpanded] = useState<Set<string>>(() => new Set());
  const toggle = useCallback((key: string) => {
    setExpanded(previous => {
      const next = new Set(previous);
      if (previous.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  },[]);
  const follow = useRef(true);
  const programmaticTop = useRef<number | null>(null);
  const lastAnchor = useRef<Anchor | null>(null);
  const pending = useRef<{anchor: Anchor | null; prepend: boolean; bottom: boolean} | null>(null);
  const [away,setAway] = useState(false);
  const [unread,setUnread] = useState(false);
  const restoreSelection = useRef<(() => void) | undefined>(undefined);

  function setFollow(value: boolean) {
    follow.current = value;
    setAway(!value);
    if (value) setUnread(false);
  }
  function beforeUpdate(direction: ReadDirection, changed: boolean, bookmarked: boolean) {
    const area = scroll.current;
    if (!area) return;
    if (direction === 'initial') {
      setFollow(!bookmarked);
      pending.current = {bottom:true,anchor:null,prepend:false};
    } else if (changed) {
      restoreSelection.current = captureStreamSelection(area) ?? (activityScroll.current ? captureStreamSelection(activityScroll.current) : undefined);
      const prepend = direction === 'earlier';
      if (prepend) setFollow(false);
      if (!follow.current && !prepend) setUnread(true);
      pending.current = {bottom:follow.current,anchor:follow.current ? null : visibleAnchor(area),prepend};
    }
  }
  const {view,error,loading,paging,earlier,retry} = useTranscript({...props,beforeUpdate});

  useLayoutEffect(() => {
    const area = scroll.current;
    const target = pending.current;
    if (!area || !target) return;
    pending.current = null;
    restoreSelection.current?.();
    restoreSelection.current = undefined;
    const anchor = target.anchor;
    if (target.bottom) area.scrollTop = area.scrollHeight;
    else if (anchor?.node.isConnected) area.scrollTop += anchor.node.getBoundingClientRect().top-area.getBoundingClientRect().top-anchor.offset;
    else if (anchor && target.prepend) area.scrollTop = anchor.scrollTop+area.scrollHeight-anchor.height;
    programmaticTop.current = area.scrollTop;
    lastAnchor.current = follow.current ? null : visibleAnchor(area);
  },[view]);

  useLayoutEffect(() => {
    const area = scroll.current;
    if (!area) return;
    function restoreReadingWidth() {
      if (!area) return;
      const anchor = lastAnchor.current;
      if (follow.current) area.scrollTop = area.scrollHeight;
      else if (anchor?.node.isConnected)
        area.scrollTop += anchor.node.getBoundingClientRect().top-area.getBoundingClientRect().top-anchor.offset;
      programmaticTop.current = area.scrollTop;
      lastAnchor.current = follow.current ? null : visibleAnchor(area);
    }
    restoreReadingWidth();
    if (typeof ResizeObserver === 'undefined') return;
    let width = area.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === area.clientWidth) return;
      width = area.clientWidth;
      restoreReadingWidth();
    });
    observer.observe(area);
    return () => observer.disconnect();
  },[props.activityView]);

  useEffect(() => {
    function onSelection() {
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed || !scroll.current?.contains(selection.anchorNode)) return;
      setFollow(false);
      lastAnchor.current = visibleAnchor(scroll.current);
    }
    document.addEventListener('selectionchange',onSelection);
    return () => document.removeEventListener('selectionchange',onSelection);
  },[]);

  function remember() {
    const area = scroll.current;
    if (!area) return;
    if (programmaticTop.current !== null && Math.abs(area.scrollTop-programmaticTop.current)<1) return;
    programmaticTop.current = null;
    const selected = document.getSelection();
    const readingSelection = selected && !selected.isCollapsed && area.contains(selected.anchorNode);
    const atEnd = area.scrollHeight-area.scrollTop-area.clientHeight < 4;
    setFollow(atEnd && !readingSelection);
    lastAnchor.current = follow.current ? null : visibleAnchor(area);
    if (follow.current) { writeLocal(props.anchorKey,null); return; }
    const bottom = area.getBoundingClientRect().bottom;
    const visible = Array.from(area.querySelectorAll<HTMLElement>('[data-vrow-id]')).findLast(el =>
      el.dataset.vrowId !== 'live' && el.getBoundingClientRect().top < bottom);
    if (visible) writeLocal(props.anchorKey,visible.dataset.vrowId);
  }
  function jump() {
    setFollow(true);
    writeLocal(props.anchorKey,null);
    if (scroll.current) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
      scroll.current.focus({preventScroll:true});
    }
  }
  const split = props.activityView === 'side';
  const {messages,activities} = useMemo(() => {
    if (!split) return {messages:view.rows,activities:[]};
    const messages: TranscriptRow[] = [];
    const activities: TranscriptRow[] = [];
    for (const row of view.rows) {
      if (activityLabels.has(row.kind)) activities.push(row);
      else messages.push(row);
    }
    return {messages,activities};
  },[split,view.rows]);
  const renderRow = (row: TranscriptRow, previous?:TranscriptRow) => <TranscriptMessage
    row={row}
    continuation={row.role === 'assistant' && previous?.role === 'assistant' && !previous.error && !activityLabels.has(previous.kind)}
    agent={props.agentKey} engine={props.engine} writing={row.id === 'live' && view.live && !row.done && !error}
    expanded={expanded.has(row.displayKey)} toggle={toggle}/>;
  const waiting = props.activeTurn && !view.tail && (!view.stable.length || view.stable.at(-1)?.role === 'user');
  return <div className="stream-timeline">
    {error && <div role="status" className="link-notice">{error} <button onClick={retry}>重新读取</button></div>}
    <div className={'timeline-panes' + (split ? ' with-activity' : '')}>
      <div className="timeline-paper">
        <div className="transcript-scroll" ref={scroll} onScroll={remember} tabIndex={0} aria-label="会话记录">
          <div className="reading-column">
            {view.before && <button className="history-button" disabled={paging} onClick={earlier}>{paging ? '正在读取…' : '读取更早的消息'}</button>}
            {loading && <p className="empty-line">正在读取会话…</p>}
            {!loading && !error && !view.rows.length && !props.activeTurn && <p className="empty-line">这个会话还没有消息。</p>}
            <VirtualMessageWindow messages={messages} containerRef={scroll} followEnd={follow} rowKey={row => row.displayKey}
              renderRow={(row,index) => renderRow(row,messages[index-1])}/>
            {waiting && <small className="live-label" role="status"><i aria-hidden="true"/>{props.engine} · 等待首段回复</small>}
          </div>
        </div>
        {away && <button className="to-latest" onClick={jump}>{unread ? '有新内容 · ' : ''}↓ 回到最新</button>}
      </div>
      {split && <aside className="timeline-activity" aria-label="执行记录">
        <header>执行记录 <small>{activities.length}</small></header>
        <div className="activity-scroll" ref={activityScroll} tabIndex={0}>
          {!activities.length && <p className="empty-line">暂无工具记录</p>}
          <VirtualMessageWindow messages={activities} containerRef={activityScroll} rowKey={row => row.displayKey} renderRow={row => renderRow(row)}/>
        </div>
      </aside>}
    </div>
  </div>;
}

export function Timeline(props: Props) {
  return <SessionTimeline key={JSON.stringify([props.agentKey,props.sessionId,props.anchorKey])} {...props}/>;
}
