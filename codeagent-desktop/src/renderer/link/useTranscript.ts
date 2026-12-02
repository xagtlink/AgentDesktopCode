import { useEffect, useRef, useState } from 'react';
import type { LinkPage, LinkTarget, PageRequest } from '../../../electron/shared/link';
import { errorText, readLocal } from './state';
import { applyTranscriptPage, emptyTranscript, type ReadDirection, type Transcript } from './transcript';

interface Options extends LinkTarget {
  anchorKey: string;
  activeTurn?: boolean;
  refreshToken?: number;
  onModel(sessionId: string, model: string, effort?: string, configured?: string, funding?: string): void;
  beforeUpdate(direction: ReadDirection, changed: boolean, bookmarked: boolean): void;
}

export function useTranscript(options: Options) {
  const {agentKey,sessionId,anchorKey,activeTurn,refreshToken} = options;
  const callbacks = useRef(options);
  callbacks.current = options;
  const [view,setView] = useState(emptyTranscript);
  const [error,setError] = useState('');
  const [loading,setLoading] = useState(true);
  const [paging,setPaging] = useState(false);
  const controls = useRef<{wake(): void; older(): void} | null>(null);

  useEffect(() => {
    let current = emptyTranscript;
    let closed = false;
    let running = false;
    let pendingWake = false;
    let olderBusy = false;
    let first = true;
    let failures = 0;
    let checkSequence = false;
    let timer: ReturnType<typeof setTimeout>;
    const saved = readLocal<string>(anchorKey);
    const bookmark = typeof saved === 'string' && /^[1-9]\d{0,12}$/.test(saved) ? Number(saved) : 0;
    async function read(query: Partial<PageRequest>) {
      const result = await window.agentLink.transcript({agentKey,sessionId,...query});
      if (!result.ok) throw new Error(result.error);
      return result.data;
    }
    function update(page: LinkPage, direction: ReadDirection) {
      const next: Transcript = applyTranscriptPage(current,page,direction);
      if (next !== current || direction === 'initial') {
        callbacks.current.beforeUpdate(direction,next.rows !== current.rows,!!bookmark);
        current = next;
        setView(next);
      }
      if (page.actualModel || page.configuredModel) callbacks.current.onModel(sessionId,page.actualModel ?? '',page.actualEffort,page.configuredModel,page.funding);
    }
    function showError(e: unknown) {
      setError(errorText(e instanceof Error ? e.message : 'LINK_UNAVAILABLE'));
    }
    async function poll() {
      clearTimeout(timer);
      if (running) { pendingWake = true; return; }
      running = true;
      let delay = 3000;
      try {
        const query = first ? (bookmark ? {before:String(bookmark + 1)} : {})
          : {after:current.stable.at(-1)?.id ?? '0',liveSeq:checkSequence ? 0 : current.liveSeq};
        const page = await read(query);
        if (closed) return;
        const seq = page.items.find(row => row.id === 'live')?.seq;
        const changedTail = seq !== undefined && seq !== current.liveSeq;
        const recovering = failures > 0 || checkSequence;
        // The sequence counter belongs to the Worker process. Confirm a
        // lower value with an uncursored live read after a process restart.
        checkSequence = seq !== undefined && seq < current.liveSeq && !recovering;

        // A bookmarked historical page may also carry today's live tail. Wait
        // until forward paging reaches its position before showing the tail.
        const atHistory = (first && bookmark) || (!first && page.items.filter(row => row.id !== 'live').length === 20);
        update(atHistory ? {...page,items:page.items.filter(row => row.id !== 'live')} : page,
          first ? 'initial' : recovering ? 'reconnect' : 'forward');
        failures = 0;
        first = false;
        setError('');
        if (atHistory || checkSequence) delay = 120;
        else if (page.live || callbacks.current.activeTurn) delay = changedTail ? 350 : 800;
        if (document.hidden) delay = 5000;
      } catch (e) {
        if (!closed) { failures++; showError(e); }
        delay = Math.min(10000,1000 * 2 ** Math.min(failures - 1,4));
      } finally {
        running = false;
        if (!closed) {
          setLoading(false);
          timer = setTimeout(() => void poll(),pendingWake ? 0 : delay);
          pendingWake = false;
        }
      }
    }
    async function older() {
      if (closed || olderBusy || !current.before) return;
      olderBusy = true;
      setPaging(true);
      try {
        const page = await read({before:current.before});
        if (!closed) update(page,'earlier');
      } catch (e) { if (!closed) showError(e); }
      finally { olderBusy = false; if (!closed) setPaging(false); }
    }
    const wake = () => { if (!document.hidden) void poll(); };
    controls.current = {wake,older};
    document.addEventListener('visibilitychange',wake);
    window.addEventListener('online',wake);
    void poll();
    return () => {
      closed = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange',wake);
      window.removeEventListener('online',wake);
      controls.current = null;
    };
  },[agentKey,sessionId,anchorKey]);

  const lastHint = useRef({activeTurn,refreshToken});
  useEffect(() => {
    if (activeTurn !== lastHint.current.activeTurn || refreshToken !== lastHint.current.refreshToken)
      controls.current?.wake();
    lastHint.current = {activeTurn,refreshToken};
  },[activeTurn,refreshToken]);
  return {view,error,loading,paging,earlier:() => controls.current?.older(),retry:() => controls.current?.wake()};
}
