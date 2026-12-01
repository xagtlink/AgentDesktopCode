import { useEffect, useRef, useState } from 'react';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { LinkAgent } from '../../../electron/shared/link';
import type { GitFile, GitStatus, GitTarget } from '../../../electron/shared/workbenchGit';
import { Icon } from '../app/Icon';
import { GitTools, type GitAction } from './GitTools';
import { ReviewDiff } from './ReviewDiff';
import { engineLabel, projectKey, projectName, readLocal, storageKey, writeLocal } from './state';
import { gitResult, useWorkspaceGit, workspaceGitKey } from './workspaceGit';

type Area = 'working'|'staged';
interface Choice { path:string; area:Area }
interface Props {
  instance:string;
  agent:LinkAgent;
  agents?:LinkAgent[];
  worktree?:string;
  selectWorktree(worktree?:string):void;
  quote(text:string):void;
}
interface Draft {message:string; version:string}

export function WorkspaceReview(props:Props) {
  const status = useWorkspaceGit(props.instance,props.agent,props.worktree);
  if (typeof window.agentLink.gitStatus !== 'function') return <p className="review-notice">请更新桌面客户端以读取本地 Git。</p>;
  if (!status.data || status.error) return <div className="workspace-review-scroll">
    <p role={status.error ? 'alert' : 'status'}>{status.error?.message || '正在读取工作树…'}</p>
    {status.error && <button onClick={() => void status.refetch()}>重新读取</button>}
    {props.worktree && <button onClick={() => props.selectWorktree(undefined)}>返回会话工作树</button>}
  </div>;
  return <Repository key={status.data.root} {...props} status={status.data} refresh={() => void status.refetch()}/>;
}

function Repository({instance,agent,agents,worktree,selectWorktree,quote,status,refresh}:Props & {status:GitStatus;refresh():void}) {
  const queryClient = useQueryClient();
  const target:GitTarget = {agentKey:agent.key,worktree};
  const statusKey = workspaceGitKey(instance,agent,worktree);
  const mutationKey = ['write-git',instance,projectKey(status.root)];
  const busy = useIsMutating({mutationKey}) > 0;
  const inFlight = useRef(false);
  const [tools,setTools] = useState(false);
  const [notice,setNotice] = useState('');
  const draftKey = storageKey(instance,'git-message',projectKey(status.root));
  const readDraft = ():Draft => {
    const saved = readLocal<Draft>(draftKey);
    return saved && typeof saved.message === 'string' && typeof saved.version === 'string' ? saved : {message:'',version:''};
  };
  const [draft,setDraft] = useState(readDraft);
  function saveDraft(value:Draft) {
    writeLocal(draftKey,value.message ? value : null);
    setDraft(value);
  }
  useEffect(() => {
    const reload = (event:StorageEvent) => { if (event.key === draftKey) setDraft(readDraft()); };
    window.addEventListener('storage',reload);
    return () => window.removeEventListener('storage',reload);
  },[draftKey]);
  const [picked,setPicked] = useState<Choice>();
  const groups = {
    working:status.files.filter(file => file.working !== ' ' || file.conflict),
    staged:status.files.filter(file => file.index !== ' ' && !file.conflict)
  };
  const fallback = groups.working[0] ? {path:groups.working[0].path,area:'working' as const} :
    groups.staged[0] && {path:groups.staged[0].path,area:'staged' as const};
  const selected = picked && groups[picked.area].some(f => f.path === picked.path) ? picked : fallback;
  const file = selected && groups[selected.area].find(f => f.path === selected.path);
  function citationPath(path:string) {
    return projectKey(agent.project) === projectKey(status.root) ? path : status.root.replace(/[\\/]+$/,'') + '/' + path;
  }
  const diff = useQuery({
    queryKey:['workspace-diff',instance,status.root,status.version,selected?.path,selected?.area],
    queryFn:() => gitResult(window.agentLink.gitDiff({...target,path:selected!.path,area:selected!.area})),
    enabled:!!selected, staleTime:4000, retry:false
  });
  const change = useMutation({
    mutationKey,
    mutationFn:(action:GitAction) => gitResult(window.agentLink.gitWrite({...target,version:status.version,...action})),
    onSuccess:(next,action) => {
      queryClient.setQueryData(statusKey,next);
      if (action.kind === 'commit') {
        const current = readDraft();
        if (current.message.trim() === action.message && current.version === status.version) saveDraft({message:'',version:''});
        setTools(true);
        setNotice('已提交 ' + (next.head?.slice(0,8) || ''));
      } else {
        if (action.kind === 'stage' || action.kind === 'unstage' || action.kind === 'stageHunk') {
          const current = readDraft();
          if (current.message && current.version === status.version) saveDraft({...current,version:next.version});
        }
        setNotice(({stage:'已暂存文件',unstage:'已取消暂存',stageHunk:'已暂存该差异块',fetch:'已获取远端状态',
          push:'已推送',pull:'快进拉取完成',switch:'已切换分支',create:'已创建并切换分支'})[action.kind]);
      }
    },
    onError:(error) => setNotice(error.message),
    onSettled:() => {
      inFlight.current = false;
      void queryClient.invalidateQueries({queryKey:['workspace-git',instance]});
      void queryClient.invalidateQueries({queryKey:['git-refs',instance]});
      void queryClient.invalidateQueries({queryKey:['workspace-diff',instance,status.root]});
    }
  });
  function write(action:GitAction) {
    if (inFlight.current || queryClient.isMutating({mutationKey})) return;
    inFlight.current = true;
    setNotice('');
    change.mutate(action);
  }
  const changedSinceDraft = !!draft.message && draft.version !== status.version;
  const canCommit = !busy && !!groups.staged.length && draft.message.trim().length > 0 && !changedSinceDraft &&
    !status.files.some(f => f.conflict) && !status.operation;
  const linkedAgents = [...new Set((agents || [agent]).filter(a =>
    projectKey(a.project) === projectKey(status.root) || (!worktree && projectKey(a.project) === projectKey(agent.project))).map(a => engineLabel(a.engine)))];
  return <>
    <div className="workspace-review-scroll">
      <div className="review-repository"><div title={status.root}><small>{worktree ? '审阅工作树' : '会话工作树'} · {projectName(status.root)}</small>
        <strong><Icon name="branch" size={14}/>{status.branch || '分离 HEAD · ' + (status.head?.slice(0,8) || '')}</strong></div>
        <button title="刷新工作树" aria-label="刷新工作树" disabled={busy} onClick={() => {
          refresh();
          if (selected) void diff.refetch();
        }}><Icon name="refresh" size={15}/></button></div>
      {worktree && <p className="git-path">{status.root} <button onClick={() => selectWorktree(undefined)}>返回会话工作树</button></p>}
      {status.operation && <p className="review-notice">当前 Git 操作 · {status.operation}</p>}
      <button className="git-tools-toggle" aria-expanded={tools} onClick={() => setTools(!tools)}>
        <Icon name="chevron" size={13}/>分支、同步与历史
        {status.upstream && <small title={status.upstream}>↑{status.ahead} ↓{status.behind}</small>}
      </button>
      {tools && <GitTools instance={instance} status={status} target={target} agents={linkedAgents}
        busy={busy} write={write} selectWorktree={selectWorktree} report={setNotice}/>}
      {(['working','staged'] as const).map(area => <FileGroup key={area} area={area} files={groups[area]} selected={selected}
        busy={busy} choose={setPicked} write={write}/>)}
      {file && selected && <article className="review-patch">
        <h4>{file.originalPath && file.originalPath + ' → '}{file.path}</h4>
        <div className="review-caption">{selected.area === 'staged' ? '已暂存差异' : '未暂存差异'}</div>
        {diff.error ? <p role="alert">{diff.error.message}</p> : diff.isPending ? <p>正在读取差异…</p> : <>
          {diff.data.binary && <p>二进制文件</p>}
          {diff.data.truncated && <p>文件较大，当前只显示部分差异。</p>}
          {diff.data.patch ? <ReviewDiff key={selected.area + '/' + file.path} patch={diff.data.patch}
            path={citationPath(file.path)} oldPath={file.originalPath && (selected.area === 'staged' || file.working === 'R') ? citationPath(file.originalPath) : undefined}
            quote={quote} hunkTokens={diff.data.hunkTokens} busy={busy}
            onStageHunk={selected.area === 'working' && !file.conflict ? token => write({kind:'stageHunk',path:file.path,hunkToken:token}) : undefined}/> :
            !diff.data.binary && !diff.data.truncated && <p>没有可显示的文本差异。</p>}
        </>}
      </article>}
    </div>
    <form className="git-commit" onSubmit={e => {e.preventDefault(); if (canCommit) write({kind:'commit',message:draft.message.trim()});}}>
      <label htmlFor="git-message">提交说明</label>
      <textarea id="git-message" rows={2} placeholder="概述本次已暂存的修改" value={draft.message} disabled={busy}
        onChange={e => saveDraft({message:e.target.value,version:draft.message ? draft.version : status.version})}/>
      {changedSinceDraft && <div className="git-draft-review">工作树已更新。<button type="button"
        onClick={() => saveDraft({...draft,version:status.version})}>已核对当前暂存区</button></div>}
      <button className="git-commit-button" disabled={!canCommit}>
        {change.isPending && change.variables?.kind === 'commit' ? '正在提交…' : '提交已暂存的 ' + groups.staged.length + ' 个文件'}</button>
    </form>
    {notice && <small className="review-notice" role="status">{notice}</small>}
  </>;
}

function FileGroup({area,files,selected,busy,choose,write}:{area:Area;files:GitFile[];selected?:Choice;busy:boolean;
  choose(value:Choice):void;write(action:GitAction):void}) {
  const working = area === 'working';
  const [limit,setLimit] = useState(80);
  return <section className="review-files"><h3>{working ? '未暂存' : '已暂存'} <span>{files.length}</span></h3>
    {!files.length && <p>没有文件</p>}
    {files.slice(0,limit).map(file => {
      const code = file.conflict ? 'U' : working ? file.working : file.index;
      return <div className="review-file" data-selected={selected?.area === area && selected.path === file.path} key={file.path}>
        <button className="review-file-select" aria-pressed={selected?.area === area && selected.path === file.path}
          title={file.path} onClick={() => choose({area,path:file.path})}>
          <i data-status={code}>{code}</i><span>{file.path}</span></button>
        <button className={file.conflict ? 'resolve-conflict' : 'review-file-action'} disabled={busy}
          aria-label={(file.conflict ? '标记冲突已解决 ' : working ? '暂存 ' : '取消暂存 ') + file.path}
          title={file.conflict ? '保存当前文件作为冲突解决结果' : working ? '暂存文件' : '取消暂存文件'}
          onClick={() => write({kind:working ? 'stage' : 'unstage',path:file.path})}>{file.conflict ? '标为已解决' : working ? '+' : '−'}</button>
      </div>;
    })}
    {files.length > limit && <button className="review-more" onClick={() => setLimit(limit + 80)}>更多文件 · {files.length - limit}</button>}
  </section>;
}
