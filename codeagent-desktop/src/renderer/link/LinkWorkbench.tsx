import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { LinkAgent, LinkCatalog, LinkResult } from '../../../electron/shared/link';
import { Icon } from '../app/Icon';
import { Composer } from './Composer';
import { UsagePanel } from './UsagePanel';
import { Timeline } from './Timeline';
import { ThreadTools } from './ThreadTools';
import { available, engineLabel, errorText, projectKey, projectName, readLocal, runLabel, sameSelection, storageKey, writeLocal, type Selection } from './state';

async function unwrap<T>(promise: Promise<LinkResult<T>>): Promise<T> {
  const result = await promise;
  if (!result.ok) throw new Error(errorText(result.error));
  return result.data;
}

export function LinkWorkbench() {
  const catalog = useQuery({queryKey:['link-catalog'],queryFn:() => unwrap(window.agentLink.catalog()),refetchInterval:12000});
  if (!catalog.data) return <div className="launch-screen"><Icon name="panel" size={32}/><h1>Sage Code</h1>
    <p role="status">{catalog.error?.message ?? '正在连接本机 Agent Link…'}</p>
    {catalog.isError && <button onClick={() => void catalog.refetch()}>重新连接</button>}</div>;
  return <Workbench key={catalog.data.instance} catalog={catalog.data} error={catalog.error?.message}
    reconnect={() => void catalog.refetch()}/>;
}

interface View { filter: string; selection: Selection | null }
function readView(key: string): View {
  const v = readLocal<View>(key);
  const s = v?.selection;
  return {filter:typeof v?.filter === 'string' ? v.filter : '',
    selection:s && typeof s.agentKey === 'string' && (s.sessionId === undefined || typeof s.sessionId === 'string') ? s : null};
}

function Workbench({catalog,error,reconnect}: {catalog:LinkCatalog; error?:string; reconnect():void}) {
  const queryClient = useQueryClient();
  const {agents,instance} = catalog;
  const viewKey = storageKey(instance,'view');
  const [view,setView] = useState(() => readView(viewKey));
  const [choices,setChoices] = useState<LinkAgent[]>([]);
  const [collapsed,setCollapsed] = useState<Set<string>>(() => new Set());
  const [showUsage,setShowUsage] = useState(false);
  const [opening,setOpening] = useState(false);
  const [windowError,setWindowError] = useState('');
  const usageToggle = useRef<HTMLButtonElement>(null);
  const windows = useQuery({queryKey:['tui-windows',instance],queryFn:() => unwrap(window.agentLink.tuiWindows()),refetchInterval:4000});
  const closeUsage = useCallback(() => { setShowUsage(false); usageToggle.current?.focus(); },[]);
  useEffect(() => {
    if (!showUsage) return;
    const escape = (event:KeyboardEvent) => { if (event.key==='Escape') closeUsage(); };
    window.addEventListener('keydown',escape);
    return () => window.removeEventListener('keydown',escape);
  },[showUsage,closeUsage]);
  const engines = [...new Set(agents.map(a => a.engine))];
  const filter = engines.includes(view.filter) ? view.filter : '';
  const visible = agents.filter(a => !filter || a.engine === filter);
  const appendQuote = useRef<((value:string) => boolean) | null>(null);
  const capabilityQueries = useQueries({queries:visible.map(agent => ({
    queryKey:['link-capabilities',instance,agent.key], queryFn:async () => {
      const result = await window.agentLink.capabilities(agent.key);
      if (result.ok) return result.data;
      if (result.error === 'LINK_UNSUPPORTED') return null;
      throw new Error(errorText(result.error));
    }, enabled:available(agent) && !error, staleTime:60000, refetchInterval:60000, retry:false
  }))});
  const caps = new Map(visible.map((agent,i) => [agent.key,capabilityQueries[i]!]));
  const queries = useQueries({queries:visible.map(agent => ({
    queryKey:['link-sessions',instance,agent.key],queryFn:() => unwrap(window.agentLink.sessions(agent.key)),
    enabled:available(agent) && !error && caps.get(agent.key)?.isSuccess && caps.get(agent.key)?.data?.sharedSessions !== false, refetchInterval:6000, retry:false
  }))});
  const histories = new Map(visible.map((agent,i) => [agent.key,queries[i]!]));
  const canChat = (agent: LinkAgent) => available(agent) && (caps.get(agent.key)?.data?.sharedSessions
    ?? (caps.get(agent.key)?.data === null && histories.get(agent.key)?.isSuccess === true));
  const projects = [...new Set(visible.map(agent => projectKey(agent.project)))];
  const active = visible.find(a => a.key === view.selection?.agentKey);
  const selection = active ? view.selection : null;
  const history = active ? histories.get(active.key)?.data ?? [] : [];
  const selectedSession = history.find(item => item.id === selection?.sessionId);
  const [facts,setFacts] = useState<{agentKey:string;sessionId:string;model:string;effort?:string}>();
  const onModel = useCallback((sessionId:string,model:string,effort?:string) => {
    if (active) setFacts(old => old?.agentKey === active.key && old.sessionId === sessionId && old.model === model && old.effort === effort
      ? old : {agentKey:active.key,sessionId,model,effort});
  },[active?.key]);
  const latest = facts && facts.agentKey === active?.key && facts.sessionId === selection?.sessionId ? facts : undefined;
  const actualModel = latest?.model ?? selectedSession?.actualModel;
  const actualEffort = latest ? latest.effort : selectedSession?.actualEffort;

  const select = useCallback((next: Selection | null, nextFilter = filter) => {
    const state = {filter:nextFilter, selection:next};
    writeLocal(viewKey,state);
    if (next) writeLocal(storageKey(instance,'last',nextFilter),next);
    setView(state);
    setChoices([]);
  },[viewKey,filter,instance]);
  // Wait for discovery before choosing the first real thread. Keep an explicit
  // empty composer or an older restored thread even if it isn't in the recent 30.
  const first = visible.find(canChat);
  const firstHistory = first && histories.get(first.key);
  useEffect(() => {
    if (selection || !first || !firstHistory?.isSuccess) return;
    select({agentKey:first.key,sessionId:firstHistory.data[0]?.id});
  },[selection,first?.key,firstHistory?.isSuccess,firstHistory?.data,select]);
  const refresh = () => { void queryClient.invalidateQueries({queryKey:['link-sessions',instance]}); };
  const openSession = useCallback((sessionId: string) => {
    if (active) select({agentKey:active.key,sessionId});
  },[active?.key,select]);
  function changeFilter(next: string) {
    const keep = active && (!next || active.engine === next);
    const last = readLocal<Selection>(storageKey(instance,'last',next));
    const valid = last && agents.some(a => a.key === last.agentKey && (!next || a.engine === next))
      && (last.sessionId === undefined || typeof last.sessionId === 'string');
    select(valid ? last : keep ? selection : null,next);
  }
  function start(candidates: LinkAgent[]) {
    const options = candidates.filter(canChat);
    if (options.length === 1) select({agentKey:options[0]!.key});
    else setChoices(options);
  }
  async function openTerminal() {
    if (!active || !selection?.sessionId || opening) return;
    setOpening(true); setWindowError('');
    try { await unwrap(window.agentLink.openTui({agentKey:active.key,sessionId:selection.sessionId,title:selectedSession?.title})); await windows.refetch(); }
    catch (err) { setWindowError((err as Error).message); }
    finally { setOpening(false); }
  }
  const newTargets = active ? visible.filter(a => projectKey(a.project) === projectKey(active.project)) : visible;
  return <div className="link-shell">
    <aside className="link-rail">
      <div className="brand"><span><Icon name="panel" size={19}/></span>Sage Code</div>
      <div className="rail-scroll">
        <div className="section-label">Agent</div>
        <div className="filters" role="group" aria-label="选择 Agent">
          {['',...engines].map(engine => <button key={engine} aria-pressed={filter === engine} onClick={() => changeFilter(engine)}>
            <Icon name={engine ? 'terminal' : 'list'}/>{engine ? engineLabel(engine) : '全部 Agent'}
          </button>)}
        </div>
        <button className="new-thread" disabled={!!error || !newTargets.some(canChat)} onClick={() => start(newTargets)}><Icon name="plus"/>新会话</button>
        {choices.length > 0 && <div className="target-picker" role="group" aria-label="选择新会话的 Agent 和工作区">
          <div className="section-heading"><small>选择执行 Agent</small><button aria-label="取消选择" onClick={() => setChoices([])}><Icon name="x"/></button></div>
          {choices.filter(a => visible.some(v => v.key === a.key && canChat(v)) && !error).map(a =>
            <button key={a.key} onClick={() => select({agentKey:a.key})}>{engineLabel(a.engine)}<small>{projectName(a.project)}</small></button>)}
        </div>}
        <nav aria-label="工作区与会话"><div className="section-label">工作区</div>
          {projects.map(project => {
            const group = visible.filter(agent => projectKey(agent.project) === project);
            const path = group[0]!.project;
            const rows = group.flatMap(agent => (available(agent) ? histories.get(agent.key)?.data ?? [] : []).map(session => ({agent,session})))
              .sort((a,b) => b.session.at.localeCompare(a.session.at));
            return <section key={project} className="workspace">
              <div className="workspace-head"><button aria-expanded={!collapsed.has(project)} title={path} onClick={() => {
                const next = new Set(collapsed);
                if (next.has(project)) next.delete(project); else next.add(project);
                setCollapsed(next);
              }}><Icon name="folder"/><span>{projectName(path)}</span></button>
              <button aria-label={'在 ' + path + ' 新建会话'} disabled={!!error || !group.some(canChat)} onClick={() => start(group)}><Icon name="plus" size={14}/></button></div>
              {!collapsed.has(project) && <>
                {rows.map(({agent,session}) => <button className="session-row" aria-current={sameSelection(selection,{agentKey:agent.key,sessionId:session.id})}
                  key={agent.key + ':' + session.id} onClick={() => select({agentKey:agent.key,sessionId:session.id})}>
                  <span>{session.title}</span><small>{[!filter && engineLabel(agent.engine),runLabel(session.runState) || (session.paused ? '暂停' : session.live && '活动中')].filter(Boolean).join(' · ')}</small></button>)}
                {group.map(a => {
                  const q = histories.get(a.key)!;
                  const note = caps.get(a.key)?.data?.sharedSessions === false ? '暂不支持共享会话' : !available(a) ? '工作区未运行' : caps.get(a.key)?.error?.message ??
                    (q.isError ? q.error.message : q.isPending ? '正在读取…' : !q.data?.length ? '暂无会话' : '');
                  return note && <p key={a.key} className="rail-note">{engineLabel(a.engine)} · {note}</p>;
                })}
              </>}
            </section>;
          })}
          {!agents.length && <p className="rail-note">请先在 Agent Link 中注册工作区。</p>}
        </nav>
      </div>
      {!!windows.data?.length && <div className="window-list"><div className="section-label window-heading">终端窗口 · {windows.data.length}
        {windows.data.length>=2 && <button title="将最近打开的两个终端排列在当前屏幕上" onClick={async () => {
          const result = await window.agentLink.tileTui();
          if (!result.ok) { setWindowError(errorText(result.error)); void windows.refetch(); }
        }}>双窗并排</button>}</div>{windows.data.map(win =>
        <button key={win.id} title={win.project + ' · 打开时的会话 ' + win.sessionId} onClick={async () => {
          const reply = await window.agentLink.focusTui(win.id);
          if (!reply.ok) void windows.refetch();
        }}><Icon name="terminal" size={14}/><span>{win.title}</span><small>{engineLabel(win.engine)}</small></button>)}</div>}
      <button ref={usageToggle} className="usage-toggle" aria-expanded={showUsage} onClick={() => setShowUsage(!showUsage)}><Icon name="chart"/>用量与额度</button>
      <div className="connection"><span className={error ? 'dot offline' : 'dot'}/>{error ? 'Link 连接中断' : '本机 Link 已连接'}
        <button aria-label="刷新 Link 连接和会话" onClick={() => { reconnect(); refresh(); }}><Icon name="refresh"/></button></div>
    </aside>
    <main className="link-main">
      <header className="thread-head"><small title={active?.project}>{active ? projectName(active.project) + ' / ' + engineLabel(active.engine) : '本机工作区'}</small>
        <h1>{selection?.sessionId ? selectedSession?.title || '历史会话' : active ? '新会话' : '工作区会话'}</h1>
        {actualModel && <small>实际模型 {actualModel}{actualEffort && ' · ' + actualEffort}</small>}
        <button className="open-tui" disabled={opening || !selection?.sessionId || !active || !canChat(active) || !!error}
          onClick={() => void openTerminal()}><Icon name="terminal" size={16}/>{opening?'正在打开…':'在 TUI 窗口打开'}</button></header>
      {windowError && <p className="window-error" role="alert">{windowError}</p>}
      {showUsage && <UsagePanel instance={instance} close={closeUsage}/>}
      {active && selection && canChat(active) && !error ? <div className="thread-body" key={JSON.stringify(selection)}>
        {selection.sessionId && <ThreadTools instance={instance} target={{agentKey:active.key,sessionId:selection.sessionId}} caps={caps.get(active.key)?.data} quote={text => appendQuote.current?.(text) ?? false}/>}
        {selection.sessionId ? <Timeline agentKey={active.key} sessionId={selection.sessionId}
          engine={engineLabel(active.engine)} onModel={onModel} anchorKey={storageKey(instance,'anchor',active.key,selection.sessionId)}/> :
          <div className="thread-empty"><Icon name="chat" size={28}/><h2>在 {projectName(active.project)} 开始对话</h2><p>消息将交给 {engineLabel(active.engine)}。</p></div>}
        <Composer instance={instance} target={selection} label={engineLabel(active.engine)} sessions={history} models={caps.get(active.key)?.data?.models ?? []} appendQuote={appendQuote} refresh={refresh} openSession={openSession}/>
      </div> : <div className="thread-empty"><Icon name="folder" size={28}/><p>{error || (active && !available(active) ?
        '请在 Agent Link 中启用支持共享会话的工作区。' : '从左侧选择会话，或在已运行的工作区新建会话。')}</p></div>}
    </main>
  </div>;
}
