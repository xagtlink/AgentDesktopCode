import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { GitStatus, GitTarget, GitWriteRequest } from '../../../electron/shared/workbenchGit';
import { gitResult } from './workspaceGit';
import { ReviewDiff } from './ReviewDiff';
import { projectKey } from './state';

type Payload<T> = T extends GitWriteRequest ? Omit<T,'agentKey'|'worktree'|'version'> : never;
export type GitAction = Payload<GitWriteRequest>;

interface Props {
  instance: string;
  status: GitStatus;
  target: GitTarget;
  agents: string[];
  busy: boolean;
  write(action:GitAction):void;
  selectWorktree(worktree?:string):void;
  report(text:string):void;
}

export function GitTools({instance,status,target,agents,busy,write,selectWorktree,report}:Props) {
  const refs = useQuery({
    queryKey:['git-refs',instance,status.root,status.head,status.branch],
    queryFn:() => gitResult(window.agentLink.gitRefs(target)), staleTime:15000,retry:false
  });
  const [requestedBranch,setRequestedBranch] = useState('');
  const [newBranch,setNewBranch] = useState('');
  const [chosenRemote,setChosenRemote] = useState('');
  const [commit,setCommit] = useState('');
  const data = refs.data;
  const commitDiff = useQuery({
    queryKey:['git-commit-diff',instance,status.root,commit],
    queryFn:() => gitResult(window.agentLink.gitDiff({...target,area:'commit',commit})),
    enabled:!!commit, staleTime:Infinity, retry:false
  });
  if (!data) return <p role={refs.error ? 'alert' : 'status'}>{refs.error?.message || '正在读取分支和提交…'}
    {refs.error && <button onClick={() => void refs.refetch()}>重试</button>}</p>;
  const remote = data.remotes.includes(chosenRemote) ? chosenRemote : data.remotes.includes('origin') ? 'origin' : data.remotes[0];
  const cannotSwitch = busy || !!status.operation || status.files.length > 0;
  const currentBranch = status.branch ?? '分离 HEAD';
  const branch = data.branches.includes(requestedBranch) ? requestedBranch : status.branch || '';
  const upstreamRemote = status.upstream && data.remotes.find(name => status.upstream!.startsWith(name + '/'));
  async function openPr() {
    try { await gitResult(window.agentLink.gitOpenPr(target)); }
    catch (error) { report(error instanceof Error ? error.message : '无法打开 PR 页面。'); }
  }
  return <div className="git-tools">
    <label>工作树<select aria-label="选择 Git 工作树" value={status.root} disabled={busy}
      onChange={e => selectWorktree(e.target.value)}>
      {(!data.worktrees.some(tree => projectKey(tree.path) === projectKey(status.root))) && <option value={status.root}>{status.root}</option>}
      {data.worktrees.map(tree => <option value={projectKey(tree.path) === projectKey(status.root) ? status.root : tree.path}
        key={tree.path}>{tree.branch || '分离 HEAD'} · {tree.path}</option>)}
    </select></label>
    <p className="git-path">{status.root}</p>
    <h3>同步远端</h3>
    {status.upstream ? <p>上游 {status.upstream} · 领先 {status.ahead} · 落后 {status.behind}</p> : <p>当前分支尚未设置上游。</p>}
    {status.fetchedAt && <p>最近获取 <time dateTime={status.fetchedAt}>{new Date(status.fetchedAt).toLocaleString()}</time></p>}
    {data.remotes.length ? <>
      {!status.upstream && <label>发布目标<select value={remote} onChange={e => setChosenRemote(e.target.value)}>
        {data.remotes.map(name => <option key={name}>{name}</option>)}</select></label>}
      <div className="git-actions">
        <button disabled={busy} onClick={() => write({kind:'fetch',remote:upstreamRemote || remote})}>获取远端</button>
        <button disabled={cannotSwitch || !status.upstream || !status.branch} onClick={() => write({kind:'pull'})}>快进拉取</button>
        <button disabled={busy || !!status.operation || !status.branch || !status.head || (!!status.upstream && status.behind > 0)}
          onClick={() => write({kind:'push',remote:status.upstream ? undefined : remote})}>
          {status.upstream ? '推送到 ' + status.upstream : '发布到 ' + remote + '/' + currentBranch}</button>
        {data.prUrl && <button onClick={() => void openPr()}>打开 PR 页面 ↗</button>}
      </div>
    </> : <p>当前仓库尚未配置远端。</p>}
    <h3>分支</h3>
    <p>{'切换影响当前工作树' + (agents.length ? ' · 已关联 ' + agents.join('、') : '内的所有会话')}</p>
    <div className="review-line"><select aria-label="目标分支" value={branch} onChange={e => setRequestedBranch(e.target.value)}>
      {!status.branch && <option value="">选择本地分支</option>}
      {data.branches.map(b => <option key={b}>{b}</option>)}
    </select><button disabled={cannotSwitch || !branch || branch === status.branch} onClick={() => write({kind:'switch',branch})}>切换</button></div>
    <form className="review-line" onSubmit={e => {e.preventDefault(); if (!cannotSwitch && newBranch.trim()) write({kind:'create',branch:newBranch.trim()});}}>
      <input aria-label="新分支名" value={newBranch} placeholder="新分支名" onChange={e => setNewBranch(e.target.value)}/>
      <button disabled={cannotSwitch || !newBranch.trim()}>创建并切换</button></form>
    {status.files.length > 0 && <small>工作树有改动，提交或处理后可切换分支和快进拉取。</small>}
    <h3>近期提交</h3>
    {data.commits.length > 0 ? <select aria-label="查看提交差异" value={commit} onChange={e => setCommit(e.target.value)}>
      <option value="">选择提交…</option>{data.commits.map(item =>
        <option key={item.id} value={item.id}>{item.id.slice(0,7)} · {item.title}</option>)}</select> : <p>还没有提交。</p>}
    {commit && (commitDiff.error ? <p role="alert">{commitDiff.error.message}</p> : commitDiff.data ?
      <article className="review-patch">
        {commitDiff.data.truncated && <p>提交差异较大，已截断。</p>}
        {commitDiff.data.binary && <p>提交包含二进制差异。</p>}
        <ReviewDiff key={commit} patch={commitDiff.data.patch}/>
      </article> : <p>正在读取差异…</p>)}
  </div>;
}
