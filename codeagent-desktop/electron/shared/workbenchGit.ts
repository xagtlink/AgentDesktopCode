import type { LinkResult } from './link';

export interface GitTarget { agentKey: string; worktree?: string }
export interface GitFile { path: string; originalPath?: string; index: string; working: string; conflict: boolean }
export interface GitStatus {
  root: string; branch: string | null; head: string | null; upstream: string | null;
  ahead: number; behind: number; version: string; files: GitFile[]; operation: string | null; fetchedAt?:string;
}
export interface GitRefs {
  branches: string[]; remotes: string[]; worktrees: {path:string; branch:string | null}[];
  commits: {id:string; title:string; at:string}[]; prUrl: string | null;
}
export interface GitDiffRequest extends GitTarget { area:'working'|'staged'|'commit'; path?:string; commit?:string }
export interface GitPatch { patch:string; truncated:boolean; binary:boolean; hunkTokens:string[] }
export type GitWriteRequest = GitTarget & { version:string } & (
  {kind:'stage'; path:string} | {kind:'unstage'; path:string} |
  {kind:'stageHunk'; path:string; hunkToken:string} |
  {kind:'commit'; message:string} |
  {kind:'fetch'|'push'; remote?:string} |
  {kind:'pull'} | {kind:'switch'|'create'; branch:string}
);
export interface WorkbenchGitApi {
  gitStatus(target:GitTarget):Promise<LinkResult<GitStatus>>;
  gitRefs(target:GitTarget):Promise<LinkResult<GitRefs>>;
  gitDiff(request:GitDiffRequest):Promise<LinkResult<GitPatch>>;
  gitWrite(request:GitWriteRequest):Promise<LinkResult<GitStatus>>;
  gitOpenPr(target:GitTarget):Promise<LinkResult<boolean>>;
}
