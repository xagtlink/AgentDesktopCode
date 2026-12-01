import { createHash, randomUUID } from 'node:crypto';
import { access, copyFile, lstat, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { GitDiffRequest, GitFile, GitPatch, GitRefs, GitStatus, GitTarget, GitWriteRequest } from '../../shared/workbenchGit';
import type { LinkCatalog } from '../../shared/link';
import { git, GitError } from './gitProcess';

const invalid = () => new GitError('该 Git 操作参数无效。');
const stale = () => new GitError('工作区或暂存区已变化，请刷新并核对后重试。');
const samePath = (a:string,b:string) => path.relative(a,b) === '';
const digest = (text:string) => createHash('sha256').update(text).digest('hex');
const cleanEnd = (text:string) => text.replace(/\r?\n$/,'');
const objectId = (value:unknown):value is string => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const branchName = (value:unknown):value is string => typeof value === 'string' && value.length > 0 && value.length <= 255 && !/^[-@]/.test(value) && !/[\x00-\x1f\x7f]/.test(value);
const localPath = (value:unknown):value is string => typeof value === 'string' && path.isAbsolute(value) && !/^[/\\]{2}/.test(value) && !value.includes('\0');

function parseFiles(raw:string):{files:GitFile[]; headers:Map<string,string>} {
  const records = raw.split('\0');
  const files:GitFile[] = [], headers = new Map<string,string>();
  for (let i=0; i<records.length; i++) {
    const line = records[i]!;
    if (!line) continue;
    if (line.startsWith('# ')) {
      const split = line.indexOf(' ',2);
      headers.set(line.slice(2,split),line.slice(split+1));
      continue;
    }
    if (line.startsWith('? ')) {
      files.push({path:line.slice(2),index:' ',working:'?',conflict:false});
      continue;
    }
    const count = ({'1':8,'2':9,'u':10} as Record<string,number>)[line[0]!];
    if (!count) throw invalid();
    let offset = -1;
    for (let k=0;k<count;k++) offset = line.indexOf(' ',offset+1);
    if (offset < 0) throw invalid();
    files.push({path:line.slice(offset+1),index:line[2] === '.' ? ' ' : line[2]!,working:line[3] === '.' ? ' ' : line[3]!,
      originalPath:line[0] === '2' ? records[++i] : undefined, conflict:line[0] === 'u'});
  }
  return {files,headers};
}

async function listWorktrees(root:string):Promise<GitRefs['worktrees']> {
  const {out} = await git(root,['worktree','list','--porcelain','-z']);
  return out.split('\0\0').flatMap(block => {
    const fields = block.split('\0');
    const location = fields.find(s=>s.startsWith('worktree '))?.slice(9);
    if (!location || fields.includes('bare') || fields.some(s=>s.startsWith('prunable'))) return [];
    const branch = fields.find(s=>s.startsWith('branch refs/heads/'))?.slice(18) ?? null;
    return [{path:path.normalize(location),branch}];
  });
}

async function repositoryStatus(root:string):Promise<GitStatus> {
  const [report, dir] = await Promise.all([git(root,['status','--porcelain=v2','-z','--branch','--untracked-files=all']),
    git(root,['rev-parse','--absolute-git-dir'])]);
  const {files,headers} = parseFiles(report.out);
  const gitDir = cleanEnd(dir.out);
  const fetchedAt = await lstat(path.join(gitDir,'FETCH_HEAD')).then(stat=>stat.mtime.toISOString(),()=>undefined);
  const markers = ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','sequencer','BISECT_START'];
  const active = await Promise.all(markers.map(async name => { try { await access(path.join(gitDir,name)); return name; } catch { return null; } }));
  const operation = active.find(Boolean) ?? null;
  const hash = createHash('sha256').update(root).update('\0').update(report.out).update(operation ?? '');
  // Porcelain encodes the index object IDs. Also distinguish repeated edits of an
  // already-dirty file, which otherwise keep the same porcelain status.
  const dirty = files.filter(file=>file.working !== ' ');
  for (let start=0;start<dirty.length;start+=48) {
    const stats = await Promise.all(dirty.slice(start,start+48).map(async file => {
      try {
        const s = await lstat(path.join(root,file.path),{bigint:true});
        return [s.size,s.mtimeNs,s.ctimeNs].join('/');
      } catch { return '-'; }
    }));
    hash.update(stats.join('\0'));
  }
  const branch = headers.get('branch.head') ?? null;
  const head = headers.get('branch.oid');
  const counts = /^\+(\d+) -(\d+)$/.exec(headers.get('branch.ab') ?? '');
  return {root, branch:branch === '(detached)' ? null : branch, head:objectId(head) ? head : null,
    upstream:headers.get('branch.upstream') ?? null,ahead:Number(counts?.[1] ?? 0),behind:Number(counts?.[2] ?? 0),
    version:hash.digest('hex'),files,operation,fetchedAt};
}

async function remoteInfo(root:string,branch:string|null) {
  const remotes = (await git(root,['remote'])).out.split(/\r?\n/).filter(name => branchName(name));
  if (!branch) return {remotes,name:null,merge:null,prUrl:null};
  const config = async (key:string) => cleanEnd((await git(root,['config','--get',key],{codes:[0,1]})).out) || null;
  const [configured,merge] = await Promise.all([config('branch.'+branch+'.remote'),config('branch.'+branch+'.merge')]);
  const name = configured && remotes.includes(configured) ? configured : null;
  const target = name ?? (remotes.includes('origin') ? 'origin' : remotes[0]);
  let prUrl:string|null = null;
  if (target) {
    const url = cleanEnd((await git(root,['remote','get-url','--push',target])).out);
    const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url);
    if (match && !['.','..'].includes(match[1]!) && !['.','..'].includes(match[2]!))
      prUrl = 'https://github.com/'+match[1]+'/'+match[2]+'/compare/'+encodeURIComponent(branch)+'?expand=1';
  }
  return {remotes,name,merge,prUrl};
}

function selectFile(status:GitStatus,requested:unknown):GitFile {
  const file = status.files.find(item=>item.path === requested);
  if (!file) throw stale();
  return file;
}
function pathsOf(file:GitFile):string[] {
  return file.originalPath ? [file.originalPath,file.path] : [file.path];
}

function hunks(patch:string):string[] {
  const sections = patch.split(/^(?=@@ -\d)/m);
  if (sections.length < 2) return [];
  const header = sections.shift()!;
  return sections.map(section=>header+section);
}

async function diff(root:string,request:GitDiffRequest,status:GitStatus):Promise<GitPatch> {
  const flags = ['--no-color','--no-ext-diff','--no-textconv','--src-prefix=a/','--dst-prefix=b/'];
  let args:string[], allowHunks = false, codes = [0];
  if (request.area === 'commit') {
    if (!objectId(request.commit)) throw invalid();
    args = ['show','--format=','--first-parent',...flags,request.commit,'--'];
    if (request.path !== undefined) {
      if (typeof request.path !== 'string' || !request.path || request.path.includes('\0')) throw invalid();
      args.push(request.path);
    }
  } else {
    const file = selectFile(status,request.path);
    if (request.area !== 'working' && request.area !== 'staged') throw invalid();
    if (request.area === 'working' && file.working === '?') {
      args = ['diff','--no-index',...flags,'--','/dev/null',file.path];
      codes = [0,1];
    } else {
      args = ['diff',...flags,...(request.area === 'staged' ? ['--cached'] : []),'--',...pathsOf(file)];
      allowHunks = request.area === 'working' && file.working === 'M' && !file.conflict;
    }
  }
  const result = await git(root,args,{preview:true,codes});
  const binary = /^Binary files .* differ$|^GIT binary patch$/m.test(result.out);
  const canStage = allowHunks && !result.truncated && !binary && !/^(?:old mode|new mode|rename from|rename to) /m.test(result.out);
  return {patch:result.out,truncated:result.truncated,binary,hunkTokens:canStage ? hunks(result.out).map(digest) : []};
}

export class WorkbenchGit {
  private readonly writes = new Map<string,Promise<unknown>>();
  private registrations?: {expires:number; value:Promise<LinkCatalog>};
  constructor(private readonly catalog:()=>Promise<LinkCatalog>) {}

  private async root(value:GitTarget,fresh=false):Promise<string> {
    if (!value || !/^[\w.-]{1,128}$/.test(typeof value.agentKey === 'string' ? value.agentKey : '')) throw invalid();
    if (fresh || !this.registrations || Date.now() >= this.registrations.expires) {
      const value = this.catalog();
      this.registrations = {expires:Date.now()+10000,value};
      void value.catch(() => { if (this.registrations?.value === value) this.registrations = undefined; });
    }
    const project = (await this.registrations.value).agents.find(agent => agent.key === value.agentKey)?.project;
    if (!localPath(project)) throw new GitError('此工作区没有可访问的本地目录。');
    const entry = await realpath(project).catch(()=>{throw new GitError('此工作区没有可访问的本地目录。');});
    const registered = await realpath(cleanEnd((await git(entry,['rev-parse','--show-toplevel'])).out));
    if (!value.worktree || samePath(registered,value.worktree)) return registered;
    if (!localPath(value.worktree)) throw invalid();
    const candidate = await realpath(value.worktree).catch(() => { throw invalid(); });
    const listed = (await listWorktrees(registered)).find(item=>samePath(item.path,candidate));
    if (!listed) throw invalid();
    const selected = await realpath(listed.path);
    const commonDir = async (dir:string) => realpath(cleanEnd((await git(dir,['rev-parse','--path-format=absolute','--git-common-dir'])).out));
    const [common,other] = await Promise.all([commonDir(registered),commonDir(selected)]);
    if (!samePath(common,other)) throw stale();
    return selected;
  }

  async status(target:GitTarget) { return repositoryStatus(await this.root(target)); }

  async refs(target:GitTarget):Promise<GitRefs> {
    const root = await this.root(target);
    const current = await repositoryStatus(root);
    const [branches,worktrees,info,history] = await Promise.all([
      git(root,['for-each-ref','--format=%(refname:strip=2)','refs/heads']),
      listWorktrees(root), remoteInfo(root,current.branch),
      current.head ? git(root,['log','-50','--format=%H%x00%aI%x00%s',current.head,'--']) : Promise.resolve({out:''})
    ]);
    const commits = history.out.trimEnd().split('\n').filter(Boolean).map(line => {
      const [id,at,title] = line.split('\0');
      return {id:id!,at:at!,title:title ?? ''};
    });
    return {branches:branches.out.split(/\r?\n/).filter(Boolean),worktrees,remotes:info.remotes,commits,prUrl:info.prUrl};
  }

  async diff(request:GitDiffRequest) {
    const root = await this.root(request);
    return diff(root,request,await repositoryStatus(root));
  }

  async pr(target:GitTarget):Promise<string> {
    const root = await this.root(target);
    const {branch} = await repositoryStatus(root);
    const {prUrl} = await remoteInfo(root,branch);
    if (!prUrl) throw new GitError('当前分支没有可打开的 GitHub PR 地址。');
    return prUrl;
  }

  async write(request:GitWriteRequest):Promise<GitStatus> {
    if (!request || !/^[a-f0-9]{64}$/.test(request.version)) throw invalid();
    const root = await this.root(request,true);
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    const prior = this.writes.get(key) ?? Promise.resolve();
    const task = prior.catch(()=>undefined).then(async () => {
      const before = await repositoryStatus(root);
      if (before.version !== request.version) throw stale();
      await this.mutate(root,request,before);
      return repositoryStatus(root);
    });
    this.writes.set(key,task);
    try { return await task; } finally { if (this.writes.get(key) === task) this.writes.delete(key); }
  }

  private async mutate(root:string,request:GitWriteRequest,status:GitStatus) {
    if (request.kind === 'stage' || request.kind === 'unstage' || request.kind === 'stageHunk') {
      const file = selectFile(status,request.path);
      const paths = pathsOf(file);
      if (request.kind === 'stage') await git(root,['add','--',...paths.filter(p=>!(p===file.originalPath && file.index==='R'))]);
      else if (request.kind === 'unstage') {
        if (file.index === ' ') throw stale();
        await git(root,status.head ? ['restore','--staged','--',...paths] : ['rm','--cached','-f','--',...paths]);
      } else {
        const patch = await diff(root,{...request,area:'working'},status);
        const index = patch.hunkTokens.indexOf(request.hunkToken);
        if (index < 0) throw stale();
        await git(root,['apply','--cached','--whitespace=nowarn','-'],{input:hunks(patch.patch)[index]});
      }
      return;
    }
    if (request.kind === 'commit') {
      if (typeof request.message !== 'string' || !request.message.trim() || request.message.length>16000 || request.message.includes('\0')) throw invalid();
      if (status.operation || status.files.some(file=>file.conflict)) throw new GitError('仓库正在处理合并、变基或冲突，请先完成当前操作。');
      if (!status.files.some(file=>file.index !== ' ')) throw new GitError('没有可提交的已暂存改动。');
      const index = cleanEnd((await git(root,['rev-parse','--path-format=absolute','--git-path','index'])).out);
      const snapshot = path.join(path.dirname(index),'sage-index-'+randomUUID());
      // Commit the reviewed index snapshot. Another client's later stage stays
      // in the real index for its next commit.
      try {
        await copyFile(index,snapshot);
        const snapshotTree = (await git(root,['write-tree'],{indexFile:snapshot})).out;
        if ((await repositoryStatus(root)).version !== status.version || (await git(root,['write-tree'])).out !== snapshotTree) throw stale();
        await git(root,['commit','--file=-'],{input:request.message,indexFile:snapshot});
      } finally { await unlink(snapshot).catch(()=>undefined); }
      return;
    }
    if (request.kind === 'switch' || request.kind === 'create') {
      if (!branchName(request.branch) || (await git(root,['check-ref-format','refs/heads/'+request.branch],{codes:[0,1]})).code) throw invalid();
      if (status.operation || status.files.length) throw new GitError('切换或创建分支前，请先处理当前工作区改动。');
      if (request.kind === 'switch') await git(root,['switch','--no-guess','--',request.branch]);
      else await git(root,['switch','-c',request.branch]);
      return;
    }
    const info = await remoteInfo(root,status.branch);
    if (request.kind === 'pull') {
      if (status.operation || status.files.length) throw new GitError('快进拉取需要干净的工作树。');
      if (!info.name || !info.merge?.startsWith('refs/heads/')) throw new GitError('当前分支没有配置上游。');
      await git(root,['pull','--ff-only','--no-rebase','--no-autostash','--no-recurse-submodules',info.name,info.merge],{network:true});
      return;
    }
    if (request.kind !== 'push' && request.kind !== 'fetch') throw invalid();
    const remote = request.remote ?? info.name ?? (info.remotes.length === 1 ? info.remotes[0] : undefined);
    if (!remote || !info.remotes.includes(remote)) throw new GitError('请选择已配置的 Git 远端。');
    if (request.kind === 'fetch') await git(root,['fetch','--no-recurse-submodules',remote],{network:true});
    else {
      if (!status.head || !status.branch) throw new GitError('请先在本地分支上创建提交。');
      if ((!info.name || remote !== info.name) && !request.remote) throw new GitError('请先选择发布分支的远端。');
      const source = 'refs/heads/'+status.branch;
      const dest = remote === info.name && info.merge?.startsWith('refs/heads/') ? info.merge : source;
      if ((await git(root,['config','--bool','--get','remote.'+remote+'.mirror'],{codes:[0,1]})).out.trim()==='true')
        throw new GitError('此远端配置为镜像，无法执行普通推送。');
      await git(root,['-c','push.followTags=false','push','--no-force',...(!info.name ? ['--set-upstream'] : []),remote,source+':'+dest],{network:true});
    }
  }
}
