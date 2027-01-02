import { expect, it, vi } from 'vitest';
import { SessionQueryService, nativeReadStore, resolveSessionSource } from '../src/session-query.js';

type Request = Parameters<SessionQueryService['listSessions']>[0];
function request(load: Request['load']): Request {
  return {
    scope:{device:'device', revision:1, principal:'owner', backend:'reader', connection:'local', host:false, member:true},
    params:new URLSearchParams('engine=codex&projectId=default&limit=2'),
    visible:row=>row.hidden !== true,
    recheck:async ()=>{},
    load,
  };
}

it('stops after a bounded number of invisible pages and returns the unconsumed cursor', async () => {
  const service = new SessionQueryService();
  const load = vi.fn(async (q:URLSearchParams) => ({
    items:[{hidden:true}], pages:[{engine:'codex',cursor:String(Number(q.get('cursor'))+1)}],
  }));
  expect(await service.listSessions(request(load))).toMatchObject({items:[],pages:[{cursor:'6'}]});
  expect(load).toHaveBeenCalledTimes(6);
  const repeat = new SessionQueryService();
  const read = request(async ()=>({items:[],pages:[{engine:'codex',cursor:'loop'}]}));
  await expect(repeat.listSessions(read)).rejects.toMatchObject({code:'LOCAL_REPLY_INVALID'});
});

it('deduplicates only matching native stores and keeps a distinct query and grant boundary', async () => {
  const service = new SessionQueryService();
  const first = {engine:'codex',id:'s',nativeStore:'a'};
  const load = vi.fn(async (q:URLSearchParams) => q.has('cursor')
    ? {items:[{...first,nativeStore:'b'}]}
    : {items:[first,first],pages:[{engine:'codex',cursor:'next'}]});
  const read = request(load);
  const page = await service.listSessions(read);
  expect(page.items).toEqual([first,{...first,nativeStore:'b'}]);
  expect(load.mock.calls[1][0].get('limit')).toBe('1');
  read.params = new URLSearchParams('limit=2&projectId=default&engine=codex');
  await service.listSessions(read);
  expect(load).toHaveBeenCalledTimes(2);
  for (const patch of [{device:'other'},{principal:'other'},{revision:2},{connection:'other'}]) {
    await service.listSessions({...read,scope:{...read.scope,...patch}});
  }
  expect(load).toHaveBeenCalledTimes(10);
});

it('rechecks each observer, discards failed reads, and fences invalidated flights', async () => {
  const service = new SessionQueryService();
  let complete!: (value: {items:{id:string}[]}) => void;
  const pending = new Promise(resolve => { complete = resolve; });
  const load = vi.fn().mockReturnValueOnce(pending).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({items:[{id:'fresh'}]});
  const read = request(load);
  const first = service.listSessions(read);
  service.invalidate();
  await expect(service.listSessions(read)).rejects.toThrow('offline');
  await service.listSessions(read);
  complete({items:[{id:'stale'}]});
  await first;
  await expect(service.listSessions({...read,recheck:async()=>{throw new Error('revoked');}})).rejects.toThrow('revoked');
  expect(await service.listSessions(read)).toEqual({items:[{id:'fresh'}]});
  expect(load).toHaveBeenCalledTimes(3);
});

it.skipIf(process.platform !== 'darwin')('routes only verified archived text and its cursor through the native store', () => {
  const nativeStore='a'.repeat(64);
  const row={id:'s',source:'phone',engine:'claude',nativeStore,nativeReadable:false,nativeArchive:true,
    historyOrigin:{store:'prior',project:'favorite',task:'t'}};
  const source=resolveSessionSource(row,'reader','default','claude',()=>'owner');
  if (!source) throw new Error('missing archive');
  const read=(query:string)=>nativeReadStore(source.ref,new URLSearchParams(query));
  const digest='b'.repeat(64);
  expect(read('after=5&wait=2&liveSeq=10')).toBe(nativeStore);
  expect(read('textRef=2.'+digest+'&textIndex=0')).toBe(nativeStore);
  for (const query of ['textRef=live.'+digest+'&textIndex=0','after=1&extensionsOnly=1',
      'textRef=1.'+digest+'&textIndex=0&contextOnly=1','handoffFiles=1','handoffFiles=0&handoffOnline=1']) {
    expect(read(query)).toBeUndefined();
  }
});

it('does not use a native locator for private, online, material or live reads', () => {
  const origin = {store:'creator',project:'project',task:'task'};
  const nativeStore = 'c'.repeat(64);
  const row = {id:'s',engine:'codex',source:'phone',historyOrigin:origin,nativeStore,nativeReadable:true};
  expect(resolveSessionSource(row,'reader','default','codex',()=>undefined)).toBe(false);
  expect(resolveSessionSource(row,'reader','default','claude',()=>'owner')).toBe(false);
  const source = resolveSessionSource(row,'reader','default','codex',()=>'owner');
  if (!source) throw new Error('missing source');
  for (const q of ['after=1','wait=1','imageRef=x','handoffFiles=1','handoffFiles=0&handoffOnline=1']) {
    expect(nativeReadStore(source.ref,new URLSearchParams(q))).toBeUndefined();
  }
  const q = new URLSearchParams('engine=codex&projectId=default&before=20');
  expect(nativeReadStore(source.ref,q)).toBe(nativeStore);
  expect(nativeReadStore({...source.ref,nativeReadable:false},q)).toBeUndefined();
  expect(nativeReadStore(origin,q)).toBeUndefined();
});
