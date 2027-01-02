import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { LocalTransport } from '../src/local-transport.js';
import { ProjectPageBatch } from '../src/project-pages.js';

async function setup(options: {split?:boolean; legacy?:boolean; incomplete?:boolean; rotate?:boolean} = {}) {
  const pool = randomUUID(), nativeStore = '1'.repeat(64);
  const rows = ['one','two'].map((connectionId,i) => ({connectionId,kind:'worker-local',
    baseUrl:'http://127.0.0.1:'+(51001+(options.split ? i : 0)),tokenRef:randomUUID()}));
  const calls:string[] = [];
  const transport = new LocalTransport({getConnection:id=>rows.find(row=>row.connectionId===id)}, s=>s,
    async (url,init) => {
      const headers = new Headers(init?.headers);
      const backend = rows.find(row=>'Bearer '+row.tokenRef===headers.get('authorization'))!.connectionId;
      const {pathname} = new URL(String(url));
      calls.push(pathname);
      if (pathname.endsWith('/identity')) {
        const issue = !options.legacy && headers.get('x-worker-project-pages')==='1';
        return Response.json({storeId:backend, storeGuard:'HEADER_V1',engine:{id:'codex'},
          historyBatch:issue ? {ticket:randomUUID(),pool,nativeStore,projectId:backend} : undefined});
      }
      const {schemaVersion,items} = JSON.parse(String(init!.body));
      if (options.rotate) rows[1]!.tokenRef = randomUUID();
      return Response.json({schemaVersion,items:items.map((row:{storeId:string;projectId:string},i:number) => ({
        storeId:options.incomplete && i===0 ? 'wrong' : row.storeId,projectId:row.projectId,
        page:{items:[{id:row.projectId}]},
      }))});
    });
  const batch = new ProjectPageBatch(transport);
  const reads = await Promise.all(rows.map(async row => {
    const store = await batch.probe(row.connectionId);
    return batch.project(row,store,'codex',store);
  }));
  const fallback = vi.fn(async () => ({status:200,data:{fallback:true}}));
  return {calls,reads,fallback,load:(extra='') => Promise.all(reads.map((read,i) => read!.load(
    new URLSearchParams('engine=codex&limit=20&projectId='+rows[i]!.connectionId+extra),fallback)))};
}

it('ignores legacy identities and never presents tickets to a different origin', async () => {
  expect((await setup({legacy:true})).reads).toEqual([undefined,undefined]);
  const {calls,load,fallback} = await setup({split:true});
  await load();
  expect(fallback).toHaveBeenCalledTimes(2);
  expect(calls).not.toContain('/local/v1/history-pages');
});

it('only retries the mismatched source and discards its page', async () => {
  const {load,fallback} = await setup({incomplete:true});
  const results = await load();
  expect(fallback).toHaveBeenCalledOnce();
  expect(results.map(row=>row.data)).toEqual([{fallback:true},{items:[{id:'two'}]}]);
});

it('refuses a changed registration after a batch read', async () => {
  const {load} = await setup({rotate:true});
  await expect(load()).rejects.toMatchObject({code:'LOCAL_SOURCE_IDENTITY_CHANGED'});
});

it('leaves member pages and cursors on the original authorized path', async () => {
  const {calls,load,fallback} = await setup();
  await load('&memberHistory=1');
  await load('&cursor=next');
  expect(fallback).toHaveBeenCalledTimes(4);
  expect(calls).not.toContain('/local/v1/history-pages');
});

it('bounds optional discovery when a registered source stops responding', async () => {
  const transport = new LocalTransport({getConnection:id=>({connectionId:id,kind:'worker-local',
    baseUrl:'http://127.0.0.1:51001',tokenRef:id})},s=>s,async (_url,init) => {
    return await new Promise<Response>((_resolve,reject) => {
      init!.signal!.addEventListener('abort',()=>reject(Error('interrupted')),{once:true});
    });
  });
  const batch = new ProjectPageBatch(transport);
  const probe = vi.spyOn(transport,'projectIdentity');
  await expect(Promise.all([batch.probe('slow'),batch.probe('slow')])).rejects.toMatchObject({code:'LOCAL_SOURCE_UNAVAILABLE'});
  expect(probe).toHaveBeenCalledOnce();
},3000);
