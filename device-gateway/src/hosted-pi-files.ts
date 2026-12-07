import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fail, isRecord } from './protocol.js';
import type { FileAttachment, StagedFile, TaskFileBinding } from './sage-link-files.js';
import type { MemberEnrollment } from './member-enrollment.js';

const FILE_MAX_BYTES = 32 * 1024 * 1024;
const RESULTS_MAX = 16;
const SCOPE_TTL_S = 30 * 60;
const ID = /^[a-zA-Z0-9_-]{1,80}$/;
const HEX64 = /^[a-f0-9]{64}$/;

type Pending = { name: string; requestKey: string; sha256: string; sizeBytes: number };
type Scope = {
  capability: string;
  sourceKey: string;
  signature: string;
  transferId?: string;
  sizeBytes?: number;
  phoneId: string;
  expiresAt: number;
  results: { transferId: string; sha256: string; sizeBytes: number; requestKey: string }[];
  pending: Pending[];
};

const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const hashBytes = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const fixed = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// The embedded MCP stdio server handed to an attachment task. The agent
// sees three tools — list / receive / send — which POST to the gateway's
// loopback dispatch with the per-task capability token as the request key.
const MCP_SOURCE = `import { createInterface } from 'node:readline';

const [, , flag, origin, dispatchToken, capability] = process.argv;
if (flag !== '--bridge' || !origin || !dispatchToken || !capability) process.exit(2);
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const toolText = (id, text, isError) =>
  reply(id, { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });

async function ask(method, args) {
  const response = await fetch(origin, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + dispatchToken },
    body: JSON.stringify({ method, key: capability, arguments: args ?? {} }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'link file dispatch failed');
  return data;
}

const TOOLS = [
  { name: 'list', description: 'List the phone file attached to this task.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'receive', description: 'Fetch the attached phone file into the shared inbox. Returns {path, sizeBytes}.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'send', description: 'Send a workspace file to the same phone. path must be a file the task produced.',
    inputSchema: { type: 'object', properties: {
      path: { type: 'string' }, name: { type: 'string' } }, required: ['path'] } },
];

createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || (typeof msg.id !== 'number' && typeof msg.id !== 'string')) return;
  try {
    if (msg.method === 'initialize') {
      return reply(msg.id, { protocolVersion: '2024-11-05',
        capabilities: { tools: {} }, serverInfo: { name: 'xagt-files-mcp', version: '1' } });
    }
    if (msg.method === 'notifications/initialized') return;
    if (msg.method === 'tools/list') return reply(msg.id, { tools: TOOLS });
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      if (name === 'list' || name === 'receive' || name === 'send') {
        try {
          const out = await ask(name, msg.params?.arguments ?? {});
          return toolText(msg.id, JSON.stringify(out), false);
        } catch (e) {
          return toolText(msg.id, name + ' failed: ' + String(e?.message ?? e), true);
        }
      }
      return toolText(msg.id, 'unknown tool: ' + String(name), true);
    }
    reply(msg.id, {});
  } catch (e) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(e?.message ?? e) } });
  }
});
`;

export type HostedPiFiles = {
  server: Server;
  binding: TaskFileBinding;
};

/** Hosted-container task file lane. Unlike the Windows path there is no
 *  trust boundary between the gateway and the file service — both live in
 *  the same deployment — so the named pipe is replaced by a loopback
 *  dispatch only the embedded MCP bridge can reach, keyed by the per-task
 *  capability minted at authorize time. Outbound delivery additionally
 *  translates worker-pool staged files (files_stage) into encrypted
 *  link-file transfers during the results sweep, so cloud sessions
 *  without an inbound attachment still deliver results. */
export function hostedPiFiles(opts: {
  member: () => MemberEnrollment | undefined;
  worker: string;
  stateDir: string;
  dispatchToken: string;
  workspaceRoot: string;
}): HostedPiFiles {
  const scopesDir = join(opts.stateDir, 'scopes');
  const stageDir = join(opts.stateDir, 'stage');
  const inboxDir = join(opts.stateDir, 'inbox');
  mkdirSync(scopesDir, { recursive: true });
  mkdirSync(stageDir, { recursive: true });
  mkdirSync(inboxDir, { recursive: true });
  const mcpEntry = join(opts.stateDir, 'sage-link.mjs');
  try {
    if (!existsSync(mcpEntry) || readFileSync(mcpEntry, 'utf8') !== MCP_SOURCE) {
      writeFileSync(mcpEntry + '.tmp', MCP_SOURCE, { mode: 0o600 });
      renameSync(mcpEntry + '.tmp', mcpEntry);
    }
  } catch { /* rewritten on next boot */ }
  let workspaceRoot = '';
  // mkdir before realpath: on a fresh volume the workspaces dir does not
  // exist at gateway boot yet, and a failed realpath would permanently
  // disable send (INVALID_REQUEST) for the container's lifetime.
  try {
    mkdirSync(opts.workspaceRoot, { recursive: true });
    workspaceRoot = realpathSync(opts.workspaceRoot);
  } catch { /* send disabled */ }

  const scopeFile = (capability: string) => join(scopesDir, `scope-${capability}.json`);
  const indexFile = (sourceKey: string) => join(scopesDir, `source-${hash(sourceKey)}.json`);

  function readScope(capability: string): Scope | undefined {
    try {
      const row = JSON.parse(readFileSync(scopeFile(capability), 'utf8'));
      if (!isRecord(row) || typeof row.capability !== 'string' ||
          !Array.isArray(row.results) || !Array.isArray(row.pending)) return undefined;
      const expiresAt = typeof row.expiresAt === 'number' ? row.expiresAt : 0;
      return expiresAt * 1000 > Date.now() ? row as Scope : undefined;
    } catch { return undefined; }
  }

  function saveScope(scope: Scope): void {
    writeFileSync(scopeFile(scope.capability) + '.tmp', JSON.stringify(scope), { mode: 0o600 });
    renameSync(scopeFile(scope.capability) + '.tmp', scopeFile(scope.capability));
  }

  function scopeFor(sourceKey: string): Scope | undefined {
    try {
      const index = JSON.parse(readFileSync(indexFile(sourceKey), 'utf8'));
      return typeof index.capability === 'string' ? readScope(index.capability) : undefined;
    } catch { return undefined; }
  }

  async function callWorker(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const member = opts.member();
    if (!member) fail('MEMBER_LOGIN_REQUIRED', 403);
    await member.refresh();
    const identity = member.current();
    if (!identity) fail('MEMBER_LOGIN_REQUIRED', 403);
    return new Promise((resolvePromise, reject) => {
      const child = execFile(opts.worker, [], { timeout: 240_000, maxBuffer: 8 * 1024 * 1024 },
        (error, stdout) => {
          if (error) return reject(error);
          try {
            const reply = JSON.parse(stdout) as Record<string, unknown>;
            if (reply.ok === true && isRecord(reply.data)) resolvePromise(reply.data);
            else reject(Object.assign(
              new Error(typeof reply.code === 'string' ? reply.code : 'FILE_WORKER_FAILED'),
              { code: reply.code }));
          } catch (e) { reject(e); }
        });
      child.stdin!.end(JSON.stringify({ ...body, origin: identity.origin, bearer: identity.bearer }));
    });
  }

  function stagePath(scope: Scope, requestKey: string) {
    return join(stageDir, `result-${scope.capability}-${requestKey}`);
  }

  async function publish(scope: Scope, entry: Pending): Promise<string | undefined> {
    const staged = stagePath(scope, entry.requestKey);
    const reply = await callWorker({
      operation: 'send', source: staged, name: entry.name,
      recipientId: scope.phoneId, requestKey: entry.requestKey,
    }).catch(() => undefined);
    const transferId = reply?.id;
    if (typeof transferId !== 'string' || !ID.test(transferId) ||
        reply?.sha256 !== entry.sha256 || reply?.sizeBytes !== entry.sizeBytes) return undefined;
    if (!scope.results.some(row => row.transferId === transferId)) {
      scope.results.push({ transferId, sha256: entry.sha256,
        sizeBytes: entry.sizeBytes, requestKey: entry.requestKey });
    }
    scope.pending = scope.pending.filter(row => row.requestKey !== entry.requestKey);
    saveScope(scope);
    rmSync(staged, { force: true });
    return transferId;
  }

  async function queueResult(scope: Scope, name: string, bytes: Buffer): Promise<void> {
    const digest = hashBytes(bytes);
    const requestKey = hash(scope.sourceKey + '\n' + name + '\n' + digest);
    if (scope.results.some(row => row.requestKey === requestKey) ||
        scope.pending.some(row => row.requestKey === requestKey)) return;
    if (scope.results.length + scope.pending.length >= RESULTS_MAX) return;
    writeFileSync(stagePath(scope, requestKey), bytes, { mode: 0o600 });
    scope.pending.push({ name, requestKey, sha256: digest, sizeBytes: bytes.length });
    saveScope(scope);
    await publish(scope, scope.pending.find(row => row.requestKey === requestKey)!);
  }

  /** A scope without an inbound attachment is created on first delivery —
   *  the member's phone is resolved as the single send-target device, so
   *  attachment-free cloud sessions still receive their staged results. */
  async function ensureScope(sourceKey: string): Promise<Scope | undefined> {
    const existing = scopeFor(sourceKey);
    if (existing) return existing;
    const reply = await callWorker({ operation: 'devices' }).catch(() => undefined);
    const devices = Array.isArray(reply?.devices) ? reply.devices : [];
    const phones = devices.filter((d: unknown) => isRecord(d) && d.kind === 'phone' && typeof d.id === 'string');
    if (phones.length !== 1) return undefined;
    const scope: Scope = {
      capability: randomBytes(32).toString('hex'), sourceKey,
      signature: '', phoneId: phones[0].id as string,
      expiresAt: Math.floor(Date.now() / 1000) + SCOPE_TTL_S,
      results: [], pending: [],
    };
    saveScope(scope);
    writeFileSync(indexFile(sourceKey) + '.tmp', JSON.stringify({ capability: scope.capability }), { mode: 0o600 });
    renameSync(indexFile(sourceKey) + '.tmp', indexFile(sourceKey));
    return scope;
  }

  function dispatch(method: string, capability: string, args: Record<string, unknown>): Record<string, unknown> | Promise<Record<string, unknown>> {
    const scope = readScope(capability);
    if (!scope || !fixed(scope.capability, capability)) {
      fail('LINK_FILE_GRANT_UNAVAILABLE', 403);
    }
    if (method === 'list') {
      return scope.transferId
        ? { transferId: scope.transferId, sizeBytes: scope.sizeBytes ?? 0 }
        : { transferId: null };
    }
    if (method === 'receive') {
      if (!scope.transferId ||
          (args.transferId !== undefined && args.transferId !== scope.transferId)) {
        fail('LINK_FILE_GRANT_UNAVAILABLE', 403);
      }
      const destination = join(inboxDir, `receive-${scope.capability}.part`);
      return callWorker({ operation: 'receive', transferId: scope.transferId, destination })
        .then((reply) => {
          // The decrypted manifest carries the sender's original name — land
          // the inbox file under it so the agent sees a real filename.
          const raw = typeof reply?.name === 'string' ? reply.name.trim() : '';
          const base = raw && !/[/\\\x00-\x1f]/.test(raw) && raw !== '.' && raw !== '..'
            ? raw.slice(0, 180) : '';
          if (!base) return { path: destination };
          let target = join(inboxDir, base);
          for (let i = 1; existsSync(target); i += 1) target = join(inboxDir, `${i}-${base}`);
          try { renameSync(destination, target); return { path: target, name: base }; }
          catch { return { path: destination }; }
        });
    }
    if (method !== 'send') fail('LINK_FILE_GRANT_UNAVAILABLE', 403);
    const name = typeof args.name === 'string' && args.name && args.name.length <= 180
      && !/[/\\\x00-\x1f]/.test(args.name) ? args.name : 'result.bin';
    const path = typeof args.path === 'string' ? args.path : '';
    if (!path || !workspaceRoot) fail('INVALID_REQUEST', 400);
    let real: string;
    try { real = realpathSync(resolve(path)); } catch { fail('FILE_NOT_FOUND', 404); }
    const rel = real!.startsWith(workspaceRoot + sep) ? real!.slice(workspaceRoot.length + 1) : '';
    if (!rel || rel.startsWith('..')) fail('FILE_OUTSIDE_WORKSPACE', 403);
    let bytes: Buffer;
    try { bytes = readFileSync(real!); } catch { fail('FILE_NOT_FOUND', 404); }
    if (bytes.length === 0 || bytes.length > FILE_MAX_BYTES) fail('FILE_TOO_LARGE', 413);
    const digest = hashBytes(bytes);
    const requestKey = hash(scope.sourceKey + '\n' + name + '\n' + digest);
    const prior = scope.results.find(row => row.requestKey === requestKey);
    if (prior) return { transferId: prior.transferId };
    return queueResult(scope, name, bytes).then(() => {
      const published = scope.results.find(row => row.requestKey === requestKey);
      return published ? { transferId: published.transferId } : { publicationPending: true };
    });
  }

  const expected = Buffer.from(`Bearer ${opts.dispatchToken}`);
  const server = createServer(async (request, response) => {
    const error = (status: number, code: string) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ error: code }));
    };
    const supplied = Buffer.from(request.headers.authorization ?? '');
    if (request.method !== 'POST' || expected.length !== supplied.length ||
        !timingSafeEqual(expected, supplied)) return error(403, 'UNAUTHORIZED');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 1024 * 1024) return error(413, 'BODY_TOO_LARGE');
      chunks.push(chunk);
    }
    let body: Record<string, unknown>;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return error(400, 'INVALID_REQUEST'); }
    if (!isRecord(body) || typeof body.method !== 'string' || typeof body.key !== 'string'
        || !HEX64.test(body.key) || (body.arguments !== undefined && !isRecord(body.arguments))) {
      return error(400, 'INVALID_REQUEST');
    }
    try {
      const reply = await dispatch(body.method, body.key, (body.arguments ?? {}) as Record<string, unknown>);
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(reply));
    } catch (e) {
      const status = (e as { status?: number }).status;
      const code = (e as { code?: string }).code;
      error(typeof status === 'number' ? status : 409, typeof code === 'string' ? code : 'LINK_FILE_UNAVAILABLE');
    }
  });

  const bind: TaskFileBinding = async (attachment: FileAttachment, sourceKey: string) => {
    const existing = scopeFor(sourceKey);
    if (existing && existing.signature && !fixed(existing.signature, attachment.signature)) {
      fail('LINK_FILE_ATTACHMENT_UNAVAILABLE', 409);
    }
    const verified = await callWorker({ operation: 'taskAuthorize', attachment })
      .catch(() => fail('LINK_FILE_ATTACHMENT_UNAVAILABLE', 409));
    // An outbound-only scope minted by the results sweep adopts the inbound
    // lane here — the verified sender is the true recipient device.
    const scope: Scope = existing ?? {
      capability: randomBytes(32).toString('hex'), sourceKey,
      signature: '', phoneId: '',
      expiresAt: Math.min(attachment.expiresAt, Math.floor(Date.now() / 1000) + SCOPE_TTL_S),
      results: [], pending: [],
    };
    scope.signature = attachment.signature;
    scope.transferId = String(verified.id);
    scope.phoneId = String(verified.phoneId);
    scope.sizeBytes = Number(verified.sizeBytes);
    if (!ID.test(scope.phoneId) || !ID.test(scope.transferId) ||
        !Number.isSafeInteger(scope.sizeBytes) || scope.sizeBytes! < 0) {
      fail('LINK_FILE_ATTACHMENT_UNAVAILABLE', 409);
    }
    saveScope(scope);
    if (!existing) {
      writeFileSync(indexFile(sourceKey) + '.tmp', JSON.stringify({ capability: scope.capability }), { mode: 0o600 });
      renameSync(indexFile(sourceKey) + '.tmp', indexFile(sourceKey));
    }
    const address = server.address() as AddressInfo | null;
    if (!address?.port) fail('LINK_FILE_UNAVAILABLE', 503);
    return { id: 'xagt-files-mcp', command: process.execPath,
      args: [mcpEntry, '--bridge', `http://127.0.0.1:${address.port}`,
        opts.dispatchToken, scope.capability] };
  };
  bind.deviceId = async () => {
    const reply = await callWorker({ operation: 'device' }).catch(() => undefined);
    const device = reply?.deviceId;
    return typeof device === 'string' && ID.test(device) ? device : undefined;
  };
  bind.results = async (sourceKey: string, staged?: StagedFile[]) => {
    const scope = (staged?.length ? await ensureScope(sourceKey) : scopeFor(sourceKey)) ??
      scopeFor(sourceKey);
    if (!scope) return { files: [], pending: 0 };
    for (const file of staged ?? []) {
      if (!file || typeof file.name !== 'string' || file.name.length > 180 ||
          /[/\\\x00-\x1f]/.test(file.name) || !HEX64.test(file.sha256 ?? '') ||
          !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 1 ||
          file.sizeBytes > FILE_MAX_BYTES) continue;
      const requestKey = hash(scope.sourceKey + '\n' + file.name + '\n' + file.sha256);
      if (scope.results.some(row => row.requestKey === requestKey) ||
          scope.pending.some(row => row.requestKey === requestKey)) continue;
      const bytes = await file.read().catch(() => undefined);
      if (!bytes || hashBytes(bytes) !== file.sha256) continue;
      await queueResult(scope, file.name, bytes);
    }
    for (const entry of [...scope.pending]) await publish(scope, entry);
    return { files: scope.results, pending: scope.pending.length };
  };
  return { server, binding: bind };
}
