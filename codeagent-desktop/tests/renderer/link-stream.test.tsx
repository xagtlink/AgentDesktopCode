// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {LinkWorkbench} from '../../src/renderer/link/LinkWorkbench';
import type {LinkApi, LinkMessage, LinkPage, LinkResult, PageRequest} from '../../electron/shared/link';
import {ThreadTools} from '../../src/renderer/link/ThreadTools';
import {Timeline} from '../../src/renderer/link/Timeline';
import {applyTranscriptPage,emptyTranscript} from '../../src/renderer/link/transcript';

const message = (id:string,text:string,more:Partial<LinkMessage> = {}): LinkMessage =>
  ({id,text,role:'assistant',kind:'',error:false,truncated:false,...more});
const page = (items:LinkMessage[],live=true): LinkPage => ({items,live});
const tail = (text:string,seq:number,done=false) => message('live',text,{seq,done,kind:'live'});

afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('workbench transcript snapshots',() => {
  it('keeps the cumulative tail and cursor through silent and overlapping reads',() => {
    const initial = applyTranscriptPage(emptyTranscript,page([message('4','好'),tail('好',10)]),'initial');
    expect(initial.rows.map(r => r.text)).toEqual(['好','好']);
    expect(applyTranscriptPage(initial,page([]),'forward')).toBe(initial);
    expect(applyTranscriptPage(initial,page([tail('旧',9)]),'forward')).toBe(initial);
    const older = applyTranscriptPage(initial,page([message('3','好'),message('4','好'),tail('滞后的历史快照',99)],false),'earlier');
    expect(older.rows.map(r => r.id)).toEqual(['3','4','live']);
    expect(older.liveSeq).toBe(10);
    expect(older.tail).toBe(initial.tail);
    const sealed = applyTranscriptPage(older,page([tail('最终文本',13,true)]),'forward');
    expect(sealed.tail?.done).toBe(true);
    expect(sealed.tail?.displayKey).toBe(initial.tail?.displayKey);
    const final = applyTranscriptPage(sealed,page([message('5','最终文本')],false),'forward');
    expect(final.rows.map(r => r.id)).toEqual(['3','4','5']);
    expect(final.rows.at(-1)?.displayKey).toBe(sealed.tail?.displayKey);
    expect(final.liveSeq).toBe(13);
    expect(applyTranscriptPage(final,page([message('5','最终文本')],false),'forward')).toBe(final);
  });

  it('accepts a fresh sequence after a worker reconnect and a revised durable answer',() => {
    const initial = applyTranscriptPage(emptyTranscript,page([tail('初稿',90)]),'initial');
    const next = applyTranscriptPage(initial,page([tail('新稿',2)]),'reconnect');
    expect(next.tail?.text).toBe('新稿');
    const final = applyTranscriptPage(next,page([message('1','最终版本')],false),'forward');
    expect(final.tail).toBeUndefined();
    expect(final.rows[0]?.displayKey).toBe(initial.tail?.displayKey);
  });

  it('keeps two distinct equal replies even when both arrive in one read',() => {
    const final = applyTranscriptPage(emptyTranscript,page([message('1','好'),message('2','好')],false),'initial');
    expect(final.rows.map(r => r.id)).toEqual(['1','2']);
  });
});

it('shares only the task selected on the pending Pi approval and reads back revocation',async()=>{
  const ref={taskId:'task',generation:'gen',commandId:'cmd',inputId:'q'};
  const target={agentKey:'native-pi.test',sessionId:'task'};
  let shared=false;
  const shareApproval=vi.fn(async (request:{enabled:boolean})=>{shared=request.enabled; return {ok:true,data:true};});
  const value={run:async()=>({ok:true,data:{...ref,requests:[{id:'q',method:'confirm',title:'问题',options:[]}],history:[]}}),
    approvalPhones:async()=>({ok:true,data:[{id:'phone',label:'我的手机',revision:shared?'2':'1',actions:['APPROVE','OBSERVE'],shared,capable:true}]}),
    shareApproval};
  Object.defineProperty(window,'agentLink',{configurable:true,value});
  render(<QueryClientProvider client={new QueryClient()}><ThreadTools instance="pc" target={target}
    caps={{sharedSessions:true,controls:true,review:false,models:[],taskSharing:true}} focusVersion={0}/></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button',{name:'交给手机处理'}));
  fireEvent.click(await screen.findByRole('button',{name:'授权此设备'}));
  expect(shareApproval).toHaveBeenCalledWith({...target,...ref,deviceId:'phone',revision:'1',enabled:true});
  fireEvent.click(await screen.findByRole('button',{name:'撤回任务授权'}));
  await screen.findByText('已撤回此任务的授权。');
  expect(shareApproval).toHaveBeenLastCalledWith({...target,...ref,deviceId:'phone',revision:'2',enabled:false});
});

const base = {agentKey:'agent',sessionId:'session',engine:'Codex',anchorKey:'sample',onModel:()=>{}};
function mockRead(fn:(request:PageRequest) => Promise<LinkResult<LinkPage>>) {
  const transcript = vi.fn(fn);
  Object.defineProperty(window,'agentLink',{configurable:true,value:{transcript} as Partial<LinkApi>});
  return transcript;
}
describe('workbench stream reader',() => {
  it('moves execution records alongside a session without refetching and keeps the same DOM row on handoff',async () => {
    const file = message('1','file contents',{kind:'tool_result',tool:'读取文件'});
    const replies = [page([file,tail('回复正文',7)]),page([message('2','最终正文')],false)];
    const read = mockRead(async () => ({ok:true,data:replies.shift()!}));
    const ui = render(<Timeline {...base}/>);
    const text = await screen.findByText('回复正文');
    const liveNode = text.closest('[data-vrow-id]');
    fireEvent.click(screen.getByText('读取文件'));
    ui.rerender(<Timeline {...base} activityView="side"/>);
    expect(screen.getByLabelText('执行记录').contains(screen.getByText('读取文件'))).toBe(true);
    expect(screen.getByText('读取文件').closest('details')?.open).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    ui.rerender(<Timeline {...base} activityView="side" refreshToken={1}/>);
    expect((await screen.findByText('最终正文')).closest('[data-vrow-id]')).toBe(liveNode);
    expect(read.mock.calls[1]?.[0]).toMatchObject({after:'1',liveSeq:7});
  });

  it('keeps a native selection in a live paragraph while its following text continues to grow',async () => {
    let revision = 0;
    mockRead(async () => ({ok:true,data:page([tail(++revision === 1 ? '请选中文字' : '请选中文字，正文继续增长',revision)])}));
    const ui = render(<Timeline {...base}/>);
    const message = await screen.findByText('请选中文字');
    const node = message.firstChild!;
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(node,1,node,5);
    fireEvent(document,new Event('selectionchange'));
    const originalText = selection.toString();
    ui.rerender(<Timeline {...base} refreshToken={1}/>);
    await screen.findByText('请选中文字，正文继续增长');
    expect(selection.toString()).toBe(originalText);
  });

  it('keeps the same reading surface and draft across Git review and a catalog outage',async () => {
    vi.stubGlobal('matchMedia', () => ({matches:false,addEventListener() {},removeEventListener() {}}));
    let offline = false;
    const agent = {key:'codex',engine:'codex',project:'C:/example',enabled:true,running:true};
    const ok = <T,>(data:T) => ({ok:true as const,data});
    const api = {
      catalog:async () => offline ? {ok:false as const,error:'LINK_UNAVAILABLE'} : ok({instance:'local',agents:[agent]}),
      capabilities:async () => ok({sharedSessions:true,review:false,controls:false,models:[]}),
      sessions:async () => ok([{id:'session',title:'测试会话',at:'2026',live:true,paused:false}]),
      tuiWindows:async () => ok([]),
      transcript:async () => ok(page([tail('会话回复',1)]))
    } satisfies Partial<LinkApi>;
    Object.defineProperty(window,'agentLink',{configurable:true,value:api});
    const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
    render(<QueryClientProvider client={client}><LinkWorkbench/></QueryClientProvider>);
    const response = await screen.findByText('会话回复');
    const draft = screen.getByRole('textbox',{name:'消息'}) as HTMLTextAreaElement;
    fireEvent.change(draft,{target:{value:'尚未发送'}});
    fireEvent.click(screen.getByRole('button',{name:'变更'}));
    await screen.findByRole('heading',{name:'审阅变更'});
    fireEvent.click(screen.getByRole('button',{name:'关闭变更'}));
    offline = true;
    await act(async () => {await client.refetchQueries({queryKey:['link-catalog']});});
    expect(screen.getByText('会话回复')).toBe(response);
    expect(draft.isConnected).toBe(true);
    offline = false;
    await act(async () => {await client.refetchQueries({queryKey:['link-catalog']});});
    expect(screen.getByRole('textbox',{name:'消息'})).toBe(draft);
    expect(draft.value).toBe('尚未发送');
    expect(screen.getByText('会话回复')).toBe(response);
  });

  it('ignores late results from a closed session and keeps content through a retry',async () => {
    let resolve!: (value:LinkResult<LinkPage>) => void;
    let calls = 0;
    mockRead(request => {
      if (request.sessionId === 'session') return new Promise(done => {resolve = done;});
      calls++;
      if (calls === 2) return Promise.resolve({ok:false,error:'LINK_UNAVAILABLE'});
      return Promise.resolve({ok:true,data:page([tail(calls === 1 ? '第二条会话' : '第二条继续',calls)])});
    });
    const ui = render(<Timeline {...base}/>);
    ui.rerender(<Timeline {...base} anchorKey="next" sessionId="other"/>);
    await screen.findByText('第二条会话');
    await act(async () => {resolve({ok:true,data:page([message('1','迟到的回答')])});});
    expect(screen.queryByText('迟到的回答')).toBeNull();
    ui.rerender(<Timeline {...base} anchorKey="next" sessionId="other" refreshToken={1}/>);
    const retry = await screen.findByRole('button',{name:'重新读取'});
    expect(screen.getByText('第二条会话')).toBeTruthy();
    fireEvent.click(retry);
    await screen.findByText('第二条继续');
  });
});
