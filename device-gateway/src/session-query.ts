import { fail, isRecord } from './protocol.js';
import type { JsonObject as Json } from './context.js';

// Local to one Link. A native store is independent of any worker ledger,
// connection, originating phone, workspace shortcut or current turn.
export interface SessionSource {
  store: string;
  project: string;
  task: string;
  nativeStore?: string;
  nativeReadable?: boolean;
  nativeArchive?: boolean;
}

// A bad provenance claim never falls back to a local row. Legacy rows
// without cross-project provenance still use the worker's own project gate.
export function resolveSessionSource(row: Json, backend: string, project: string, engine: string,
    verify: (ref: SessionSource) => string | undefined) {
  if (row.source !== 'phone' || row.historyOrigin === undefined) return;
  const origin = row.historyOrigin;
  if (!isRecord(origin) || row.engine !== engine || typeof row.id !== 'string' ||
      typeof origin.store !== 'string' || typeof origin.project !== 'string' || typeof origin.task !== 'string') return false;
  if (origin.store === backend && origin.project === project) return;
  const ref: SessionSource = {store:origin.store,project:origin.project,task:origin.task};
  const owner = verify(ref);
  if (!owner) return false;
  if ((engine === 'claude' || engine === 'codex') && typeof row.nativeStore === 'string' &&
      /^[a-f0-9]{64}$/.test(row.nativeStore)) {
    ref.nativeStore = row.nativeStore;
    ref.nativeReadable = row.nativeReadable === true;
    if (process.platform === 'darwin' && row.nativeArchive === true && !ref.nativeReadable) ref.nativeArchive = true;
  }
  return {owner,ref};
}

export function nativeReadStore(source: SessionSource, params: URLSearchParams) {
  if ((!source.nativeReadable && !source.nativeArchive) || !source.nativeStore) return;
  // A sealed text chunk is bound to a transcript row and its digest. Live
  // tails still require the executing worker. An archive has no live tail.
  const keys = [...params.keys()];
  if (process.platform === 'darwin' && params.has('textIndex') && /^[1-9]\d{0,14}\.[a-f0-9]{64}$/.test(params.get('textRef') ?? '') &&
      keys.every(k => ['engine','projectId','textRef','textIndex'].includes(k))) return source.nativeStore;
  if (source.nativeArchive && params.has('after') && keys.every(k =>
      ['engine','projectId','limit','after','wait','liveSeq','turnStatus'].includes(k))) return source.nativeStore;
  if (params.get('handoffFiles') === '0' && !params.has('handoffOnline')) return source.nativeStore;
  if (keys.every(k => ['engine','projectId','limit','before','turnStatus'].includes(k)))
    return source.nativeStore;
}

interface ListRequest {
  scope: { device: string; revision: number; principal?: string; backend: string;
    connection: string; host: boolean; member: boolean };
  params: URLSearchParams;
  hostReader?: string;
  load(params: URLSearchParams): Promise<Json>;
  recheck(): Promise<void>;
  visible(item: Json): boolean;
}

const MAX_READS = 6;
const TTL = 1500;

export class SessionQueryService {
  // Cache candidates, never a reader's authorization decision or a transcript.
  private readonly pages = new Map<string, {until: number; page: Json; hostReader?: string; engines?: string[]}>();
  private readonly pending = new Map<string, Promise<Json>>();
  private generation = 0;

  invalidate() {
    this.generation++;
    this.pages.clear();
    this.pending.clear();
  }

  recentHostHistory(device: string) {
    const counts: Record<string, number> = {};
    const cutoff = Date.now() - 60_000;
    for (const entry of this.pages.values()) {
      if (entry.until < cutoff || entry.hostReader !== device) continue;
      for (const engine of entry.engines ?? []) counts[engine] = (counts[engine] ?? 0) + 1;
    }
    return Object.keys(counts).length ? counts : undefined;
  }

  private async candidates(request: ListRequest, params: URLSearchParams) {
    const canonical = new URLSearchParams(params);
    canonical.sort();
    const key = JSON.stringify([request.scope, canonical.toString()]);
    const cached = this.pages.get(key);
    if (cached && cached.until > Date.now()) return {key, page: cached.page};
    let flight = this.pending.get(key);
    if (!flight) {
      const generation = this.generation;
      flight = request.load(params).then(page => {
        if (generation === this.generation && Array.isArray(page.items) &&
            Buffer.byteLength(JSON.stringify(page)) <= 256_000) {
          if (this.pages.size >= 64) this.pages.delete(this.pages.keys().next().value!);
          this.pages.set(key, {until: Date.now() + TTL, page, hostReader: request.hostReader});
        }
        return page;
      }).finally(() => {
        if (this.pending.get(key) === flight) this.pending.delete(key);
      });
      this.pending.set(key, flight);
    }
    return {key, page: await flight};
  }

  async listSessions(request: ListRequest): Promise<Json> {
    const params = new URLSearchParams(request.params);
    const engine = params.get('engine');
    const limit = Number(params.get('limit'));
    const cursors = new Set([params.get('cursor')]);
    const items: Json[] = [];
    const seen = new Set<string>();
    let firstKey = '';
    for (let read = 1; ; read++) {
      const {key, page} = await this.candidates(request, params);
      if (read === 1) firstKey = key;
      await request.recheck();
      if (!Array.isArray(page.items)) return structuredClone(page);
      for (const row of page.items) {
        if (!isRecord(row) || !request.visible(row)) continue;
        if (typeof row.id === 'string' && typeof row.engine === 'string') {
          const identity = JSON.stringify([row.nativeStore ?? request.scope.backend, row.engine, row.id]);
          if (seen.has(identity)) continue;
          seen.add(identity);
        }
        items.push(row);
      }
      // Never invent a cursor. Ask the worker for only the unfilled slots so
      // the last consumed upstream cursor is also the client's next cursor.
      const next = Array.isArray(page.pages) && page.pages.find(p => isRecord(p) && p.engine === engine)?.cursor;
      if (!(request.scope.member || request.scope.host) || !engine || !limit || items.length >= limit || !next || read >= MAX_READS) {
        const cached = this.pages.get(firstKey);
        if (cached && request.hostReader) cached.engines = items.flatMap(row =>
          typeof row.engine === 'string' && ['codex','claude','codex-desktop','claude-desktop'].includes(row.engine)
            ? [row.engine] : []);
        return structuredClone({...page, items});
      }
      if (typeof next !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(next) || cursors.has(next))
        fail('LOCAL_REPLY_INVALID', 502);
      cursors.add(next);
      params.set('cursor', next);
      params.set('limit', String(limit - items.length));
    }
  }
}
