import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';

export class GitError extends Error {}
let executable: Promise<string> | undefined;

async function findGit(): Promise<string> {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir,name);
    try { await access(file); return file; } catch { /* Try the next PATH entry. */ }
  }
  throw new GitError('找不到本机 Git，请安装 Git 后重试。');
}

interface Options {
  input?: string;
  network?: boolean;
  codes?: number[];
  preview?: boolean;
  indexFile?: string;
}

function gitFailure(stderr: string): GitError {
  if (/not a git repository|must be run in a work tree/i.test(stderr)) return new GitError('当前目录不属于 Git 工作树。');
  if (/dubious ownership/i.test(stderr)) return new GitError('Git 无法验证这个仓库的所有者。请在本机核对仓库权限。');
  if (/index\.lock|another git process|cannot lock ref/i.test(stderr)) return new GitError('其他 Git 操作正在修改仓库，请刷新后重试。');
  if (/non-fast-forward|fetch first|not possible to fast-forward/i.test(stderr)) return new GitError('分支已分叉或远端领先，请获取远端并核对提交记录。');
  if (/would be overwritten|local changes/i.test(stderr)) return new GitError('当前修改会被覆盖，请先处理工作区改动。');
  if (/authentication|permission denied|could not read username|terminal prompts disabled/i.test(stderr)) return new GitError('远端认证失败，请在本机确认 Git 凭据。');
  if (/author identity unknown|auto-detect email address/i.test(stderr)) return new GitError('请先为此仓库配置 Git 提交人姓名与邮箱。');
  if (/already (exists|checked out)|used by worktree/i.test(stderr)) return new GitError('分支已存在或已在另一个工作树打开。');
  if (/could not resolve host|unable to access|could not read from remote/i.test(stderr)) return new GitError('无法访问 Git 远端，请核对网络和访问权限。');
  if (/nothing to commit/i.test(stderr)) return new GitError('没有可提交的已暂存改动。');
  return new GitError('Git 操作失败，请刷新状态并在本地终端核对 Git 提示。');
}

export async function git(root:string,args:string[],opts:Options = {}):Promise<{out:string;code:number;truncated:boolean}> {
  executable ??= findGit().catch(error => { executable = undefined; throw error; });
  const command = await executable;
  const env = {...process.env, LC_ALL:'C', GIT_TERMINAL_PROMPT:'0', GCM_INTERACTIVE:'Never'} as NodeJS.ProcessEnv;
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|CEILING_DIRECTORIES)$/i.test(key)) delete env[key];
  }
  if (opts.indexFile) env.GIT_INDEX_FILE = opts.indexFile;
  return new Promise((resolve,reject) => {
    const child = spawn(command,['--no-pager','--literal-pathspecs','--no-optional-locks',...args],{cwd:root,env,windowsHide:true,stdio:'pipe'});
    const limit = opts.preview ? 384 * 1024 : 4 * 1024 * 1024;
    const output:Buffer[] = [];
    let size = 0, stderr = '', timedOut = false, truncated = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, opts.network ? 60000 : 20000);
    child.stdout.on('data',(chunk:Buffer) => {
      if (size < limit) output.push(chunk.subarray(0,limit-size));
      size += chunk.length;
      if (size > limit && !truncated) { truncated = true; child.kill(); }
    });
    child.stderr.on('data',(chunk:Buffer) => { if (stderr.length < 10000) stderr += chunk.toString('utf8').slice(0,10000-stderr.length); });
    child.stdin.on('error',() => { /* Git may reject input before it is consumed. */ });
    child.stdin.end(opts.input);
    child.once('error',() => { clearTimeout(timer); reject(new GitError('无法启动本机 Git，请核对程序与工作区路径。')); });
    child.once('close',code => {
      clearTimeout(timer);
      if (timedOut) return reject(new GitError('Git 操作超时，请刷新后核对结果。'));
      if (truncated && !opts.preview) return reject(new GitError('仓库输出过大，请在本机终端查看。'));
      if (!truncated && !(opts.codes ?? [0]).includes(code ?? -1)) return reject(gitFailure(stderr));
      resolve({out:Buffer.concat(output).toString('utf8'), code:code ?? -1, truncated});
    });
  });
}
