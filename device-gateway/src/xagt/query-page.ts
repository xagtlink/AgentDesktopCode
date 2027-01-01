import { isRecord } from '../protocol.js';
import { xfail, type ReaderAuthContext } from './common.js';
import { bindingKey, issueRef, openCursor, sealCursor } from './refs.js';
import type { XagtReadDeps } from './read-service.js';
import { filePage } from './query-files.js';

type Json = Record<string, unknown>;
type Session = {
  binding: Json;
  title: string;
  engine: string;
  at?: string;
  cwd?: string;
  project?: string;
  state?: string;
  revision?: string;
  handoffFrom?: string;
};
type Page = { rows: Json[]; before?: number; partial: boolean };
const text = (v: unknown) => (typeof v === 'string' ? v : '');
const fold = (v: unknown) => text(v).toLowerCase();
const includes = (value: unknown, part: unknown) => !part || fold(value).includes(fold(part));
const inTime = (time: unknown, args: Json) =>
  (!args.since || Date.parse(text(time)) >= Date.parse(text(args.since))) &&
  (!args.until || Date.parse(text(time)) <= Date.parse(text(args.until)));
const number = (v: unknown) => (typeof v === 'number' ? v : 0);
const anchorFor = (s: Session) => bindingKey({ binding: s.binding, revision: s.revision });
const refOf = (d: XagtReadDeps, s: Session) => issueRef(d.store, 'session', s.binding);
const publicRow = (s: Session) => {
  const { title, engine, at, cwd, project, state } = s;
  return { title, engine, at, cwd, project, state, kind: s.binding.k === 'v' ? 'VENDOR_SESSION' : 'MANAGED_TASK' };
};

export class QueryPage {
  private readonly cache = new Map<string, { page: Page; bytes: number; until: number }>();
  private bytes = 0;
  private idle?: NodeJS.Timeout;
  constructor(private readonly d: XagtReadDeps) {}
  clear() {
    clearTimeout(this.idle);
    this.cache.clear();
    this.bytes = 0;
  }

  // Only reuse a page after the source catalogue supplied the same file revision.
  private async body(s: Session, before: number | undefined, deadline: number, reader: string): Promise<Page> {
    const b = s.binding,
      c = String(b.c),
      store = String(b.b);
    const key = s.revision && bindingKey({ reader, b, before, revision: s.revision });
    const hit = key ? this.cache.get(key) : undefined;
    if (key && hit && hit.until > Date.now()) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit.page;
    }
    const vendor = b.k === 'v';
    const raw = vendor
      ? await this.d.source.transcript(
          c,
          { sessionId: String(b.s), engine: String(b.e), before, limit: 20 },
          store,
          deadline,
        )
      : await this.d.source.messages(c, String(b.t), { before, limit: 100 }, store, deadline);
    const first = Number(raw.items[0]?.[vendor ? 'id' : 'sequence']);
    const page: Page = { rows: [], before: first > 1 ? first : undefined, partial: !!before && !raw.items.length };
    if (first && (!Number.isSafeInteger(first) || (before && first >= before))) xfail('CURSOR_EXPIRED');
    for (const row of raw.items.reverse()) {
      if (
        !['assistant', 'user'].includes(fold(row.role)) ||
        row.tool ||
        (row.kind && !['message', 'live'].includes(text(row.kind)))
      )
        continue;
      const full = vendor ? await this.d.source.expanded(c, String(b.s), String(b.e), row, store, deadline) : row;
      page.partial ||= !!(full.truncated || full.textTruncated);
      page.rows.push({
        messageRef: vendor ? 'v' + row.id : 'm' + row.sequence,
        role: fold(row.role),
        occurredAt: row.occurredAt,
        text: text(full.text),
      });
    }
    if (key && !page.partial) {
      const bytes = Buffer.byteLength(JSON.stringify(page)) * 2 + 256;
      if (hit && this.cache.delete(key)) this.bytes -= hit.bytes;
      if (bytes < 4 * 1024 * 1024) {
        while (this.bytes + bytes > 32 * 1024 * 1024 || this.cache.size >= 2048) {
          const [old, v] = this.cache.entries().next().value!;
          this.bytes -= v.bytes;
          this.cache.delete(old);
        }
        this.cache.set(key, { page, bytes, until: Date.now() + 300_000 });
        this.bytes += bytes;
      }
    }
    return page;
  }

  async run(reader: ReaderAuthContext, tool: string, args: Json, scope: Json): Promise<Json> {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.clear(), 300000);
    this.idle.unref();
    const search = tool === 'xagt_search_history';
    const files = tool === 'xagt_list_directory' || tool === 'xagt_search_files';
    const { limit = 20, cursor, ...filters } = args;
    const q = bindingKey({ tool, filters, scope });
    if (
      typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 16384))
    )
      xfail('INVALID_REQUEST');
    for (const [k, v] of Object.entries(filters)) {
      if (
        typeof v !== 'string' ||
        v.length > (k === 'path' ? 4096 : 512) ||
        (['since', 'until'].includes(k) && !Number.isFinite(Date.parse(v)))
      )
        xfail('INVALID_REQUEST');
    }
    const needle = fold(args.query);
    if ((search && !needle.trim()) || (args.role && !['user', 'assistant'].includes(text(args.role))))
      xfail('INVALID_REQUEST');
    const state: Json = cursor ? openCursor(this.d.cursorSecret, cursor, reader, 'search', q) : {};
    const data: Json = {};
    let partial = state.partial === true;
    const seal = (progress: Json) =>
      sealCursor(this.d.cursorSecret, {
        v: 1,
        kind: 'search',
        rid: reader.readerId,
        rev: reader.grantRevision,
        for: q,
        partial,
        ...progress,
      });
    const result = (nextCursor?: string) => ({
      data: { ...data, searchComplete: !nextCursor && !partial },
      coverage: {
        level: partial || nextCursor ? 'PARTIAL' : 'FULL',
        limitations: [...(partial ? ['SOURCE_INCOMPLETE'] : []), ...(nextCursor ? ['CONTINUE_WITH_CURSOR'] : [])],
      },
      nextCursor,
      observedAt: new Date().toISOString(),
    });
    if (files) {
      const page = await filePage(
        this.d.store,
        reader.readerId,
        args,
        tool === 'xagt_search_files',
        limit,
        number(state.pos),
        (pos) => seal({ pos }),
      );
      partial ||= page.partial;
      data.items = page.items;
      return result(page.nextCursor);
    }
    const output: Json[] = [];
    data[search ? 'matches' : 'sessions'] = output;
    // Stop scheduling new work at the page boundary. Allow an in-flight read
    // to finish within a bounded grace period, below the transport timeout.
    const end = Date.now() + 3500;
    const deadline = end + 1500;
    const rows = [...this.d.transport.workerLocalRows()].sort((a, b) => a.connectionId.localeCompare(b.connectionId));
    const sources = bindingKey({ ids: rows.map((r) => r.connectionId) });
    if (state.sources && state.sources !== sources) xfail('CURSOR_EXPIRED');
    let scanned = 0;
    const target = scope.single;
    let index = number(state.index),
      offset = number(state.offset),
      engine = text(state.engine),
      token = text(state.token),
      phase = number(state.phase);
    let before = number(state.before) || undefined,
      row = number(state.row),
      anchor = text(state.anchor);
    const position = () => ({ sources, index, phase, offset, token, engine, before, row, anchor });
    const save = () => result(seal(position()));
    // Reopen the failed operation on the next page without poisoning coverage.
    // A slow source must not prevent subsequent workers from being visited.
    const retry = () => {
      if (Date.now() < end) return;
      const progress = position();
      const key = bindingKey(progress);
      if (state.retry !== key) return result(seal({ ...progress, retry: key }));
    };
    let reachable = 0;
    if (!rows.length) xfail('SOURCE_OFFLINE');
    for (; index < rows.length; index++) {
      if (index !== number(state.index)) {
        phase = offset = row = 0;
        token = engine = anchor = '';
        before = undefined;
        if (Date.now() >= end || output.length === limit) return save();
      }
      const c = rows[index]!.connectionId;
      if (isRecord(target) && target.c !== c) continue;
      const catalog = await this.d.source.catalog(c, deadline).catch(() => undefined);
      if (!catalog) {
        const resume = retry();
        if (resume) return resume;
        partial = true;
        continue;
      }
      const b = catalog.storeId;
      if (isRecord(target) && target.b !== b) xfail('CURSOR_EXPIRED');
      if (Array.isArray(scope.backends) && !scope.backends.includes(b)) continue;
      reachable++;
      do {
        let sessions: Session[] = [],
          next = '',
          nextEngine = engine;
        if (isRecord(target)) {
          sessions = [{ binding: target, engine: text(target.e), title: '' }];
        } else if (!phase) {
          const tasks = await this.d.source.listTasks(c, b, deadline).catch(() => undefined);
          if (!tasks) {
            const resume = retry();
            if (resume) return resume;
            partial = true;
            phase = 1;
            offset = row = 0;
            before = undefined;
            anchor = '';
            if (Date.now() >= end) return save();
            continue;
          }
          sessions = tasks
            .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
            .map((t) => ({
              at: t.at,
              cwd: t.cwd,
              binding: { v: 1, o: 'l', c, b, k: 't', t: t.taskId },
              title: t.displayName || t.taskId,
              engine: t.engineId,
              project: t.projectId,
              state: t.state,
            }));
        } else {
          const page = await this.d.source
            .listVendorSessions(
              c,
              { limit: 50, engine: text(scope.engine) || engine || undefined, cursor: token || undefined },
              b,
              deadline,
            )
            .catch(() => undefined);
          if (!page) {
            const resume = retry();
            if (resume) return resume;
            partial = true;
            break;
          }
          next = page.pageCursor ?? '';
          if (next) nextEngine = page.pageEngine ?? engine;
          sessions = page.items.map((v) => ({
            binding: { v: 1, o: 'l', c, b, k: 'v', e: v.engine, s: v.id },
            engine: v.engine,
            title: v.title,
            at: v.at,
            cwd: v.cwd,
            state: v.runState || (v.live ? 'RUNNING' : undefined),
            revision: v.revision,
            handoffFrom: v.handoffFrom,
          }));
        }
        if (anchor && (!sessions[offset] || anchorFor(sessions[offset]!) !== anchor)) xfail('CURSOR_EXPIRED');
        for (; offset < sessions.length; offset++, before = undefined, row = 0, anchor = '') {
          const s = sessions[offset]!;
          anchor = anchorFor(s);
          if (scanned && (Date.now() >= end || scanned >= 500)) return save();
          scanned++;
          if (
            (scope.engine && scope.engine !== s.engine) ||
            !includes(s.title, search ? args.title : args.query) ||
            !includes(s.cwd, args.cwd) ||
            !includes(s.project || s.cwd, args.project) ||
            (args.state && fold(args.state) !== fold(s.state)) ||
            (!search && !inTime(s.at, args))
          )
            continue;
          if (!search) {
            if (output.length === limit) return save();
            output.push({ ...publicRow(s), sessionRef: refOf(this.d, s) });
            continue;
          }
          do {
            const page = await this.body(s, before, deadline, reader.readerId).catch(() => undefined);
            if (!page) {
              const resume = retry();
              if (resume) return resume;
              partial = true;
              break;
            }
            partial ||= page.partial;
            for (; row < page.rows.length; row++) {
              const { text: body, ...msg } = page.rows[row]!;
              if (args.role && args.role !== msg.role) continue;
              if (!inTime(msg.occurredAt, args)) continue;
              const at = fold(body).indexOf(needle);
              if (at < 0) continue;
              output.push({
                ...publicRow(s),
                sessionRef: refOf(this.d, s),
                ...msg,
                snippet: text(body).slice(Math.max(0, at - 140), at + needle.length + 220),
              });
              if (output.length === limit) {
                row++;
                return save();
              }
            }
            before = page.before;
            row = 0;
            if (before && Date.now() >= end) return save();
          } while (before);
        }
        offset = 0;
        if (target || (phase && !next)) break;
        phase = 1;
        token = next;
        engine = nextEngine;
        if (Date.now() >= end) return save();
      } while (true);
    }
    if (!reachable && !state.sources) xfail(partial ? 'SOURCE_OFFLINE' : 'SOURCE_UNAVAILABLE');
    return result();
  }
}
