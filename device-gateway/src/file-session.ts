import { inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import type { HttpRequest, HttpResponse } from './context.js';

export type Dispatch = (request: HttpRequest) => Promise<HttpResponse>;
type Obj = Record<string, unknown>;
const READ = 1, WRITE = 2, READY = 3, DATA = 4, WINDOW = 5, FINISH = 6, RECEIVED = 7, CANCEL = 8, ERROR = 9;
const CREDIT = 1048576, CHUNK = 262144;
const image = /^\/personal\/v1\/local-tasks\/([\w.-]+)\/history\/sessions\/([\w.-]+)$/;
const file = /^\/personal\/v1\/local-tasks\/[\w.-]+\/tasks\/[\w.-]+\/(?:files|artifacts)\/[\w.-]+\/chunks\/([a-f0-9]{64})$/;
const upload = /^\/personal\/v1\/local-tasks\/[\w.-]+\/projects\/[\w.-]+\/material-uploads\/([\w.-]+)$/;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('FILE_CHANGED');
}

class OperationError extends Error {
  constructor(readonly status: number, code: string) { super(code); }
}

class Transfer {
  tx = 0;
  rx = 1;
  queue = Promise.resolve();
  pending = 0;
  wake?: () => void;
  limit: number;
  ready = false;
  deflate = false;
  done = false;
  digest = '';
  size = 0;
  parts: Buffer[] = [];
  buffered = 0;
  offset: number;
  timer?: NodeJS.Timeout;

  constructor(readonly sid: number, readonly write: boolean, readonly priority: number,
      readonly path: string, readonly token: string, start: number) {
    this.limit = start + CREDIT;
    this.offset = start;
  }
}

export class FileSession {
  private last = 0;
  private bearer?: string;
  private idle?: NodeJS.Timeout;
  private streams = new Map<number, Transfer>();
  constructor(private dispatch: Dispatch, private send: (header: Buffer, data: Buffer) => void,
      private close: () => void) {}

  start() { this.idle = setTimeout(this.close, 30000); }
  stop() {
    for (const stream of this.streams.values()) this.retire(stream);
    clearTimeout(this.idle);
  }

  private retire(t: Transfer) {
    clearTimeout(t.timer);
    t.wake?.();
    if (this.streams.delete(t.sid) && !this.streams.size) this.start();
  }

  private alive(t: Transfer) {
    check(this.streams.get(t.sid) === t);
  }

  private touch(t: Transfer) {
    clearTimeout(t.timer);
    t.timer = setTimeout(() => this.fail(t, new OperationError(408, 'FILE_TIMEOUT')), 45000);
  }

  private emit(t: Transfer, kind: number, pos: number, body: Buffer | Obj = {}) {
    this.alive(t);
    const header = Buffer.alloc(16);
    header[0] = kind;
    header.writeUInt32BE(t.sid, 4);
    header.writeUInt32BE(t.tx++, 8);
    header.writeUInt32BE(pos, 12);
    this.send(header, Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)));
    this.touch(t);
  }

  private fail(t: Transfer, error: unknown) {
    if (!this.streams.has(t.sid)) return;
    try {
      const reason = error instanceof OperationError ? error : new OperationError(409, 'FILE_CHANGED');
      this.emit(t, ERROR, t.offset, {status: reason.status, code: reason.message});
    } catch { this.close(); }
    this.retire(t);
  }

  receive(frame: Buffer, body: Buffer) {
    const kind = frame[0], priority = frame[1], sid = frame.readUInt32BE(4);
    const seq = frame.readUInt32BE(8), pos = frame.readUInt32BE(12);
    // The authenticated header carries the number of bytes saved. Offsets,
    // credits and digests always refer to the original file.
    const saved = frame.readUInt16BE(2);
    check(!saved || (kind === DATA && body.length > 0 && body.length + saved <= 65536));
    check(sid && priority <= 2 && (kind === DATA ? body.length <= 65536 : body.length <= 8192));
    if (kind === READ || kind === WRITE) {
      check(sid > this.last && !seq && this.streams.size < 4);
      check(priority === 2 || [...this.streams.values()].filter(s => s.priority < 2).length < 3);
      this.last = sid;
      const {path, bearer, uploadCompression} = JSON.parse(body.toString('utf8'));
      check(typeof path === 'string' && !path.includes('..') && !/[\r\n#\\]/.test(path));
      check(typeof bearer === 'string' && bearer.length > 0 && !/\s/.test(bearer));
      if (this.bearer === undefined) this.bearer = bearer;
      const t = new Transfer(sid, kind === WRITE, priority, path, bearer, pos);
      t.deflate = t.write && uploadCompression === 'deflate-raw';
      clearTimeout(this.idle);
      this.streams.set(sid, t);
      this.touch(t);
      if (this.bearer !== bearer) return this.fail(t, new OperationError(403, 'DEVICE_SCOPE_DENIED'));
      void this.begin(t).catch(e => this.fail(t, e));
      return;
    }
    const t = this.streams.get(sid);
    if (!t && sid <= this.last) return; // late window after a reset
    check(t && seq === t.rx++);
    if (kind === CANCEL) return this.retire(t);
    if (!t.ready) return this.fail(t, null);
    if (!t.write) {
      if (kind === RECEIVED && t.done && pos === t.size &&
          JSON.parse(body.toString()).sha256 === t.digest) return this.retire(t);
      if (kind !== WINDOW || pos <= t.limit || pos > t.offset + CREDIT) return this.fail(t, null);
      t.limit = pos;
      t.wake?.();
      t.wake = undefined;
      return;
    }
    if (t.done || t.pending >= 32 || (kind !== DATA && kind !== FINISH)) return this.fail(t, null);
    t.pending++;
    t.queue = t.queue.then(() => this.append(t, kind, body, pos, saved))
      .catch(e => this.fail(t, e)).finally(() => { t.pending--; });
  }

  // Always re-enter the existing PAC business handler, including its current
  // grant, project, digest and commercial checks. No arbitrary path access.
  private async call(t: Transfer, path: string, body?: Obj): Promise<Obj> {
    this.alive(t);
    const [base, query] = path.split('?');
    const reply = await this.dispatch({
      path: base, method: body ? 'PUT' : 'GET', query: new URLSearchParams(query),
      rawQuery: query ?? null, clientIp: '', accessToken: t.token,
      authorization: 'Bearer ' + t.token, authorizationCount: 1,
      body, rawBody: body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0),
      idempotencyKeyCount: body ? 1 : 0, idempotencyKey: body?.requestKey as string | undefined,
    });
    this.alive(t);
    const row = reply.body as Obj;
    if (reply.status !== 200) throw new OperationError(reply.status, String(row?.code ?? 'FILE_UNAVAILABLE'));
    return row;
  }

  private async begin(t: Transfer) {
    check(t.offset % CHUNK === 0 && t.offset < 20 * CREDIT);
    if (t.write) {
      const match = upload.exec(t.path);
      check(match);
      const meta = await this.call(t, t.path);
      check(meta.uploadKey === match[1] && meta.state === 'OPEN' && meta.nextOffset === t.offset);
      this.ready(t, Number(meta.sizeBytes), String(meta.sha256),
        t.deflate ? {uploadCompression: 'deflate-raw'} : {});
      return;
    }
    const [base, args, extra] = t.path.split('?');
    const history = image.exec(base);
    const artifact = file.exec(t.path);
    check(extra === undefined && (history || artifact));
    const query = new URLSearchParams(args);
    if (history) check(!t.offset && query.get('engine') === 'codex-desktop' &&
      query.get('display') === 'control' && query.get('projectId') && !query.has('imageIndex') &&
      !query.has('imageVariant') && /^[a-f0-9]{64}$/.test(query.get('imageRef') ?? ''));
    const start = t.offset;
    const digest = createHash('sha256');
    let index = 0;
    do {
      while (t.offset >= t.limit) {
        await new Promise<void>(resolve => { t.wake = resolve; });
        this.alive(t);
      }
      let part: Buffer;
      if (history) {
        query.set('imageIndex', String(index));
        const row = await this.call(t, base + '?' + query.toString());
        const img = row.image as Obj;
        check(row.schemaVersion === 'worker-vendor-transcript/1' && row.engine === 'codex-desktop' &&
          row.projection === 'codex-desktop-timeline/1' && row.projectId === query.get('projectId') &&
          row.backendStoreId === history[1] && row.sessionId === history[2] &&
          img.ref === query.get('imageRef') && img.index === index &&
          (img.mediaType === 'image/png' || img.mediaType === 'image/jpeg') &&
          typeof img.data === 'string' && img.data.length <= 131072 && Number(img.bytes) <= 4 * CREDIT);
        if (!index) this.ready(t, Number(img.bytes), String(img.sha256), {mediaType: img.mediaType});
        part = Buffer.from(img.data, 'base64');
        check(img.bytes === t.size && img.sha256 === t.digest &&
          part.length === Math.min(98304, t.size - t.offset) && img.hasMore === (t.offset + part.length < t.size));
      } else {
        const row = await this.call(t, t.path + '/' + t.offset);
        check(row.offset === t.offset && row.sha256 === artifact![1] && typeof row.bytes === 'string');
        if (!index) this.ready(t, Number(row.sizeBytes), artifact![1], {});
        part = Buffer.from(row.bytes, 'base64');
        check(part.length === Math.min(CHUNK, t.size - t.offset) &&
          createHash('sha256').update(part).digest('hex') === row.chunkSHA256);
      }
      digest.update(part);
      for (let i = 0; i < part.length;) {
        if (t.offset === t.limit) await new Promise<void>(resolve => { t.wake = resolve; });
        const block = part.subarray(i, i + Math.min(65536, t.limit - t.offset));
        this.emit(t, DATA, t.offset, block);
        i += block.length;
        t.offset += block.length;
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      index++;
    } while (t.offset < t.size);
    if (start === 0) {
      check(digest.digest('hex') === t.digest);
    }
    t.done = true;
    this.emit(t, FINISH, t.size, {sha256: t.digest});
  }

  private ready(t: Transfer, size: number, digest: string, detail: Obj) {
    check(Number.isSafeInteger(size) && size > t.offset && size <= 20 * CREDIT && /^[a-f0-9]{64}$/.test(digest));
    t.digest = digest;
    t.size = size;
    t.ready = true;
    this.emit(t, READY, t.offset, {size, sha256: digest, ...detail});
  }

  private async append(t: Transfer, kind: number, data: Buffer, pos: number, saved: number) {
    this.alive(t);
    check(!t.done && pos === t.offset + t.buffered && pos <= t.limit);
    if (kind === FINISH) {
      check(pos === t.size && !t.buffered && JSON.parse(data.toString()).sha256 === t.digest);
      t.done = true;
      this.emit(t, RECEIVED, t.size, {sha256: t.digest});
      this.retire(t);
      return;
    }
    const length = data.length + saved;
    check(data.length > 0 && pos + length <= Math.min(t.limit, t.size));
    if (saved) {
      check(t.deflate);
      // Each frame is independent. Bound output before decoding untrusted input.
      data = inflateRawSync(data, {maxOutputLength: length});
      check(data.length === length);
    }
    t.parts.push(data);
    t.buffered += data.length;
    if (t.buffered < CHUNK && pos + data.length < t.size) return;
    check(t.buffered <= CHUNK);
    const bytes = Buffer.concat(t.parts);
    const key = t.path.slice(t.path.lastIndexOf('/') + 1);
    const row = await this.call(t, t.path + '/chunks/' + t.offset, {
      requestKey: key + '-chunk-' + t.offset, dataBase64: bytes.toString('base64'),
      chunkDigest: createHash('sha256').update(bytes).digest('hex'),
    });
    check(row.sha256 === t.digest && row.sizeBytes === t.size && row.uploadKey === key &&
      row.nextOffset === t.offset + t.buffered);
    t.offset += t.buffered;
    t.parts = [];
    t.buffered = 0;
    t.limit = t.offset + CREDIT;
    this.emit(t, WINDOW, t.limit, {nextOffset: t.offset});
  }
}
