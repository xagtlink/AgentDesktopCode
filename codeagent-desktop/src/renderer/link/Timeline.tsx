import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { LinkMessage, LinkPage, LinkTarget } from '../../../electron/shared/link';
import { ContentRenderer } from '../app/ContentRenderer';
import { VirtualMessageWindow } from '../app/conversation/VirtualMessageWindow';
import { errorText, mergePage, readLocal, writeLocal } from './state';

interface Props extends LinkTarget { engine: string; anchorKey: string; onModel(sessionId:string,model:string,effort?:string):void }
interface View { items: LinkMessage[]; before?: string; live: boolean }
const empty: View = {items:[],live:false};

export function Timeline({agentKey,sessionId,engine,anchorKey,onModel}: Props) {
  const [view,setView] = useState<View>(empty);
  const [error,setError] = useState('');
  const [loading,setLoading] = useState(true);
  const [paging,setPaging] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const current = useRef(empty);
  const mounted = useRef(false);
  const pageBusy = useRef(false);
  const pinnedBookmark = useRef(false);
  const reposition = useRef<{bottom?:boolean; height?:number; top?:number} | null>(null);

  function apply(page: LinkPage, earlier: boolean, initial = false) {
    const area = scroll.current;
    if (earlier && area) reposition.current = {height:area.scrollHeight, top:area.scrollTop};
    else if (initial || (!pinnedBookmark.current && area && area.scrollHeight - area.clientHeight - area.scrollTop < 72)) reposition.current = {bottom:true};
    const previous = current.current;
    current.current = {items:mergePage(previous.items,page,earlier), live:earlier ? previous.live : page.live,
      before:earlier || initial ? page.before : previous.before};
    setView(current.current);
  }

  useLayoutEffect(() => {
    const target = reposition.current;
    const area = scroll.current;
    if (target && area) {
      area.scrollTop = target.bottom ? area.scrollHeight : (target.top ?? 0) + area.scrollHeight - (target.height ?? area.scrollHeight);
    }
    reposition.current = null;
  },[view]);

  useEffect(() => {
    let active = true;
    let first = true;
    let timer: ReturnType<typeof setTimeout>;
    mounted.current = true;
    const stored = readLocal<string>(anchorKey);
    const anchor = typeof stored === 'string' && /^[1-9]\d{0,12}$/.test(stored) ? Number(stored) : null;
    async function sync() {
      let delay = 3000;
      try {
        const items = current.current.items;
        const last = items.findLast(row => row.id !== 'live');
        const query = first ? (anchor ? {before:String(anchor + 1)} : {})
          : {after:last?.id ?? '0',liveSeq:items.at(-1)?.seq ?? 0};
        const result = await window.agentLink.transcript({agentKey,sessionId,...query});
        if (!active) return;
        if (!result.ok) throw new Error(result.error);
        if (result.data.actualModel) onModel(sessionId,result.data.actualModel,result.data.actualEffort);
        apply(result.data,false,first);
        // A reading bookmark is the last row the reader could see. Keep it
        // in place while later pages catch up, until the reader follows the end.
        if (anchor && first) pinnedBookmark.current = true;
        first = false;
        setError('');
        delay = result.data.items.filter(row => row.id !== 'live').length === 20 ? 350 : result.data.live ? 1200 : 3000;
      } catch (e) {
        if (active) setError(errorText(e instanceof Error ? e.message : 'LINK_UNAVAILABLE'));
      } finally {
        if (active) { setLoading(false); timer = setTimeout(() => void sync(), delay); }
      }
    }
    void sync();
    return () => { active = false; mounted.current = false; clearTimeout(timer); };
  },[agentKey,sessionId,anchorKey]);

  async function earlier() {
    if (!view.before || pageBusy.current) return;
    pageBusy.current = true;
    setPaging(true);
    try {
      const result = await window.agentLink.transcript({agentKey,sessionId,before:view.before});
      if (!mounted.current) return;
      if (result.ok) { apply(result.data,true); setError(''); }
      else setError(errorText(result.error));
    } catch { if (mounted.current) setError(errorText('LINK_UNAVAILABLE')); }
    finally { pageBusy.current = false; if (mounted.current) setPaging(false); }
  }

  function remember() {
    const area = scroll.current;
    if (!area || !current.current.items.length || pinnedBookmark.current) return;
    if (area.scrollHeight - area.scrollTop - area.clientHeight < 50) { writeLocal(anchorKey,null); return; }
    const bottom = area.getBoundingClientRect().bottom;
    const visible = Array.from(area.querySelectorAll<HTMLElement>('[data-vrow-id]')).findLast(row =>
      row.dataset.vrowId !== 'live' && row.getBoundingClientRect().top < bottom);
    if (visible) writeLocal(anchorKey,visible.dataset.vrowId);
  }

  return <>
    {error && <div role="status" className="link-notice">{error}</div>}
    <div className="transcript-scroll" ref={scroll} onScroll={remember}
      onWheel={() => { pinnedBookmark.current = false; }} onPointerDown={() => { pinnedBookmark.current = false; }}
      onKeyDown={() => { pinnedBookmark.current = false; }}>
      <div className="reading-column">
        {view.before && <button className="history-button" disabled={paging} onClick={() => void earlier()}>{paging ? '正在读取…' : '读取更早的消息'}</button>}
        {loading && <p className="empty-line">正在读取会话…</p>}
        {!loading && !error && !view.items.length && <p className="empty-line">这个会话还没有消息。</p>}
        <VirtualMessageWindow messages={view.items} containerRef={scroll} renderRow={row => {
          if (row.role === 'user' && /^\s*<environment_context>[\s\S]*<\/environment_context>\s*$/.test(row.text))
            return <details className="activity"><summary>运行环境</summary><pre>{row.text}</pre></details>;
          const detail = ['tool_use','tool_result','thinking'].includes(row.kind);
          if (detail) return <details className="activity"><summary>{row.tool || ({thinking:'思考过程',tool_result:'工具结果',tool_use:'工具调用'}[row.kind])}</summary><pre>{row.text}</pre>{row.truncated && <small>来源已截断</small>}</details>;
          return <article className={'message ' + (row.role === 'user' ? 'from-user' : 'from-agent')}>
            <small>{row.role === 'user' ? '你' : engine}{row.id === 'live' ? ' · 实时' : row.error ? ' · 错误' : ''}</small>
            <ContentRenderer text={row.text}/>{row.truncated && <small>来源已截断</small>}
          </article>;
        }}/>
        {view.live && <small className="live-label">会话有新活动</small>}
      </div>
    </div>
  </>;
}
