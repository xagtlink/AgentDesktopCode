import { useQuery } from '@tanstack/react-query';
import type { LinkAgent, LinkResult } from '../../../electron/shared/link';
import { projectKey } from './state';

export async function gitResult<T>(request: Promise<LinkResult<T>>): Promise<T> {
  const result = await request;
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

export function workspaceGitKey(instance:string, agent?:LinkAgent, worktree?:string) {
  return ['workspace-git',instance,projectKey(worktree || agent?.project || '')] as const;
}

export function useWorkspaceGit(instance:string,agent?:LinkAgent,worktree?:string) {
  return useQuery({
    queryKey:workspaceGitKey(instance,agent,worktree),
    queryFn:() => gitResult(window.agentLink.gitStatus({agentKey:agent!.key,worktree})),
    enabled:!!agent && typeof window.agentLink.gitStatus === 'function',
    staleTime:4000,refetchInterval:12000,refetchOnWindowFocus:true,retry:false
  });
}
