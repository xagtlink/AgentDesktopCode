import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkbenchGit } from '../../electron/main/link/workbenchGit';

const target = {agentKey:'local'};
let parent:string,root:string,api:WorkbenchGit;
function cli(cwd:string,...args:string[]) {
  return execFileSync('git',args,{cwd,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']}).trim();
}
beforeEach(async ()=>{
  parent = await mkdtemp(path.join(os.tmpdir(),'sage-workbench-git-'));
  root = path.join(parent,'repo');
  await mkdir(root);
  cli(root,'init','-b','main');
  cli(root,'config','user.name','wuzf');
  cli(root,'config','user.email','wuzhangf@gmail.com');
  cli(root,'config','core.autocrlf','false');
  cli(root,'config','commit.gpgSign','false');
  api = new WorkbenchGit(async ()=>({instance:'test',agents:[{key:target.agentKey,project:root,enabled:true,running:true,engine:'codex'}]}));
});
afterEach(async ()=>{
  if (path.dirname(parent) === os.tmpdir() && path.basename(parent).startsWith('sage-workbench-git-')) await rm(parent,{recursive:true,force:true});
});

describe('workbench Git on real repositories',()=>{
  it('reviews only staged content and rejects a stale second window, including in an unborn repository',async ()=>{
    const item = 'changes with spaces.txt';
    await writeFile(path.join(root,item),'first\n');
    let status = await api.status(target);
    expect(status).toMatchObject({head:null,branch:'main',files:[{path:item,index:' ',working:'?'}]});
    expect((await api.diff({...target,area:'working',path:item})).patch).toContain('+first');
    status = await api.write({...target,kind:'stage',path:item,version:status.version});
    expect(status.files[0]?.index).toBe('A');
    status = await api.write({...target,kind:'unstage',path:item,version:status.version});
    expect(status.files[0]?.working).toBe('?');
    status = await api.write({...target,kind:'stage',path:item,version:status.version});
    await writeFile(path.join(root,item),'second\n');
    await expect(api.write({...target,kind:'commit',version:status.version,message:'stale'})).rejects.toThrow('已变化');
    status = await api.status(target);
    expect(status.files).toMatchObject([{path:item,index:'A',working:'M'}]);
    expect((await api.diff({...target,area:'staged',path:item})).patch).toContain('+first');
    status = await api.write({...target,kind:'commit',version:status.version,message:'first version'});
    expect(cli(root,'show','HEAD:'+item)).toBe('first');
    expect(status.files).toMatchObject([{path:item,index:' ',working:'M'}]);
    expect((await api.refs(target)).commits).toMatchObject([{title:'first version'}]);
    expect((await api.diff({...target,area:'commit',commit:status.head!})).patch).toContain('+first');
    await expect(api.write({...target,kind:'stage',version:status.version,path:'../outside'})).rejects.toThrow('已变化');
  },40000);

  it('rebuilds a selected hunk from the current working change and serializes competing mutations',async ()=>{
    const name='test [literal].txt';
    const lines=Array.from({length:40},(_,n)=>'line '+n);
    await writeFile(path.join(root,name),lines.join('\n')+'\n');
    cli(root,'add','--',name);
    cli(root,'commit','-m','base');
    lines[1]='first replacement';
    lines[30]='second replacement';
    await writeFile(path.join(root,name),lines.join('\n')+'\n');
    const status=await api.status(target);
    const patch=await api.diff({...target,area:'working',path:name});
    expect(patch.hunkTokens).toHaveLength(2);
    const req={...target,kind:'stageHunk' as const,path:name,version:status.version,hunkToken:patch.hunkTokens[1]!};
    const results=await Promise.allSettled([api.write(req),api.write(req)]);
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    const staged=cli(root,'diff','--cached');
    expect(staged).toContain('second replacement');
    expect(staged).not.toContain('first replacement');
  },40000);

  it('supports branches, registered worktrees and fast-forward exchange with a local bare remote',async ()=>{
    const bare=path.join(parent,'remote.git'), other=path.join(parent,'extra-worktree');
    cli(parent,'init','--bare','-b','main',bare);
    cli(root,'commit','--allow-empty','-m','initial');
    cli(root,'remote','add','origin',bare);
    let status=await api.status(target);
    status=await api.write({...target,kind:'push',remote:'origin',version:status.version});
    expect(status.upstream).toBe('origin/main');
    status=await api.write({...target,kind:'fetch',version:status.version});
    status=await api.write({...target,kind:'create',branch:'topic',version:status.version});
    expect(status.branch).toBe('topic');
    status=await api.write({...target,kind:'switch',branch:'main',version:status.version});
    cli(root,'worktree','add',other,'topic');
    expect((await api.refs(target)).worktrees.map(w=>w.branch).sort()).toEqual(['main','topic']);
    expect((await api.status({...target,worktree:other})).branch).toBe('topic');
    await expect(api.status({...target,worktree:bare})).rejects.toThrow('无效');
    await expect(api.status({agentKey:'unknown'})).rejects.toThrow('本地目录');
    await writeFile(path.join(other,'remote.txt'),'published\n');
    cli(other,'add','remote.txt');
    cli(other,'commit','-m','update upstream');
    cli(other,'push','origin','topic:main');
    status=await api.status(target);
    status=await api.write({...target,kind:'pull',version:status.version});
    expect(await readFile(path.join(root,'remote.txt'),'utf8')).toBe('published\n');
    cli(root,'remote','set-url','--push','origin','git@github.com:example/sage.git');
    expect(await api.pr(target)).toBe('https://github.com/example/sage/compare/main?expand=1');
  },50000);
});
