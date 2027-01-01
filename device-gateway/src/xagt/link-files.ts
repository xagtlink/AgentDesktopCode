import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { isRecord } from '../protocol.js';
import type { MemberCluster } from '../member-cluster.js';
import type { GatewayStoreView } from '../context.js';
import { errorBody, xfail } from './common.js';
import { bindingKey, resolveRef } from './refs.js';
import type { QueryTransport } from './query-transport.js';
import type { Json } from './query-tools.js';
import { fileTools, metadata, operation, block } from './link-file-tools.js';
import {
  appendBlock,
  blockSize,
  digest,
  discard,
  filename,
  inboxPart,
  publish,
  readBlock,
  snapshot,
  type Metadata,
  type Selection,
  type Source,
} from './link-file-io.js';

type Check = () => void;
type Material = NonNullable<Source['material']>;
type Failure = ReturnType<typeof errorBody>;
type Receipt = { savedPath: string; reused: boolean };
interface Entry {
  id: string;
  owner: string;
  caller: string;
  signature: string;
  role: 'source' | 'sink';
  offset: number;
  path?: string;
  meta?: Metadata;
  receipt?: Receipt;
  error?: Failure;
  busy?: boolean;
  timer?: NodeJS.Timeout;
}
interface Job {
  owner: string;
  family: string;
  cancelled: boolean;
  status: Json;
}
function failure(e: unknown): Failure {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === 'ENOSPC' || code === 'EDQUOT')
    return { code: 'NO_SPACE', message: '临时目录或收件目录空间不足。', retryable: false };
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
    return { code: 'ACCESS_DENIED', message: '无法访问所选文件或收件目录。', retryable: false };
  if (code === 'ENOENT') return { code: 'NOT_FOUND', message: '文件不存在或已移动。', retryable: false };
  return errorBody(e);
}
function validChunk(data: string, sha256: string, offset: number, size: number) {
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.length !== Math.min(blockSize, size - offset) || digest(bytes) !== sha256)
    xfail('MATERIAL_CHANGED', '分块摘要或长度不符。');
  return bytes;
}

// Each peer can access only its own end of a transfer. Peers cannot initiate
// forwarding, choose a destination path or inspect the local task history.
export class LinkFiles {
  private readonly entries = new Map<string, Entry>();
  private readonly jobs = new Map<string, Job>();
  constructor(
    private readonly store: GatewayStoreView,
    private readonly cluster: MemberCluster,
    private readonly transport: QueryTransport,
    private readonly directory: string,
    private readonly inbox: () => string,
    private readonly material: (item: Selection, reader: string, check: Check) => Promise<Material>,
  ) {}

  clear() {
    for (const job of this.jobs.values()) job.cancelled = true;
    for (const key of this.entries.keys()) this.release(key);
  }
  private release(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(key);
    void discard(entry.path);
  }
  private remember(owner: string, record: Json) {
    const list = this.store.get<Json[]>('link-file-history', owner) ?? [];
    this.store.put('link-file-history', owner, [
      { ...record, endedAt: new Date().toISOString() },
      ...list.filter((r) => r.transferId !== record.transferId).slice(0, 79),
    ]);
  }
  private async prepare(entry: Entry, item: Selection, check: Check) {
    const reader = bindingKey({ owner: entry.owner, caller: entry.caller });
    let source: Source = item;
    if (item.fileRef) {
      const b = resolveRef(this.store, item.fileRef, 'state');
      if (b.owner !== reader) xfail('SCOPE_DENIED');
      if (b.kind === 'file' && typeof b.path === 'string')
        source = { ...item, path: b.path, size: Number(b.size), mtime: Number(b.mtime) };
      else if (b.kind === 'attachment') source = { ...item, material: await this.material(item, reader, check) };
      else xfail('SCOPE_DENIED');
    } else if (item.materialRef) {
      source = { ...item, material: await this.material(item, reader, check) };
    }
    check();
    const file = await snapshot(source, this.directory, check);
    try {
      check();
    } catch (e) {
      await discard(file.path);
      throw e;
    }
    entry.meta = file.meta;
    entry.path = file.path;
  }

  async peer(body: Json, caller: string): Promise<Json> {
    const parsed = operation.safeParse(body);
    if (!parsed.success) xfail('INVALID_REQUEST');
    const cmd = parsed.data,
      owner = this.cluster.delegationIdentity(),
      id = cmd.transferId;
    const key = bindingKey({ owner, caller, id });
    if (cmd.op === 'offer') filename(cmd.meta.name);
    let entry = this.entries.get(key);
    if (cmd.op === 'release') {
      this.release(key);
      return {};
    }
    if (!entry) {
      if (cmd.op !== 'prepare' && cmd.op !== 'offer') xfail('TRANSFER_EXPIRED');
      if (this.entries.size >= 8) xfail('BUSY', undefined, true);
      entry = {
        id,
        owner,
        caller,
        offset: 0,
        signature: bindingKey(cmd),
        role: cmd.op === 'prepare' ? 'source' : 'sink',
      };
      this.entries.set(key, entry);
    }
    const row = entry;
    const check = () => {
      if (this.entries.get(key) !== row || this.cluster.delegationIdentity() !== owner) xfail('GRANT_EXPIRED');
      this.inbox();
    };
    check();
    clearTimeout(row.timer);
    row.timer = setTimeout(() => this.release(key), 5 * 60_000);
    row.timer.unref();
    if ((cmd.op === 'prepare' || cmd.op === 'offer') && bindingKey(cmd) !== row.signature)
      xfail('TRANSFER_CONFLICT');
    if (row.error) xfail(row.error.code, row.error.message);
    if (cmd.op === 'prepare') {
      if (!row.meta && !row.busy) {
        row.busy = true;
        void this.prepare(row, cmd.item, check)
          .catch((e) => {
            row.error = failure(e);
          })
          .finally(() => {
            row.busy = false;
          });
      }
      return row.meta ? { meta: row.meta } : { pending: true };
    }
    if (row.busy) xfail('BUSY', undefined, true);
    row.busy = true;
    try {
      if (cmd.op === 'read') {
        if (
          row.role !== 'source' ||
          !row.path ||
          !row.meta ||
          cmd.offset >= row.meta.size ||
          cmd.offset % blockSize
        )
          xfail('INVALID_REQUEST');
        const part = await readBlock(row.path, cmd.offset, row.meta.size);
        check();
        return part;
      }
      if (row.role !== 'sink') xfail('SCOPE_DENIED');
      if (cmd.op === 'offer') {
        if (!row.meta) {
          row.path = await inboxPart(this.inbox(), this.directory);
          try {
            check();
          } catch (e) {
            await discard(row.path);
            throw e;
          }
          row.meta = cmd.meta;
        }
        return { offset: row.offset };
      }
      if (!row.meta) xfail('INVALID_REQUEST');
      if (cmd.op === 'finish' && row.receipt) return row.receipt;
      if (!row.path) xfail('TRANSFER_EXPIRED');
      if (cmd.op === 'append') {
        const bytes = validChunk(cmd.data, cmd.sha256, cmd.offset, row.meta.size);
        if (cmd.offset === row.offset) {
          await appendBlock(row.path, row.offset, bytes);
          check();
          row.offset += bytes.length;
        } else if (
          cmd.offset + bytes.length !== row.offset ||
          (await readBlock(row.path, cmd.offset, row.meta.size)).sha256 !== cmd.sha256
        )
          xfail('OFFSET_MISMATCH');
        return { offset: row.offset };
      }
      if (row.offset !== row.meta.size) xfail('OFFSET_MISMATCH');
      row.receipt = await publish(row.path, row.meta, check);
      await discard(row.path);
      row.path = undefined;
      this.remember(owner, {
        transferId: id,
        direction: 'received',
        state: 'completed',
        ...row.meta,
        ...row.receipt,
      });
      return row.receipt;
    } catch (e) {
      const err = failure(e);
      xfail(err.code, err.message, err.retryable);
    } finally {
      row.busy = false;
    }
  }

  async run(tool: keyof typeof fileTools, input: unknown, family: string): Promise<Json> {
    const owner = this.cluster.delegationIdentity(),
      self = this.cluster.queryInstance();
    const parsed = z.object(fileTools[tool][1]).strict().safeParse(input);
    if (!parsed.success) xfail('INVALID_REQUEST');
    const args = parsed.data as Json;
    const history = this.store.get<Json[]>('link-file-history', owner) ?? [];
    const active = [...this.jobs.values()].filter((j) => j.owner === owner);
    if (tool === 'xagt_list_transfers') return { transfers: [...active.map((j) => j.status), ...history] };
    if (tool === 'xagt_transfer_status' || tool === 'xagt_cancel_transfer') {
      const job = active.find((j) => j.status.transferId === args.transferId);
      if (job && tool === 'xagt_cancel_transfer') {
        if (job.family !== family) xfail('SCOPE_DENIED');
        if (job.status.state === 'verifying') xfail('ALREADY_COMMITTING', '正在确认收件结果，请稍后查询。');
        job.cancelled = true;
        job.status.state = 'cancelling';
      }
      const result = job?.status ?? history.find((r) => r.transferId === args.transferId);
      if (!result) xfail('NOT_FOUND');
      return { ...result };
    }
    const target = resolveRef(this.store, args.computerRef, 'state');
    const remote = target.instance;
    if (target.owner !== owner || target.field !== 'computerRef' || typeof remote !== 'string' || remote === self)
      xfail('SCOPE_DENIED', '请选择同账号的另一台电脑。');
    const send = tool === 'xagt_send_files';
    const items = (args.items as Selection[]).map((item) => {
      const field = item.fileRef ? 'fileRef' : item.materialRef ? 'materialRef' : undefined;
      if (!field) return item;
      const ref = resolveRef(this.store, item[field], 'state');
      if (
        ref.owner !== owner ||
        ref.instance !== (send ? self : remote) ||
        ref.field !== field ||
        typeof ref.value !== 'string'
      )
        xfail('SCOPE_DENIED', '请使用来自源电脑的文件引用。');
      return { ...item, [field]: ref.value };
    });
    if (this.jobs.size + items.length > 4) xfail('BUSY', undefined, true);
    const transfers = items.map((item) => {
      const transferId = randomUUID();
      const job: Job = {
        owner,
        family,
        cancelled: false,
        status: {
          transferId,
          direction: send ? 'send' : 'fetch',
          state: 'preparing',
          transferred: 0,
          startedAt: new Date().toISOString(),
        },
      };
      this.jobs.set(transferId, job);
      void this.copy(job, remote, self, item, send)
        .catch((e) => {
          job.status.state = job.cancelled ? 'cancelled' : 'failed';
          if (!job.cancelled) job.status.error = failure(e);
        })
        .finally(() => {
          this.jobs.delete(transferId);
          this.remember(owner, job.status);
        });
      return { ...job.status };
    });
    return { transfers };
  }

  private async copy(job: Job, remote: string, self: string, item: Selection, send: boolean) {
    const status = job.status;
    const check = () => {
      if (job.cancelled || job.owner !== this.cluster.delegationIdentity()) xfail('GRANT_EXPIRED');
      this.inbox();
    };
    const request = async (local: boolean, command: Json): Promise<Json> => {
      const body = { protocol: 'link-files/1', transferId: status.transferId, ...command };
      if (local) return this.peer(body, self);
      for (let attempt = 0; ; attempt++) {
        check();
        try {
          const reply = await this.transport.call(remote, body);
          check();
          status.route = reply.route;
          if (reply.nodeId) status.nodeId = reply.nodeId;
          else delete status.nodeId;
          if (reply.ok === true && isRecord(reply.result)) return reply.result;
          if (isRecord(reply.error))
            xfail(
              String(reply.error.code),
              String(reply.error.message).slice(0, 256),
              reply.error.retryable === true,
            );
          xfail('UNSUPPORTED', '请更新目标电脑的 Link。');
        } catch (e) {
          if (!failure(e).retryable || attempt >= 4) throw e;
          await wait(250 * 2 ** attempt);
        }
      }
    };
    try {
      let prepared: Json;
      do {
        check();
        prepared = await request(send, { op: 'prepare', item });
        if (prepared.pending) await wait(send ? 80 : 500);
      } while (prepared.pending);
      const meta = metadata.parse(prepared.meta);
      Object.assign(status, meta, { state: 'transferring' });
      check();
      const offer = await request(!send, { op: 'offer', meta });
      let offset = Number(offer.offset);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > meta.size) xfail('OFFSET_MISMATCH');
      while (offset < meta.size) {
        check();
        const part = block.parse(await request(send, { op: 'read', offset }));
        const bytes = validChunk(part.data, part.sha256, offset, meta.size);
        check();
        const ack = await request(!send, { op: 'append', offset, ...part });
        if (ack.offset !== offset + bytes.length) xfail('OFFSET_MISMATCH');
        status.transferred = offset = ack.offset;
      }
      check();
      status.state = 'verifying';
      const receipt = await request(!send, { op: 'finish' });
      if (typeof receipt.savedPath !== 'string' || typeof receipt.reused !== 'boolean') xfail('INVALID_RECEIPT');
      Object.assign(status, { state: 'completed', savedPath: receipt.savedPath, reused: receipt.reused });
    } finally {
      const release = { protocol: 'link-files/1', transferId: status.transferId, op: 'release' };
      this.release(bindingKey({ owner: job.owner, caller: self, id: status.transferId }));
      try {
        if (this.cluster.delegationIdentity() === job.owner)
          void this.transport.call(remote, release).catch(() => {});
      } catch {
        /* After logout the peer will expire its private copy. */
      }
    }
  }
}
