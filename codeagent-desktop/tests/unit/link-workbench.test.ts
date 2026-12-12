import { describe, expect, it, vi } from 'vitest';
import { LinkOperations, linkResult } from '../../electron/main/link/operations';
import { linkInstance, type HostRequest } from '../../electron/main/link/pipe';
import { applyTranscriptPage, emptyTranscript } from '../../src/renderer/link/transcript';
import { accountQuotas } from '../../electron/main/link/usage';

function fixture(reply: unknown) {
  const call = vi.fn(async (_request: HostRequest) => reply);
  return {api:new LinkOperations({identity:async () => 'instance',call}),call};
}
describe('Agent Link desktop contract', () => {
  it('keeps unavailable usage distinct from zero requests and validates the rolling window', async () => {
    const {api,call} = fixture({ok:true,data:{state:'missing',engines:[]}});
    expect(await api.usage(7)).toEqual({state:'missing',engines:[]});
    expect(call).toHaveBeenCalledWith({operation:'localUsage',id:'7'});
    expect(await linkResult(() => api.usage(2))).toEqual({ok:false,error:'INVALID_REQUEST'});
    expect(call).toHaveBeenCalledTimes(1);
    const malformed = fixture({ok:true,data:{state:'ready',engines:[{engine:'codex',requests:-1,inputTokens:0,outputTokens:0}]}});
    expect(await linkResult(() => malformed.api.usage(1))).toEqual({ok:false,error:'LINK_PROTOCOL'});
  });
  it('projects only display fields, preserves a depleted account, and distinguishes unknown capacity', () => {
    const windows = [{label:'weekly',remainingPct:0,resetsAt:'2026-12-04T00:00:00Z'},{label:'primary'}];
    expect(accountQuotas({reports:[{sourceLabel:'Codex',account:{label:'private'},report:{status:'available',windows}}]})).toEqual([
      {provider:'Codex',status:'available',windows:[{label:'weekly',remaining:0,resetsAt:'2026-12-04T00:00:00Z'},
        {label:'primary',remaining:null,resetsAt:null}]}]);
    expect(() => accountQuotas({reports:[{sourceLabel:'Codex',report:{status:'available'}}]})).toThrow('LINK_PROTOCOL');
  });
  it('uses the same instance for equivalent Windows state roots', () => {
    expect(linkInstance('S-1-5-21-999','D:\\Data\\link\\')).toBe(linkInstance('S-1-5-21-999','d:\\DATA\\LINK'));
    expect(linkInstance('S-1-5-21-998','d:\\DATA\\LINK')).not.toBe(linkInstance('S-1-5-21-999','d:\\DATA\\LINK'));
  });
  it('projects only UI metadata from managed registrations', async () => {
    const a = {key:'codex-one',engine:'codex',project:'C:\\project',enabled:true,running:true};
    const {api} = fixture({ok:true,data:[{...a, executable:'private path', extra:'unrelated'}]});
    expect(await api.catalog()).toEqual({instance:'instance',agents:[a]});
  });
  it('rejects unbounded calls, incompatible cursors and oversize UTF-8 before reaching Host', async () => {
    const {api,call} = fixture({});
    const target = {agentKey:'codex-one',sessionId:'sample-session'};
    for (const p of [{...target,before:'1',after:'2'},{...target,operation:'worker'},{...target,after:'oops'}])
      expect(await linkResult(() => api.transcript(p))).toEqual({ok:false,error:'INVALID_REQUEST'});
    expect(await linkResult(() => api.send({...target,text:'中'.repeat(5462),requestKey:'k'}))).toEqual({ok:false,error:'INVALID_REQUEST'});
    expect(call).not.toHaveBeenCalled();
  });
  it('checks source session binding and rejects malformed receipts', async () => {
    const {api} = fixture({ok:true,data:{items:[],sessionId:'other-id',schemaVersion:'worker-vendor-transcript/1'}});
    await expect(api.transcript({agentKey:'a',sessionId:'wanted-id'})).rejects.toThrow('LINK_PROTOCOL');
    await expect(api.send({agentKey:'a',text:'ok',requestKey:'k'})).rejects.toThrow('LINK_PROTOCOL');
  });
  it('keeps recorded model facts distinct from launch preferences', async () => {
    const s = fixture({ok:true,data:{items:[{id:'s',actualModel:'m:1',actualEffort:'medium',runState:'RUNNING'}]}});
    expect((await s.api.sessions('a'))[0]).toMatchObject({actualModel:'m:1',actualEffort:'medium',runState:'RUNNING'});
    const send = fixture({ok:true,data:{taskId:'task-1'}});
    await send.api.send({agentKey:'a',text:'hello',model:'m:1',effort:'medium',requestKey:'k'});
    expect(send.call.mock.calls[0]?.[0]).toMatchObject({operation:'agentWorkbenchSend',args:{model:'m:1',effort:'medium'}});
    await send.api.send({agentKey:'a',sessionId:'old',text:'hello',model:'m:1',accessMode:'phone',requestKey:'k'});
    expect(send.call.mock.calls.at(-1)?.[0]).toMatchObject({operation:'agentWorkbenchCompose',args:{sessionId:'old',model:'m:1',accessMode:'phone'}});
    await expect(send.api.send({agentKey:'a',text:'hello',accessMode:'unknown',requestKey:'k'})).rejects.toThrow('INVALID_REQUEST');
  });
  it('rejects a receipt from a different input request and a review from a different turn', async () => {
    const action = fixture({ok:true,data:{taskId:'t',requestKey:'k',state:'ACKNOWLEDGED',inputRequestId:'other'}});
    await expect(action.api.action({agentKey:'a',sessionId:'s',taskId:'t',generation:'g',commandId:'c',
      requestKey:'k',kind:'respond',inputId:'mine',answer:'yes'})).rejects.toThrow('LINK_PROTOCOL');
    const review = fixture({ok:true,data:{sessionId:'s',turnId:'wrong',files:[],turns:[]}});
    await expect(review.api.review({agentKey:'a',sessionId:'s',turnId:'selected'})).rejects.toThrow('LINK_PROTOCOL');
  });

  it('deduplicates pages and replaces the transient tail when its message lands', () => {
    const row = (id:string,text:string) => ({id,text,role:'assistant',kind:'',error:false,truncated:false});
    const first = applyTranscriptPage(emptyTranscript,{items:[row('2','two'),row('live','partial')],live:true},'initial');
    const older = applyTranscriptPage(first,{items:[row('1','one'),row('2','two')],live:false},'earlier');
    expect(older.rows.map(r => r.id)).toEqual(['1','2','live']);
    const next = applyTranscriptPage(older,{items:[row('3','done'),row('live','done')],live:true},'forward');
    expect(next.rows.map(r => r.id)).toEqual(['1','2','3']);
  });
});

describe('CC Switch desktop boundary',()=>{
  const ref='a'.repeat(64), revision='b'.repeat(64), hostRouteRevision='c'.repeat(64);
  const request={agentKey:'test',backendStoreId:'store',workbenchProvider:{ref,revision},hostRouteRevision,
    requestKey:'unique',text:'message',model:'sonnet',accessMode:'workspace'};
  const catalog={sharedSessions:true,models:[],ccSwitch:{revision,current:'B',secret:'sentinel',
    providers:[{ref,revision,name:'A',settings_config:'sentinel',models:[{modelRef:'sonnet',displayName:'Sonnet → shared-model',key:'sentinel'}]}]}};
  it('requires the Windows capability and only returns public fields',async()=>{
    const old=fixture({ok:true,data:catalog});
    expect((await old.api.capabilities('test')).ccSwitch).toBeUndefined();
    const next=fixture({ok:true,data:{...catalog,providerComposeVersion:1,backendStoreId:'store',hostRouteRevision,routeMode:'direct'}});
    const cap=await next.api.capabilities('test');
    expect(cap.ccSwitch?.providers[0]?.models[0]?.displayName).toBe('Sonnet → shared-model');
    expect(JSON.stringify(cap)).not.toContain('sentinel');
  });
  it('uses a separate operation and never retries on the old path',async()=>{
    const {api,call}=fixture({ok:false,error:'CC_PROVIDER_CHANGED'});
    await expect(api.send(request)).rejects.toThrow('CC_PROVIDER_CHANGED');
    expect(call).toHaveBeenCalledOnce();
    expect(call.mock.calls[0]?.[0].operation).toBe('agentWorkbenchProviderCompose');
    for(const bad of [{...request,workbenchProvider:{ref,revision,key:'secret'}},{...request,backendStoreId:''},
      {...request,model:undefined},{...request,workbenchProvider:undefined}]){
      await expect(api.send(bad)).rejects.toThrow('INVALID_REQUEST');
    }
    expect(call).toHaveBeenCalledOnce();
  });
  it('checks the original request key and projects only the task id',async()=>{
    const {api,call}=fixture({ok:true,data:{taskId:'t',requestKey:'unique',raw:'sentinel'}});
    const q={agentKey:'test',requestKey:'unique',backendStoreId:'store'};
    expect(await api.providerReceipt(q)).toEqual({taskId:'t'});
    expect(call.mock.calls[0]?.[0].operation).toBe('agentWorkbenchProviderReceipt');
    await expect(api.providerReceipt({...q,requestKey:'different'})).rejects.toThrow('LINK_PROTOCOL');
  });
});
