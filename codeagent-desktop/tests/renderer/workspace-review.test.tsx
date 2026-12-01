// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitStatus, GitWriteRequest } from '../../electron/shared/workbenchGit';
import { ReviewPanel } from '../../src/renderer/link/ReviewPanel';
import { AttentionQueue } from '../../src/renderer/link/AttentionQueue';

const agent = {key:'agent-a',engine:'codex',project:'D:/repo',enabled:true,running:true};
const patch = '@@ -6 +6 @@\n-before\n+after';
const good = <T,>(data:T) => Promise.resolve({ok:true as const,data});
let status:GitStatus;
let client:QueryClient;
const writes:GitWriteRequest[] = [];
const quote = vi.fn(() => true);

function open() {
  return render(<QueryClientProvider client={client}><ReviewPanel instance="local" agent={agent}
    sessionId="thread-a" canReviewTurn quote={quote} close={() => {}}/></QueryClientProvider>);
}
beforeEach(() => {
  localStorage.clear();
  writes.length = 0;
  quote.mockClear();
  status = {root:'D:/repo',head:'ab12',branch:'topic',upstream:null,ahead:0,behind:0,version:'v1',operation:null,files:[
    {path:'dual.ts',working:'M',index:'M',conflict:false},{path:'README.md',working:'M',index:' ',conflict:false}
  ]};
  client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  Object.defineProperty(window,'agentLink',{configurable:true,value:{
    gitStatus:vi.fn(() => good(status)),
    gitRefs:vi.fn(() => good({branches:['topic'],remotes:[],worktrees:[{path:'D:/repo',branch:'topic'}],commits:[],prUrl:null})),
    gitDiff:vi.fn(() => good({patch,truncated:false,binary:false,hunkTokens:[]})),
    gitWrite:vi.fn((req:GitWriteRequest) => { writes.push(req); return good(status); }),
    review:vi.fn(() => good({turns:[],turnId:'11',limitedHistory:false,partial:false,
      files:[{path:'old.ts',movedTo:'new.ts',patch,kind:'rename'}]}))
  }});
});
afterEach(() => {cleanup();client.clear();});

describe('workbench review scopes',() => {
  it('routes same-ID paused and waiting sessions to their own agents and hides a clear queue',() => {
    const select = vi.fn();
    const session = {id:'same',title:'等待评审',at:'',paused:false,live:true,runState:'WAITING_INPUT'};
    const second = {...agent,key:'agent-b',engine:'claude'};
    const entries = [{agent,session},{agent:second,session:{...session,runState:'PAUSED',paused:true}}];
    const view = render(<AttentionQueue entries={entries} select={select}/>);
    fireEvent.click(screen.getByRole('button',{name:/等待评审\s*已暂停/}));
    expect(select).toHaveBeenCalledWith({agentKey:'agent-b',sessionId:'same'});
    fireEvent.click(screen.getByRole('button',{name:/待处理会话/}));
    expect(screen.queryByRole('button',{name:/等待评审/})).toBeNull();
    view.rerender(<AttentionQueue entries={[{agent,session:{...session,runState:'RUNNING'}}]} select={select}/>);
    expect(screen.queryByRole('region',{name:'待处理会话'})).toBeNull();
  });
  it('keeps both sides of a partially staged file and quotes the proper side of a turn rename',async () => {
    open();
    expect(await screen.findAllByRole('button',{name:/Mdual\.ts|M dual\.ts/})).toHaveLength(2);
    fireEvent.click(screen.getByRole('button',{name:'本轮变更'}));
    const turn = await screen.findByRole('button',{name:'old.ts'});
    expect(turn).toBeTruthy();
    expect(screen.queryByRole('button',{name:/提交已暂存/})).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:/6\s*−?\s*-before/}));
    expect(quote).toHaveBeenLastCalledWith('old.ts:6（原文件）\n> -before');
    fireEvent.click(screen.getByRole('button',{name:/6\s*\+after/}));
    expect(quote).toHaveBeenLastCalledWith('new.ts:6（新文件）\n> +after');
    expect(writes).toHaveLength(0);
  });
  it('preserves a draft across a panel close and requires review when the snapshot changes',async () => {
    const panel = open();
    fireEvent.change(await screen.findByLabelText('提交说明'),{target:{value:'stage only the reviewed files'}});
    panel.unmount();
    status = {...status,version:'v2'};
    client.clear();
    open();
    const field = await screen.findByLabelText<HTMLTextAreaElement>('提交说明');
    expect(field.value).toBe('stage only the reviewed files');
    const commit = screen.getByRole<HTMLButtonElement>('button',{name:'提交已暂存的 1 个文件'});
    expect(commit.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button',{name:'已核对当前暂存区'}));
    fireEvent.click(commit);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({kind:'commit',agentKey:'agent-a',message:'stage only the reviewed files',version:'v2'});
  });
});
