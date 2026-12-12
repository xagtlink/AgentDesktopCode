import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueries, useQuery, useQueryClient, type Query } from '@tanstack/react-query';
import type { LinkAgent, LinkCatalog, LinkResult, LinkSession } from '../../../electron/shared/link';
import { Icon } from '../app/Icon';
import { Composer } from './Composer';
import { UsagePanel } from './UsagePanel';
import { Timeline } from './Timeline';
import { ThreadTools } from './ThreadTools';
import { ReviewPanel, useWorkspaceGit } from './ReviewPanel';
import { WorkbenchSearch, type WorkbenchCommand } from './WorkbenchSearch';
import { AttentionQueue } from './AttentionQueue';
import { DockedTerminal } from './DockedTerminal';
import { LinkSetup } from './LinkSetup';
import { available, engineLabel, errorText, projectKey, projectName, readLocal, runLabel, sameSelection, storageKey, writeLocal, type Selection } from './state';

async function unwrap<T>(promise: Promise<LinkResult<T>>): Promise<T> {
  const result = await promise;
  if (!result.ok) throw new Error(errorText(result.error));
  return result.data;
}

export function LinkWorkbench() {
  const catalog = useQuery({queryKey:['link-catalog'],queryFn:() => unwrap(window.agentLink.catalog()),refetchInterval:12000});
  if (!catalog.data) return <main className="launch-screen"><h1>Sage Code</h1>
    {catalog.isError ? <LinkSetup stage="disconnected" detail={catalog.error.message}/> :
      <p role="status">正在连接本机 Agent Link…</p>}</main>;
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
  const [reviewOpen,setReviewOpen] = useState(false);
  const [searchOpen,setSearchOpen] = useState(false);
  const [railOpen,setRailOpen] = useState(false);
  const [activityView,setActivityView] = useState<'inline'|'side'>(() => readLocal('sage.activityView')==='side'?'side':'inline');
  const [theme,setTheme] = useState<'dark'|'light'>(() => readLocal('sage.theme')==='light'?'light':'dark');
  const [refreshToken,setRefreshToken] = useState(0);
  const [focusVersion,setFocusVersion] = useState(0);
  const [dockId,setDockId] = useState<number|null>(null);
  const [overlayReview,setOverlayReview] = useState(() => window.matchMedia?.('(max-width:1100px)').matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.('(max-width:1100px)');
    if (!media) return;
    const update = () => setOverlayReview(media.matches);
    media.addEventListener('change',update);
    return () => media.removeEventListener('change',update);
  },[]);
  const gitToggle = useRef<HTMLButtonElement>(null);
  const toggleActivity = () => {
    const next = activityView==='inline'?'side':'inline';
    setActivityView(next); writeLocal('sage.activityView',next);
  };
  useEffect(() => { document.documentElement.dataset.theme = theme; },[theme]);
  const [opening,setOpening] = useState(false);
  const [windowError,setWindowError] = useState('');
  const usageToggle = useRef<HTMLButtonElement>(null);
  const windows = useQuery({queryKey:['tui-windows',instance],queryFn:() => unwrap(window.agentLink.tuiWindows()),refetchInterval:4000});
  const docked = windows.data?.find(win => win.id===dockId);
  useEffect(() => {
    if (reviewOpen) document.querySelector<HTMLButtonElement>('.workspace-review-head button')?.focus({preventScroll:true});
  },[reviewOpen]);
  const closeUsage = useCallback(() => { setShowUsage(false); usageToggle.current?.focus(); },[]);
  useEffect(() => {
    function shortcut(event:KeyboardEvent) {
      if (event.isComposing || event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase()==='k') {
        event.preventDefault(); setSearchOpen(open => !open); return;
      }
      if (event.key!=='Escape' || searchOpen || event.target instanceof HTMLSelectElement || document.querySelector('dialog[open]')) return;
      if (showUsage) closeUsage();
      else if (railOpen) setRailOpen(false);
      else if (reviewOpen) { setReviewOpen(false); gitToggle.current?.focus(); }
    }
    window.addEventListener('keydown',shortcut);
    return () => window.removeEventListener('keydown',shortcut);
  },[searchOpen,showUsage,closeUsage,reviewOpen,railOpen]);
  const engines = [...new Set(agents.map(a => a.engine))];
  const filter = engines.includes(view.filter) ? view.filter : '';
  const visible = agents.filter(a => !filter || a.engine === filter);
  const appendQuote = useRef<((value:string) => boolean) | null>(null);
  const capabilityQueries = useQueries({queries:visible.map(agent => ({
    queryKey:['link-capabilities',instance,agent.key,agent.engine,agent.backendStoreId], queryFn:async () => {
      const result = await window.agentLink.capabilities(agent.key);
      if (result.ok) return result.data;
      if (result.error === 'LINK_UNSUPPORTED') return null;
      throw new Error(errorText(result.error));
    }, enabled:available(agent) && !error, staleTime:1000, refetchOnWindowFocus:'always' as const,
    refetchInterval:(q:Pick<Query,'state'>) => q.state.status==='error' ? 6000 : agent.key===view.selection?.agentKey ? 15000 : false, retry:false
  }))});
  const caps = new Map(visible.map((agent,i) => [agent.key,capabilityQueries[i]!]));
  const queries = useQueries({queries:visible.map(agent => ({
    queryKey:['link-sessions',instance,agent.key,agent.backendStoreId],queryFn:() => unwrap(window.agentLink.sessions(agent.key)),
    enabled:available(agent) && !error && caps.get(agent.key)?.isSuccess && caps.get(agent.key)?.data?.sharedSessions !== false, refetchInterval:6000, retry:false
  }))});
  const histories = new Map(visible.map((agent,i) => [agent.key,queries[i]!]));
  const canChat = (agent: LinkAgent) => available(agent) && (caps.get(agent.key)?.data?.sharedSessions
    ?? (caps.get(agent.key)?.data === null && histories.get(agent.key)?.isSuccess === true));
  const projects = [...new Set(visible.map(agent => projectKey(agent.project)))];
  const active = visible.find(a => a.key === view.selection?.agentKey) ?? visible.find(a=>available(a) && a.engine==='codex') ?? visible[0];
  const selection = active && view.selection?.agentKey===active.key ? view.selection : null;
  const history = active ? histories.get(active.key)?.data ?? [] : [];
  const selectedSession = history.find(item => item.id === selection?.sessionId);
  const git = useWorkspaceGit(instance,active);
  const [facts,setFacts] = useState<{agentKey:string;sessionId:string;model:string;effort?:string;configured?:string;funding?:string}>();
  const onModel = useCallback((sessionId:string,model:string,effort?:string,configured?:string,funding?:string) => {
    if (active) setFacts(old => old?.agentKey === active.key && old.sessionId === sessionId && old.model === model && old.effort === effort && old.configured === configured && old.funding === funding
      ? old : {agentKey:active.key,sessionId,model,effort,configured,funding});
  },[active?.key]);
  const latest = facts && facts.agentKey === active?.key && facts.sessionId === selection?.sessionId ? facts : undefined;
  const actualModel = latest?.model ?? selectedSession?.actualModel;
  const draftModel = !selection?.sessionId && active ? caps.get(active.key)?.data : undefined;
  const funding = latest?.funding ?? draftModel?.funding;
  const configured = latest?.configured ?? draftModel?.configuredModel;
  const actualEffort = latest ? latest.effort : selectedSession?.actualEffort;

  const select = useCallback((next: Selection | null, nextFilter = filter) => {
    const state = {filter:nextFilter, selection:next};
    writeLocal(viewKey,state);
    if (next) writeLocal(storageKey(instance,'last',nextFilter),next);
    setView(state);
    setChoices([]);
    setRailOpen(false);
  },[viewKey,filter,instance]);
  // Wait for discovery before choosing the first real thread. Keep an explicit
  // empty composer or an older restored thread even if it isn't in the recent 30.
  const first = visible.find(canChat);
  const firstHistory = first && histories.get(first.key);
  useEffect(() => {
    if (selection || !first || !firstHistory?.isSuccess) return;
    select({agentKey:first.key,sessionId:firstHistory.data[0]?.id});
  },[selection,first?.key,firstHistory?.isSuccess,firstHistory?.data,select]);
  const refresh = () => {
    void queryClient.invalidateQueries({queryKey:['link-sessions',instance]});
    setRefreshToken(value => value+1);
  };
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
    if (!active || active.engine === 'sage-pi' || !selection?.sessionId || opening) return;
    setOpening(true); setWindowError('');
    try { await unwrap(window.agentLink.openTui({agentKey:active.key,sessionId:selection.sessionId,title:selectedSession?.title})); await windows.refetch(); }
    catch (err) { setWindowError((err as Error).message); }
    finally { setOpening(false); }
  }
  const newTargets = active ? visible.filter(a => projectKey(a.project) === projectKey(active.project)) : visible;
  function toggleReview() { setShowUsage(false); setReviewOpen(value => !value); }
  const commands:WorkbenchCommand[] = [];
  if (searchOpen) {
    if (active) commands.push({id:'changes',label:'审阅变更',detail:projectName(active.project),icon:'branch',run:() => { setReviewOpen(true); setShowUsage(false); }});
    if (active && active.engine !== 'sage-pi' && selection?.sessionId && canChat(active)) commands.push({id:'terminal',label:'在 TUI 窗口打开',detail:engineLabel(active.engine),icon:'terminal',run:() => void openTerminal()});
    commands.push({id:'usage',label:'会员、Bot、定时任务与用量',icon:'chart',run:() => setShowUsage(true)});
    commands.push({id:'activity',label:activityView==='inline'?'并行观察执行记录':'正文内显示执行记录',icon:'panel',run:toggleActivity});
    for (const agent of agents) {
      const sessions = queryClient.getQueryData<LinkSession[]>(['link-sessions',instance,agent.key,agent.backendStoreId]) ?? [];
      const detail = projectName(agent.project)+' / '+engineLabel(agent.engine);
      if (available(agent)) commands.push({id:'agent-'+agent.key,label:engineLabel(agent.engine),detail:agent.project,icon:'terminal',
        run:() => select({agentKey:agent.key,sessionId:sessions[0]?.id},agent.engine)});
      for (const session of sessions) commands.push({id:JSON.stringify([agent.key,session.id]),label:session.title,detail,icon:'chat',
        run:() => select({agentKey:agent.key,sessionId:session.id},agent.engine)});
    }
  }
  return <div className={'link-shell'+(railOpen?' rail-open':'')}>
    {railOpen && <button className="rail-scrim" aria-label="收起导航" onClick={() => setRailOpen(false)}/>}
    <aside className="link-rail" id="workspace-navigation">
      <div className="brand"><span aria-hidden="true"></span>Sage Code</div>
      <button className="search-toggle" onClick={async () => {
        try { const reply = await window.agentLink.openCloudDevelopment(); if (!reply.ok) setWindowError(errorText(reply.error)); }
        catch { setWindowError('无法打开云开发工作区。'); }
      }}><Icon name="folder"/>云开发</button>
      <button className="search-toggle" onClick={() => setSearchOpen(true)}><Icon name="search"/>搜索工作台<kbd>Ctrl K</kbd></button>
      <div className="rail-scroll">
        <div className="section-label">Agent</div>
        <div className="filters" role="group" aria-label="选择 Agent">
          {['',...engines].map(engine => <button key={engine} aria-pressed={filter === engine} onClick={() => changeFilter(engine)}>
            {engine ? <span className={'engine-mark engine-'+engine.split('-')[0]} aria-hidden="true">{engine.startsWith('claude')?'✳':'›_'}</span> : <Icon name="list"/>}{engine ? engineLabel(engine) : '全部 Agent'}
          </button>)}
        </div>
        <button className="new-thread" disabled={!!error || !newTargets.some(canChat)} onClick={() => start(newTargets)}><Icon name="plus"/>新会话</button>
        {choices.length > 0 && <div className="target-picker" role="group" aria-label="选择新会话的 Agent 和工作区">
          <div className="section-heading"><small>选择执行 Agent</small><button aria-label="取消选择" onClick={() => setChoices([])}><Icon name="x"/></button></div>
          {choices.filter(a => visible.some(v => v.key === a.key && canChat(v)) && !error).map(a =>
            <button key={a.key} onClick={() => select({agentKey:a.key})}>{engineLabel(a.engine)}<small>{projectName(a.project)}</small></button>)}
        </div>}
        <AttentionQueue instance={instance} entries={visible.flatMap(agent=>(histories.get(agent.key)?.data ?? []).map(session=>({
          agent,session,controls:!error && !!caps.get(agent.key)?.data?.controls
        })))} select={next => {setDockId(null);setFocusVersion(v=>v+1);select(next);}}/>
        <nav aria-label="工作区与会话"><div className="section-label">工作区</div>
          {projects.map(project => {
            const group = visible.filter(agent => projectKey(agent.project) === project);
            const path = group[0]!.project;
            const rows = group.flatMap(agent => (available(agent) ? histories.get(agent.key)?.data ?? [] : []).map(session => ({agent,session})))
              .sort((a,b) => b.session.at.localeCompare(a.session.at));
            return <section key={project} className="workspace">
              <div className="workspace-head"><button className="project-expand" aria-label={'展开或收起 '+projectName(path)} aria-expanded={!collapsed.has(project)} onClick={() => {
                const next = new Set(collapsed);
                if (next.has(project)) next.delete(project); else next.add(project);
                setCollapsed(next);
              }}><Icon name="chevron" size={12}/></button><button className="project-select" title={path} onClick={() => {
                const agent = group.find(a => a.key===active?.key) ?? group.find(canChat) ?? group[0]!;
                select({agentKey:agent.key,sessionId:agent.key===selection?.agentKey ? selection.sessionId : histories.get(agent.key)?.data?.[0]?.id});
              }}><Icon name="folder" size={14}/><span>{projectName(path)}</span></button>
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
          {!agents.length && <p className="rail-note">暂无工作区</p>}
        </nav>
      </div>
      {!!windows.data?.length && <div className="window-list"><div className="section-label window-heading">终端窗口 · {windows.data.length}
        {windows.data.filter(win=>!win.docked && win.id!==dockId).length>=2 && <button title="将最近打开的两个终端排列在当前屏幕上" onClick={async () => {
          const result = await window.agentLink.tileTui();
          if (!result.ok) { setWindowError(errorText(result.error)); void windows.refetch(); }
        }}>双窗并排</button>}</div>{windows.data.map(win =>
        <div key={win.id} className="terminal-shortcut"><button title={win.project + ' · 打开时的会话 ' + win.sessionId} onClick={async () => {
          const reply = await window.agentLink.focusTui(win.id);
          if (!reply.ok) void windows.refetch();
        }}><Icon name="terminal" size={14}/><span>{win.title}</span><small>{engineLabel(win.engine)}</small></button>
          <button aria-label={'停靠 '+win.title} title="停靠到工作台" aria-pressed={dockId===win.id}
            onClick={() => {setDockId(win.id);setRailOpen(false);}}><Icon name="panel" size={14}/></button></div>)}</div>}
      <div className="rail-footer"><button ref={usageToggle} className="usage-toggle" aria-expanded={showUsage} onClick={() => { setRailOpen(false); setShowUsage(!showUsage); }}><Icon name="chart"/>工作区工具</button>
        <button className="theme-toggle" title={theme==='dark'?'切换浅色主题':'切换深色主题'} aria-label={theme==='dark'?'切换浅色主题':'切换深色主题'} onClick={() => {
          const next=theme==='dark'?'light':'dark'; setTheme(next); writeLocal('sage.theme',next);
        }}>◐</button></div>
      <div className="connection"><span className={error ? 'dot offline' : 'dot'}/>{error ? 'Link 连接中断' : '本机 Link 已连接'}
        <button aria-label="刷新 Link 连接和会话" onClick={() => { reconnect(); refresh(); }}><Icon name="refresh"/></button></div>
    </aside>
    <main className="link-main">
      <header className="workbench-bar">
        <button className="rail-toggle" aria-label="工作区导航" aria-expanded={railOpen} aria-controls="workspace-navigation" onClick={() => setRailOpen(!railOpen)}><Icon name="panel"/></button>
        <div className="location" title={active?.project}><Icon name="folder"/><span>{active ? projectName(active.project) : '本机工作区'}</span>
          {active && <><i>/</i><b>{engineLabel(active.engine)}</b></>}</div>
        <div className="bar-actions">
          {git.data && <span className="git-branch" title={git.data.root}><Icon name="branch" size={14}/>{git.data.branch ?? git.data.head?.slice(0,8) ?? '新仓库'}</span>}
          <button ref={gitToggle} className="review-toggle" aria-expanded={!!active && reviewOpen} disabled={!active} onClick={toggleReview}>
            <Icon name="branch"/>变更{git.data && <span>{git.data.files.length}</span>}</button>
          {active?.engine !== 'sage-pi' && <button className="open-tui" aria-label="在 TUI 窗口打开" title="在 TUI 窗口打开" disabled={opening || !selection?.sessionId || !active || !canChat(active) || !!error}
            onClick={() => void openTerminal()}><Icon name="terminal" size={16}/><span>{opening?'正在打开…':'TUI 窗口'}</span></button>}
        </div>
      </header>
      {windowError && <p className="window-error" role="alert">{windowError}</p>}
      {showUsage && <UsagePanel instance={instance} agent={active} close={closeUsage}/>}
      <div className={'desk-panes'+(reviewOpen && active?' reviewing':'')}><div className="conversation-pane">
      <header className="thread-head"><div className="thread-heading">
        <h1 title={selectedSession?.title}>{selection?.sessionId ? selectedSession?.title || '历史会话' : active ? '新会话' : '工作区会话'}</h1>
        {active && <small><span className={'engine-dot engine-'+active.engine.split('-')[0]}></span>{engineLabel(active.engine)}{funding && (funding === 'member' ? ' · 会员额度' : ' · 自配模型')}{actualModel ? ' · '+actualModel : configured ? ' · 已选 '+configured : ''}{actualEffort && ' · '+actualEffort}</small>}</div>
        {selection?.sessionId && <button className="activity-choice" aria-pressed={activityView==='side'} title={activityView==='inline'?'并行观察执行记录':'正文内显示执行记录'} onClick={toggleActivity}><Icon name="list"/><span>执行记录</span></button>}
      </header>
      {active && selection && canChat(active) ? <div className="thread-body" key={JSON.stringify([selection.agentKey,selection.sessionId])}>
        {error && <p role="status" className="link-notice">{error}</p>}
        {selection.sessionId && <ThreadTools instance={instance} target={{agentKey:active.key,sessionId:selection.sessionId}}
          caps={caps.get(active.key)?.data} approval={selection.approval} focusVersion={focusVersion}/>}
        {selection.sessionId ? <Timeline agentKey={active.key} sessionId={selection.sessionId}
          refreshToken={refreshToken} activeTurn={selectedSession?.runState==='RUNNING' || selectedSession?.runState==='PREPARING'} activityView={activityView}
          engine={engineLabel(active.engine)} onModel={onModel} anchorKey={storageKey(instance,'anchor',active.key,selection.sessionId)}/> :
          <div className="thread-empty"><Icon name="chat" size={28}/><h2>在 {projectName(active.project)} 开始对话</h2><p>消息将交给 {engineLabel(active.engine)}。</p></div>}
        <Composer key={active.backendStoreId??''} instance={instance} store={active.backendStoreId}
          reload={()=>void caps.get(active.key)?.refetch()} target={{agentKey:selection.agentKey,sessionId:selection.sessionId}} label={engineLabel(active.engine)} sessions={history} caps={caps.get(active.key)?.data ?? undefined} models={caps.get(active.key)?.data?.models ?? []} appendQuote={appendQuote} refresh={refresh} openSession={openSession}/>
      </div> : <div className="thread-empty">{error || !active || !available(active) || caps.get(active.key)?.data?.sharedSessions === false ?
        <LinkSetup stage={error ? 'disconnected' : !active ? 'empty' : !active.enabled ? 'disabled' : !active.running ? 'stopped' : 'unsupported'}
          detail={error} instance={instance}/> :
        <p role="status">{caps.get(active.key)?.error?.message || histories.get(active.key)?.error?.message || '正在读取工作区会话…'}</p>}
        {active && (caps.get(active.key)?.isError || histories.get(active.key)?.isError) && <button className="history-button" onClick={() => {
          void caps.get(active.key)?.refetch(); refresh();
        }}>重新读取会话</button>}</div>}
      {docked && <DockedTerminal key={docked.id} id={docked.id} title={engineLabel(docked.engine)+' · '+docked.title}
        occluded={searchOpen || showUsage || railOpen || (overlayReview && reviewOpen)}
        onPopout={() => { setDockId(null); void windows.refetch(); }} onError={setWindowError}/>}
      </div>
      {reviewOpen && active && <ReviewPanel key={JSON.stringify([instance,active.key,selection?.sessionId])} instance={instance} agent={active} agents={agents} sessionId={selection?.sessionId}
        canReviewTurn={!!caps.get(active.key)?.data?.review} quote={text => appendQuote.current?.(text) ?? false}
        close={() => { setReviewOpen(false); gitToggle.current?.focus(); }}/>}
      </div>
    </main>
    {searchOpen && <WorkbenchSearch commands={commands} close={() => setSearchOpen(false)}/>}
  </div>;
}
