import type { LocalTransportLike } from './local-tasks.js';
import type { ConnectionRowLite, ProjectTicket, RawResult } from './local-transport.js';
import { fail, isRecord } from './protocol.js';

export interface ProjectRead {
  binding: ConnectionRowLite;
  load(params:URLSearchParams, fallback:() => Promise<RawResult>): Promise<RawResult>;
}

type Entry = { grant:ProjectTicket; resolve:(result?:RawResult) => void };
const schemaVersion = 'worker-project-pages/1';

// One phone request only. Keep the identity probes separate from the
// candidate cache: a cached page consumes no ticket or native read.
export class ProjectPageBatch {
  private readonly probes = new Map<string,Promise<string>>();
  private readonly grants = new Map<string,ProjectTicket>();
  private readonly groups = new Map<string,Entry[]>();
  private readonly waiting: Array<() => void> = [];
  private active = 0;
  // A slow legacy connection must not use the regular 12s read timeout
  // during optional discovery. Individual reads retain their own budget.
  private readonly deadline = Date.now() + 350;
  constructor(private readonly transport: LocalTransportLike) {}

  readonly probe = (id:string) => {
    let pending = this.probes.get(id);
    if (!pending) {
      pending = this.transport.projectIdentity!(id,this.deadline).then(({storeId,grant}) => {
        if (grant) this.grants.set(id,grant);
        return storeId;
      });
      this.probes.set(id,pending);
    }
    return pending;
  };

  // A missing batch capability or a failed pool must not trigger an
  // unbounded burst of individual fallback reads.
  private async limited<T>(work:() => Promise<T>) {
    if (this.active >= 4) await new Promise<void>(resume => this.waiting.push(resume));
    else this.active++;
    try { return await work(); }
    finally {
      if (this.waiting.length) this.waiting.shift()!();
      else this.active--;
    }
  }

  project(binding:ConnectionRowLite, store:string, engine:string, project:string): ProjectRead | undefined {
    const grant = this.grants.get(binding.connectionId);
    if (!grant || grant.storeId !== store || grant.projectId !== project || grant.engine !== engine ||
        !grant.current()) return;
    return {binding,load:async (params,fallback) => {
      const q = params.get('q') ?? undefined;
      if (params.get('projectId') !== project || params.get('engine') !== engine ||
          params.get('limit') !== '20' || [...params.keys()].some(k => !['projectId','engine','limit','q'].includes(k)))
        return this.limited(fallback);
      const key = JSON.stringify([grant.origin,grant.pool,grant.nativeStore,engine,q]);
      const result = await new Promise<RawResult | undefined>(resolve => {
        const entry = {grant,resolve};
        const group = this.groups.get(key);
        if (group) return void group.push(entry);
        const queue = [entry];
        this.groups.set(key,queue);
        setImmediate(() => {
          this.groups.delete(key);
          void this.dispatch(queue,q);
        });
      });
      if (!result) return this.limited(fallback);
      const actual = await this.limited(() => this.transport.identity(grant.connectionId));
      if (actual !== store || !grant.current()) fail('LOCAL_SOURCE_IDENTITY_CHANGED',409);
      return result;
    }};
  }

  private async dispatch(group:Entry[], q?:string) {
    const first = group[0]!.grant;
    const results:RawResult[] = [];
    try {
      if (group.length < 2 || !group.every(row => row.grant.current())) return;
      const items = group.map(({grant:{storeId,projectId,ticket}}) => ({storeId,projectId,ticket}));
      const reply = await this.transport.raw(first.connectionId,'POST','/history-pages',
        {schemaVersion, pool:first.pool, nativeStore:first.nativeStore, items, q},undefined,first.storeId);
      const data = reply.data;
      if (reply.status !== 200 || !isRecord(data) || data.schemaVersion !== schemaVersion ||
          !Array.isArray(data.items) || data.items.length !== group.length) return;
      for (const [i,{grant}] of group.entries()) {
        const row = data.items[i];
        if (!isRecord(row) || row.storeId !== grant.storeId || row.projectId !== grant.projectId ||
            !isRecord(row.page) || !Array.isArray(row.page.items) || row.page.items.length > 20) continue;
        results[i] = {status:200,data:row.page};
      }
    } catch { /* A read can be retried through its own pinned connection. */ }
    finally {
      for (const [i,row] of group.entries()) row.resolve(results[i]);
    }
  }
}
