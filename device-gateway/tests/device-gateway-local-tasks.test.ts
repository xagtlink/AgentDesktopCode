import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { workspaceOwner } from '../src/workspace-groups.js';
import { createClientAccess } from "../src/client-access";
/**
 * LocalTaskAccess.remote() + LocalTransport conformance against a fake
 * worker-local source (node:http). Exercises the Java route table end to end:
 * identity pinning, ledger idempotency, action scoping and error-code mapping.
 */
import { afterAll, beforeAll, describe, expect, it, vi, onTestFinished } from 'vitest';
import { createServer } from 'node:http';
import { inflateRawSync } from 'node:zlib';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  GatewayError,
  permitsLaunch,
  scopeContains,
  type Device,
  type DeviceRequest,
  type Resource,
  fail,
  hash,
} from '../src/protocol';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { LocalTransport, type ConnectionRowLite } from '../src/local-transport';
import { LocalTaskAccess, type LocalAuthLike, type LocalStoreLike } from '../src/local-tasks';

const TOKEN = 'worker-bearer';
const DEVICE_TOKEN = 'device-access';
const STORE = 'conn1';
const ROOT = '/personal/v1/local-tasks';

interface Req { method: string; url: string; headers: IncomingMessage['headers']; body: unknown }

class Fixture {
  sharedEngine?: string;
  /** Per-call identity overrides: each /identity read shifts one entry. */
  identityQueue: string[] = [];
  inboxRevision?: string;
  storeId = STORE;
  manifest: Record<string, unknown> | '404' | undefined = {
    schemaVersion: 'worker-host/1',
    storeId: STORE,
    engines: [{ engineId: 'pi', engineVersion: '1.0' }],
    contracts: ['worker-local/1'],
  };
  tasks: Record<string, Record<string, unknown>> = Fixture.defaultTasks();

  private static defaultTasks(): Record<string, Record<string, unknown>> {
    return {
      'native-t1': {
        taskId: 'native-t1', engineId: 'pi', engineVersion: '1.0', projectId: 'p1',
        state: 'RUNNING', title: 'demo', quiescent: false,
        generation: 'g1', nativeSessionId: 's1', nativeTurnId: 't9', currentCommandId: 'c3',
        capabilities: { stop: true, pause: true, resume: true, steer: true, followUp: true },
        env: { SECRET: 'x' }, workspace: '/private', createdAt: 1, updatedAt: 2,
      },
    };
  }
  pendingInputs: Record<string, Record<string, unknown>[]> = {};
  outputs: Record<string, Record<string, unknown>> = {};
  launchReply: { status: number; body: unknown } = {
    status: 200, body: { taskId: 'native-new1', engineId: 'pi' },
  };
  /** Canned reply per upstream sourceKey tail (task-requests/interaction-requests). */
  recoveryReplies: Record<string, { status: number; body: unknown }> = {};
  /** Canned preflight reply per `${projectId}|${engineId}`. */
  projectRows?: unknown[];
  preflightReplies: Record<string, { status: number; body: unknown }> = {};
  artifactLists: Record<string, { status: number; body: unknown }> = {};
  artifactItems: Record<string, { status: number; body: unknown }> = {};
  /** Generic non-2xx override per `${taskId}|${subpath}` (unreadable feeds). */
  taskErrors: Record<string, { status: number; body: unknown }> = {};
  /** Canned reply per workspace upload sourceKey (native/v1/workspaces/...). */
  workspaceUploads: Record<string, { status: number; body: unknown }> = {};
  /** When true the next request's socket is destroyed (IOException analogue). */
  destroyNext = false;
  /** Drop the response after recording one POST at this task-relative path. */
  dropReplyPath: string | undefined;
  /** Hook run inside the handler per recorded request (mid-flight mutation). */
  requestHook: ((req: Req) => void) | undefined;
  requests: Req[] = [];

  posts(path: string): Req[] {
    return this.requests.filter((r) => r.method === 'POST' && r.url === path);
  }
  gets(path: string): Req[] {
    return this.requests.filter((r) => r.method === 'GET' && r.url === path);
  }

  reset(): void {
    this.identityQueue = [];
    this.inboxRevision = undefined;
    this.storeId = STORE;
    this.tasks = Fixture.defaultTasks();
    this.pendingInputs = {};
    this.outputs = {};
    this.launchReply = { status: 200, body: { taskId: 'native-new1', engineId: 'pi' } };
    this.recoveryReplies = {};
    this.preflightReplies = {};
    this.projectRows = undefined;
    this.sharedEngine = undefined;
    this.artifactLists = {};
    this.artifactItems = {};
    this.taskErrors = {};
    this.workspaceUploads = {};
    this.destroyNext = false;
    this.dropReplyPath = undefined;
    this.requestHook = undefined;
    this.requests = [];
  }

  handle(req: IncomingMessage, res: ServerResponse): void {
    const url = req.url ?? '/';
    if (this.destroyNext) {
      this.destroyNext = false;
      req.socket.destroy();
      return;
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'UNAUTHORIZED' }));
      return;
    }
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    const readBody = (fn: (body: unknown) => void): void => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        fn(raw.length === 0 ? undefined : JSON.parse(raw));
      });
    };
    const record = (body: unknown): void => {
      const entry = { method: req.method ?? '', url, headers: req.headers, body };
      this.requests.push(entry);
      this.requestHook?.(entry);
    };

    if (req.method === 'GET' && url === '/local/v1/identity') {
      record(undefined);
      send(200, { storeGuard: 'HEADER_V1', inboxRevision: this.inboxRevision, storeId: this.identityQueue.shift() ?? this.storeId });
      return;
    }
    if (req.method === 'GET' && url === '/worker-host/v1/manifest') {
      record(undefined);
      if (this.manifest === '404' || this.manifest === undefined) { send(404, { code: 'NOT_FOUND' }); return; }
      send(200, { ...this.manifest, storeId: this.storeId });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/local/v1/projects/p1/file-search?')) {
      record(undefined);
      const params = new URL(url, 'http://127.0.0.1').searchParams;
      send(200, { schemaVersion: 'workspace-file-search/1', projectId: 'p1', engineId: 'pi',
        sessionId: params.get('sessionId'), taskId: params.get('taskId'),
        paths: params.get('q') === 'bad-result' ? ['../secret'] : ['Sources/Login View.swift'] });
      return;
    }
    if (req.method === 'GET' && url === '/local/v1/projects') {
      record(undefined);
      send(200, { items: this.projectRows ?? [{ projectId: 'p1', displayName: 'One' }, { projectId: 'p2' }] });
      return;
    }
    if (req.method === 'GET' && url === '/local/v1/engines') {
      record(undefined);
      const items: unknown[] = [{ engineId: 'pi', engineVersion: '1.0' }, { engineId: 'codex' }];
      if (this.sharedEngine) {
        items.push({engineId: this.sharedEngine, capabilities: {sharedSessions: true}});
      }
      send(200, {items});
      return;
    }
    if (req.method === 'GET' && url === '/local/v1/history') {
      record(undefined);
      send(200, { schemaVersion: 'worker-local-history/1', items: [{ id: 'sess-1', title: 'demo session' }] });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/local/v1/history?')) {
      record(undefined);
      const params = new URL(url, 'http://127.0.0.1').searchParams;
      const project = params.get('projectId');
      if (params.get('limit') === '19' && !project) {
        send(200,{schemaVersion:'worker-local-history/2',items:[
          {id:'pc',engine:'claude',cwd:'C:/work'}, {id:'private',cwd:'C:/XAGT/Sessions-0123456789abcdef0123/sub'},
          {id:'phone',source:'phone'}]});
        return;
      }
      send(200, { schemaVersion: 'worker-local-history/2', items: params.get('memberHistory') === '1' ?
        [{engine:'claude',id:'s2',source:'phone',originDeviceLabel:'spoof',taskId:'foreign',
          historyOrigin:{store:'original',project:'old',task:'one'}}] : params.get('q') === 'pointerTest' ?
        [{engine:'codex-desktop',id:'s',directoryPointer:'spoof'}] : params.get('q') === 'originTest' ?
        [{engine:'claude',id:'s',source:'phone',originTaskId:'native-first',taskId:'native-latest'}] : [], pages: [{ engine: 'devin', cursor: 'next-page' }],
        ...(project ? { projectId: project } : {}),
        ...(project === 'p1' && (params.get('limit') === '100' || params.get('q') === 'originTest') ? { engineId: 'claude' } : {}) });
      return;
    }
    if (req.method === 'POST' && url === '/local/v1/history/sessions/sess-1/commands') {
      readBody(body => {
        record(body);
        const input = body as Record<string, unknown>;
        send(200, { schemaVersion: input.engine === 'grok' ? 'grok-context-compaction/1' : String(input.engine).startsWith('claude') ? 'claude-context-compaction/1' : 'codex-context-compaction/1', sessionId: 'sess-1',
          requestKey: input.requestKey, engine: input.engine, projectId: input.projectId,
          state: 'SUCCEEDED', turnId: 'compact-turn-1' });
      });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/local/v1/history/sessions/')) {
      record(undefined);
      const params = new URL(url, 'http://127.0.0.1').searchParams;
      if (/^\/local\/v1\/history\/sessions\/(s2|native-2)\?/.test(url)) {
        if (params.get('hostSession') !== '1') { send(404,{}); return; }
        send(200,{schemaVersion:'worker-vendor-transcript/1',engine:'claude',projectId:'p1',
          sessionId:url.includes('/native-2?') ? 'native-2' : 's2',items:[],historyTurn:{store:'original',project:'old',task:'one'}});
        return;
      }
      if (params.get('extensionsOnly') === '1') {
        send(200, { schemaVersion: 'worker-vendor-transcript/1', engine: 'codex-desktop', sessionId: 'sess-1',
          projectId: params.get('projectId'), extensionsOnly: true, items: ['private'], skills: ['build', '../secret'],
          servers: [{ name: 'tools', status: 'configured', secret: 'private' }, { name: 'bad', status: 'running' }] });
        return;
      }
      if (params.get('contextOnly') === '1') {
        send(200, { schemaVersion: 'worker-vendor-transcript/1', engine: 'codex-desktop', sessionId: 'sess-1',
          projectId: params.get('projectId'), contextOnly: true, contextCompaction: true, items: ['private'],
          contextUsage: { usedTokens: 100, windowTokens: 400, privateInfo: 'private' } });
        return;
      }
      if (params.has('handoffCount')) {
        send(200, { schemaVersion: 'worker-vendor-transcript/1', engine: 'codex-desktop', sessionId: 'sess-1',
          projectId: params.get('projectId'), handoff: { preview: 'visible', privateInfo: 'hidden',
            sizeBytes: 2, index: 0, dataBase64: 'YWI=', sha256: params.has('handoffFormat') ? hash('ab') : 'a'.repeat(64),
            format: params.get('handoffFormat') } });
        return;
      }
      if (params.get('display') === 'control') {
        const turnId = params.get('reviewTurn'), ref = params.get('imageRef');
        send(200, { schemaVersion: 'worker-vendor-transcript/1', engine: 'codex-desktop', sessionId: 'sess-1',
          projectId: params.get('projectId'), projection: 'codex-desktop-timeline/1', items: [],
          ...(params.has('textRef') ? {textPart: {ref: params.get('textRef')}} : {}),
          ...(turnId ? { review: { turnId } } : {}), ...(ref ? { image: { ref, index: 0,
            ...(params.has('imageVariant') && ref !== 'e'.repeat(64)
              ? { variant: 'thumbnail', sourceSHA256: 'a'.repeat(64), hasMore: false } : {}) } } : {}) });
        return;
      }
      if (this.sharedEngine && params.get('engine') === this.sharedEngine && params.get('projectId')) {
        send(200, {schemaVersion: 'worker-vendor-transcript/1', engine: this.sharedEngine,
          projectId: params.get('projectId'), sessionId: 'sess-1', items: []});
        return;
      }
      send(200, { schemaVersion: 'worker-vendor-transcript/1', engine: 'devin', sessionId: 'sess-1', items: [] });
      return;
    }
    if (url === '/local/v1/history/questions' || (req.method === 'GET' && url.startsWith('/local/v1/history/questions?'))) {
      if (req.method === 'GET') {
        record(undefined);
        send(200, { schemaVersion: 'worker-local-questions/1', items: [{ sessionId: 'sess-1', questionId: 'q-1', state: 'SUCCEEDED' }] });
        return;
      }
      if (req.method === 'POST') {
        readBody((body) => {
          record(body);
          send(200, { requestKey: (body as Record<string, unknown>)?.requestKey, operation: 'SESSION_QUESTION', state: 'SUCCEEDED', result: { questionId: 'q-1' } });
        });
        return;
      }
    }
    if (req.method === 'GET' && url.startsWith('/local/v1/history/questions/')) {
      record(undefined);
      send(200, { questionId: url.substring('/local/v1/history/questions/'.length), state: 'SUCCEEDED' });
      return;
    }
    if (req.method === 'POST' && url === '/local/v1/task-preflights') {
      readBody((body) => {
        record(body);
        const input = body as Record<string, unknown>;
        const reply = this.preflightReplies[`${input.projectId}|${input.engineId}`];
        if (reply !== undefined) { send(reply.status, reply.body); return; }
        send(200, { projectId: 'p1', engineId: 'pi', optionsRevision: 'r1' });
      });
      return;
    }
    if (req.method === 'POST' && url === '/local/v1/branch-context') {
      readBody((body) => {
        record(body);
        send(200, { schemaVersion: 'branch-context/1', ...(body as Record<string, unknown>), excerpt: 'source excerpt' });
      });
      return;
    }
    if (req.method === 'POST' && (url === '/local/v1/tasks' || url === '/local/v1/branch-tasks')) {
      readBody((body) => { record(body); send(this.launchReply.status, this.launchReply.body); });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/local/v1/task-requests/')) {
      record(undefined);
      const reply = this.recoveryReplies[url.substring('/local/v1/task-requests/'.length)];
      if (reply !== undefined) { send(reply.status, reply.body); return; }
      send(404, { code: 'NOT_FOUND' });
      return;
    }
    if (url.startsWith('/local/v1/tasks/native-fail')) {
      if (req.method === 'POST') readBody((body) => { record(body); send(422, { code: 'CUSTOM_CODE' }); });
      else { record(undefined); send(422, { code: 'CUSTOM_CODE' }); }
      return;
    }
    const taskMatch = /^\/local\/v1\/tasks\/([^/?]+)(.*)$/.exec(url);
    if (taskMatch) {
      const taskId = taskMatch[1]!;
      const rest = taskMatch[2]!;
      if (rest.startsWith('/uploads')) {
        const reply = (body: unknown) => {
          record(body);
          const b = body as Record<string,unknown> | undefined;
          const principal = b?.principal ?? new URL('http://fixture'+url).searchParams.get('principal');
          send(200,{schemaVersion:'mac-material-upload/1',taskId,storeId:STORE,principal,uploadId:'upload-'+ 'a'.repeat(64),state:'UPLOADING'});
        };
        if (req.method === 'POST') readBody(reply); else reply(undefined);
        return;
      }
      const task = this.tasks[taskId] ?? {
        taskId, engineId: 'pi', engineVersion: '1.0', projectId: 'p1', state: 'RUNNING',
        capabilities: { stop: true, pause: true, resume: true, steer: true, followUp: true },
      };
      const override = this.taskErrors[`${taskId}|${rest}`];
      if (override !== undefined) {
        record(undefined);
        send(override.status, override.body);
        return;
      }
      if (req.method === 'GET' && (rest === '' || rest.startsWith('?'))) {
        record(undefined);
        send(200, task);
        return;
      }
      if (req.method === 'GET' && rest === '/input-requests') {
        record(undefined);
        send(200, { items: this.pendingInputs[taskId] ?? [] });
        return;
      }
      if (req.method === 'GET' && rest === '/output') {
        record(undefined);
        send(200, this.outputs[taskId] ?? { text: '' });
        return;
      }
      if (req.method === 'GET' && rest === '/events') {
        record(undefined);
        send(200, { items: [{ kind: 'note', createdAt: 1 }] });
        return;
      }
      if (req.method === 'GET' && rest === '/artifacts') {
        record(undefined);
        const reply = this.artifactLists[taskId];
        if (reply !== undefined) { send(reply.status, reply.body); return; }
        send(200, { items: [] });
        return;
      }
      if (req.method === 'GET' && rest.startsWith('/artifacts/')) {
        record(undefined);
        const reply = this.artifactItems[`${taskId}|${rest.substring('/artifacts/'.length)}`];
        if (reply !== undefined) { send(reply.status, reply.body); return; }
        send(404, { code: 'NOT_FOUND' });
        return;
      }
      if (req.method === 'GET' && rest === '/graphics/observations') {
        record(undefined);
        send(200, {
          bounded: false, coverage: 'current',
          items: [{ taskId, actionId: 'g1', outcome: 'DONE', elements: [{ identifier: 'btn-1', role: 'button', secret: 'x' }] }],
        });
        return;
      }
      if (req.method === 'GET' && rest.startsWith('/interaction-requests/')) {
        record(undefined);
        const reply = this.recoveryReplies[rest.substring('/interaction-requests/'.length)];
        if (reply !== undefined) { send(reply.status, reply.body); return; }
        send(404, { code: 'NOT_FOUND' });
        return;
      }
      if (req.method === 'GET' && rest === '/messages') {
        record(undefined);
        send(200, { items: [{ seq: 1, role: 'assistant', text: 'hi' }] });
        return;
      }
      if (req.method === 'POST') {
        readBody((body) => {
          record(body);
          if (this.dropReplyPath === rest) {
            this.dropReplyPath = undefined;
            req.socket.destroy();
            return;
          }
          if (rest === '/commands') { send(200, { state: 'ACCEPTED' }); return; }
          if (rest === '/messages') { send(200, { state: 'SENT' }); return; }
          if (rest === '/auxiliary-sessions') { send(202, { auxSessionId:'aux-one' }); return; }
          if (rest === '/questions') { send(200, { state: 'ACCEPTED' }); return; }
          if (rest.startsWith('/input-requests/') && rest.endsWith('/responses')) {
            send(200, { accepted: true });
            return;
          }
          if (rest.startsWith('/graphics/')) {
            const input = body as Record<string, unknown>;
            send(200, {
              requestKey: input.requestKey, taskId, state: 'OBSERVED', actionId: 'act-1',
              operation: rest.substring('/graphics/'.length).toUpperCase(),
              outcome: 'DONE', reasonCode: '', targetGuard: input.guard,
            });
            return;
          }
          send(404, { code: 'NOT_FOUND' });
        });
        return;
      }
    }
    const matMatch = /^\/local\/v1\/material-uploads(\/[^/?]+)?(\/chunks\/[^/?]+|\/seal|\/cancel)?$/.exec(url);
    if (matMatch) {
      const replyFor = (body: unknown): { status: number; body: unknown } => {
        const b = body as Record<string, unknown> | undefined;
        const key = matMatch[1] !== undefined ? matMatch[1].substring(1) : (b?.uploadKey as string | undefined) ?? 'mat-unknown';
        const tail = matMatch[2] ?? '';
        const name = (b?.name as string | undefined) ?? 'notes.md';
        const sizeBytes = (b?.sizeBytes as number | undefined) ?? 4;
        const sha256 = (b?.sha256 as string | undefined) ?? 'a'.repeat(64);
        const initial = this.posts('/local/v1/material-uploads')
          .map(r => r.body as Record<string, unknown>).find(r => r.uploadKey === key && r.name === 'session.zip');
        if (initial) {
          const ready = tail === '/seal';
          return { status: 200, body: { ...initial, schemaVersion: 'material-upload/1', nextOffset: tail ? 2 : 0,
            state: ready ? 'SEALED' : 'OPEN', ...(ready ? {materialRef: 'material://' + key, handoffReady: true} : {}) } };
        }
        if (tail === '/cancel') {
          return { status: 200, body: { schemaVersion: 'material-upload/1', uploadKey: key, name, sizeBytes, sha256, nextOffset: 0, state: 'CANCELLED' } };
        }
        const sealed = { schemaVersion: 'material-upload/1', uploadKey: key, name, sizeBytes, sha256, nextOffset: sizeBytes, state: 'SEALED', materialRef: `material://${key}` };
        if (req.method === 'GET' || tail === '/seal') return { status: 200, body: sealed };
        return { status: 200, body: { ...sealed, nextOffset: 0, state: 'OPEN' } };
      };
      if (req.method === 'POST') {
        readBody((body) => { record(body); const reply = replyFor(body); send(reply.status, reply.body); });
      } else {
        record(undefined); const reply = replyFor(undefined); send(reply.status, reply.body);
      }
      return;
    }
    const uploadMatch = /^\/local\/v1\/native\/v1\/workspaces\/([^/]+)\/uploads\/([^/?]+)(.*)$/.exec(url);
    if (uploadMatch) {
      const project = uploadMatch[1]!;
      const sourceKey = uploadMatch[2]!;
      const rest = uploadMatch[3]!;
      const canned = this.workspaceUploads[sourceKey];
      const replyFor = (body: unknown): { status: number; body: unknown } => {
        if (canned !== undefined) return canned;
        const b = body as Record<string, unknown> | undefined;
        const name = (b?.name as string | undefined) ?? 'notes.md';
        const sizeBytes = (b?.sizeBytes as number | undefined) ?? 4;
        const sha256 = (b?.sha256 as string | undefined) ?? 'a'.repeat(64);
        const sealed = {
          schemaVersion: 'mac-material-upload/1', uploadKey: sourceKey, workspaceRef: project,
          name, sizeBytes, sha256, nextOffset: sizeBytes, state: 'SEALED',
        };
        if (req.method === 'GET' || rest === '/seal') return { status: 200, body: sealed };
        return { status: 200, body: { ...sealed, nextOffset: 0, state: 'OPEN' } };
      };
      if (req.method === 'POST') {
        readBody((body) => { record(body); const reply = replyFor(body); send(reply.status, reply.body); });
      } else {
        record(undefined); const reply = replyFor(undefined); send(reply.status, reply.body);
      }
      return;
    }
    const termMatch = /^\/local\/v1\/terminals(\/([^/?]+)(\/(events|input|close))?)?(\?.*)?$/.exec(url);
    if (termMatch) {
      const sub = termMatch[4] ?? '';
      const reply = req.method === 'POST' && !termMatch[1]
        ? { terminalId: 'term-fx1', shell: 'cmd', cwd: '/w', createdAt: 't' }
        : sub === 'events' ? { items: [{ seq: 1, at: 't', data: 'out' }], alive: true }
        : sub === 'input' ? { accepted: true }
        : sub === 'close' ? { closed: true }
        : { items: [{ terminalId: 'term-fx1', shell: 'cmd', alive: true }] };
      if (req.method === 'POST') readBody((body) => { record(body); send(200, reply); });
      else { record(undefined); send(200, reply); }
      return;
    }
    send(404, { code: 'NOT_FOUND' });
  }
}

let server: Server;
let baseUrl: string;
const fx = new Fixture();
let server2: Server;
let baseUrl2: string;
const fx2 = new Fixture();
const PI = 'store-pi';

beforeAll(async () => {
  server = createServer((req, res) => fx.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server2 = createServer((req, res) => fx2.handle(req, res));
  await new Promise<void>((resolve) => server2.listen(0, '127.0.0.1', resolve));
  baseUrl2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => server2.close(() => resolve()));
});

// ---- fakes ----------------------------------------------------------------

/** In-memory LocalStoreLike — generic kind→payload map. */
class Store implements LocalStoreLike {
  map = new Map<string, unknown>();
  get<T>(kind: string, key: string): T | undefined {
    return this.map.get(`${kind}|${key}`) as T | undefined;
  }
  put(kind: string, key: string, value: unknown): void {
    this.map.set(`${kind}|${key}`, value);
  }
  list<T>(kind: string): T[] {
    return [...this.map.entries()]
      .filter(([k]) => k.startsWith(`${kind}|`))
      .map(([, v]) => v as T);
  }
  /** Java synchronized(auth) critical section — synchronous pass-through. */
  transaction<T>(fn: () => T): T {
    return fn();
  }
  launches(): DeviceRequest[] {
    return this.list<DeviceRequest>('local-launch');
  }
}

/**
 * Mirrors the production LocalAuthLike adapter in gateway-main.ts — token auth
 * plus Java's scope/action checks and the grant-revision CAS on launch.
 */
class Auth implements LocalAuthLike {
  constructor(readonly devices: Map<string, Device>) {}
  private active(deviceId: string): Device {
    const device = this.devices.get(deviceId);
    if (!device) fail('DEVICE_NOT_FOUND', 404);
    if (device.state !== 'ACTIVE') fail('DEVICE_REVOKED', 401);
    const now = Date.now();
    if (device.absoluteExpiry <= now || device.idleExpiry <= now) fail('DEVICE_EXPIRED', 401);
    return device;
  }
  private allows(device: Device, action: string): boolean {
    const actions = device.actions ?? [];
    return actions.includes(action) && (action !== 'GRAPHICS_ACT' || actions.includes('CONTROL'));
  }
  private check(device: Device, backend: string, taskId: string, action: string): void {
    if (!this.allows(device, action)
        || !scopeContains(device, 'WORKER_LOCAL', backend, taskId)) {
      fail('DEVICE_SCOPE_DENIED', 403);
    }
  }
  /** Optional hook fired after each authenticate() (revision-drift tests). */
  onAuthenticate: (() => void) | undefined;
  authenticate(token: string): Device {
    if (token !== DEVICE_TOKEN) fail('ACCESS_UNAUTHORIZED', 401);
    const device = this.active('dev1');
    this.onAuthenticate?.();
    return device;
  }
  authorizeLaunch(token: string, backend: string, projectId: string, engineId: string): Device {
    const device = this.authenticate(token);
    if (!(device.actions ?? []).includes('LAUNCH')
        || !permitsLaunch(device, backend, projectId, engineId)) {
      fail('DEVICE_SCOPE_DENIED', 403);
    }
    return device;
  }
  authorizeLocal(token: string, backend: string, taskId: string, action: string): Device {
    const device = this.authenticate(token);
    this.check(device, backend, taskId, action);
    return device;
  }
  authorizeLocalDevice(deviceId: string, backend: string, taskId: string, action: string): Device {
    const device = this.active(deviceId);
    this.check(device, backend, taskId, action);
    return device;
  }
  appendLaunchedTask(
    deviceId: string, expectedRevision: number,
    backend: string, projectId: string, engineId: string, taskId: string,
  ): void {
    const device = this.active(deviceId);
    if (scopeContains(device, 'WORKER_LOCAL', backend, taskId)) return;
    if (device.revision !== expectedRevision
        || !(device.actions ?? []).includes('LAUNCH')
        || !permitsLaunch(device, backend, projectId, engineId)) {
      fail('GRANT_REVISION_CONFLICT', 409);
    }
    device.resources = [...(device.resources ?? []), { kind: 'WORKER_LOCAL', backendStoreId: backend, taskId }];
    device.revision += 1;
  }
  ownerStatus(): Record<string, unknown> {
    return { enabled: true, personalHostId: 'host1', storeId: 'host-store', origin: null };
  }
  activeDevice(deviceId: string): Device {
    return this.active(deviceId);
  }
}

function makeDevice(): Device {
  return {
    id: 'dev1',
    state: 'ACTIVE',
    scopeVersion: 1,
    revision: 7,
    accessExpiry: Date.now() + 3_600_000,
    absoluteExpiry: Date.now() + 3_600_000,
    idleExpiry: Date.now() + 3_600_000,
    recoverUntil: 0,
    spentRefresh: [],
    actions: ['OBSERVE', 'CONTROL', 'INTERACT', 'APPROVE', 'LAUNCH'],
    resources: [{ kind: 'WORKER_LOCAL', backendStoreId: STORE, taskId: 'native-t1' }],
    launchScopes: [{ backendStoreId: STORE, projectId: 'p1', engineId: 'pi' }],
  };
}

function harness(binding?: ConstructorParameters<typeof LocalTaskAccess>[3], connectionId = STORE, cloudCheckout = false) {
  fx.reset();
  const devices = new Map<string, Device>([['dev1', makeDevice()]]);
  const auth = new Auth(devices);
  const store = new Store();
  const registry = {
    getConnection(id: string): ConnectionRowLite | undefined {
      return id === connectionId
        ? { connectionId, kind: 'worker-local', baseUrl, tokenRef: 'tok1' }
        : undefined;
    },
    listConnections(): ConnectionRowLite[] {
      return [{ connectionId, kind: 'worker-local', baseUrl, tokenRef: 'tok1' }];
    },
  };
  const transport = new LocalTransport(registry, (ref) => (ref === 'tok1' ? TOKEN : undefined));
  const access = new LocalTaskAccess(auth, transport, store, binding, undefined, cloudCheckout);
  return { devices, store, transport, access, auth };
}

const remote = (
  access: LocalTaskAccess, method: string, path: string,
  body: unknown = null, key: string | null = null, query: string | null = null,
) => access.remote(DEVICE_TOKEN, method, path, body, key, query);

async function codeOf(promise: Promise<unknown>): Promise<{ code: string; status: number }> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(GatewayError);
    const e = error as GatewayError;
    return { code: e.code, status: e.httpStatus };
  }
  throw new Error('expected GatewayError');
}

describe('workspace file search', () => {
  it('binds the project, engine and optional task before returning only relative paths', async () => {
    const { access } = harness();
    const path = ROOT + '/' + STORE + '/projects/p1/file-search';
    const search = (q: string) => remote(access, 'GET', path, null, null, q);
    expect((await search('engine=pi&q=Login&taskId=native-t1')).body).toMatchObject({ paths: ['Sources/Login View.swift'] });
    expect((await codeOf(search('engine=codex&q=Login'))).status).toBe(403);
    expect((await codeOf(search('engine=pi&q=Login&taskId=unknown'))).status).toBe(403);
    expect((await codeOf(search('engine=pi&q=Login&cwd=other'))).status).toBe(400);
    expect((await codeOf(search('engine=pi&q=bad-result'))).code).toBe('LOCAL_BINDING_MISMATCH');
  });
});
describe('Sage Link task file', () => {
  const base = { requestKey: 'link-task-1', projectId: 'p1', engineId: 'sage-pi',
    optionsRevision: 'r1', instruction: 'Return a summary' };
  const attachment = { transferID: 'a'.repeat(32), requestID: base.requestKey, projectID: base.projectId,
    signature: Buffer.alloc(64).toString('base64'), expiresAt: 2_000_000_000 };

  it('offers only authorized standalone Pi roots and rechecks the grant after discovery', async () => {
    const {access, devices} = harness();
    const d = devices.get('dev1')!;
    const scope = {backendStoreId: STORE, projectId: 'p1', engineId: 'sage-pi'};
    d.launchScopes = [scope, {...scope, projectId: 'p2'}, {...scope, projectId: 'p3', engineId: 'claude'},
      {...scope, projectId: 'p4', backendStoreId: 'elsewhere'}, {...scope, projectId: 'p5'}];
    const root = process.cwd();
    const lib = root + '/lib';
    fx.projectRows = [{projectId:'p1',path:root}, {projectId:'p2',path:lib,extra:'private'},
      {projectId:'p3',path:root+'/other'}, {projectId:'p4',path:root+'/unauthorized'},
      {projectId:'p5',path:'relative'}, {projectId:'p6',path:root+'/hidden'}];
    const fields = {projectId: 'p1', engineId: 'sage-pi'};
    fx.preflightReplies['p1|sage-pi'] = {status:200,body:{...fields, sageTaskInputs:1, multiWorkspace:true,
      workspaceRoot:root, workspaceChoices:[{path:'/unverified'}]}};
    const read = () => remote(access,'POST',ROOT+'/'+STORE+'/task-preflights',fields);
    expect(((await read()).body as {workspaceChoices?:unknown}).workspaceChoices).toEqual([{...scope,projectId:'p2',path:lib}]);
    fx.requestHook = req => { if (req.url === '/local/v1/projects') d.revision++; };
    expect((await codeOf(read())).code).toBe('GRANT_REVISION_CONFLICT');
    d.launchScopes = [scope];
    expect(((await read()).body as {workspaceChoices?:unknown}).workspaceChoices).toBeUndefined();
  });

  it('forwards Pi policy and a revision only for a bound local launch', async () => {
    const {access,devices}=harness();
    devices.get('dev1')!.launchScopes=[{backendStoreId:STORE,projectId:'p1',engineId:'sage-pi'}];
    fx.preflightReplies['p1|sage-pi']={status:200,body:{projectId:'p1',engineId:'sage-pi',optionsRevision:'r1',sageTaskInputs:1}};
    const root = `/personal/v1/local-tasks/${STORE}`;
    const fields={projectId:'p1',engineId:'sage-pi',policyPresetId:'read-only'};
    const pf=await remote(access,'POST',root+'/task-preflights',fields);
    expect(pf.body).toMatchObject({sageTaskOptionsVersion:1});
    expect(fx.posts('/local/v1/task-preflights')[0].body).toMatchObject(fields);
    fx.launchReply={status:200,body:{taskId:'native-new1',engineId:'sage-pi'}};
    const body={...base,...fields,workingRevision:'a'.repeat(64)};
    await remote(access,'POST',root+'/tasks',body,body.requestKey);
    expect(fx.posts('/local/v1/tasks')[0].body).toMatchObject({...fields,workingRevision:body.workingRevision});
    for(const invalid of [{engineId:'claude'}, {policyPresetId:'open'},{workingRevision:'bad'}]){
      const rejected=await codeOf(remote(access,'POST',root+'/tasks',{...body,...invalid},body.requestKey));
      expect(rejected.status).toBe(400);
    }
    devices.get('dev1')!.actions=['OBSERVE','LAUNCH','INTERACT','CONTROL'];
    const denied = {...body,requestKey:'working-without-approval'};
    expect((await codeOf(remote(access,'POST',root+'/tasks',denied,denied.requestKey))).status).toBe(403);
    const wrongTarget={requestKey:'image-begin',uploadKey:'image',target:{projectId:'p2',engineId:'sage-pi'},
      name:'screen.png',mediaType:'image/png',sizeBytes:100,sha256:'0'.repeat(64)};
    expect((await codeOf(remote(access,'POST',root+'/projects/p1/material-uploads',wrongTarget,wrongTarget.requestKey))).status).toBe(409);
    expect(fx.posts('/local/v1/tasks')).toHaveLength(1);
  });

  it('reports the actual file device only while the Mac broker is available', async () => {
    let fileDevice: string | undefined = 'test-sage-link-file-device';
    const binding = Object.assign(async () => {
      throw new Error('preflight must not authorize a transfer');
    }, { deviceId: async () => fileDevice });
    const { access, devices } = harness(binding);
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'sage-pi' }];
    fx.preflightReplies['p1|sage-pi'] = {
      status: 200, body: { projectId: 'p1', engineId: 'sage-pi', optionsRevision: 'r1' },
    };
    const preflight = () => remote(access, 'POST', `/personal/v1/local-tasks/${STORE}/task-preflights`,
      { projectId: 'p1', engineId: 'sage-pi' });
    expect((await preflight()).body).toMatchObject({
      sageLinkFiles: true, sageLinkFileDeviceId: 'test-sage-link-file-device',
    });
    fileDevice = undefined;
    expect((await preflight()).body).not.toHaveProperty('sageLinkFileDeviceId');
    expect(fx.posts('/local/v1/tasks')).toHaveLength(0);
  });

  it.each([true, false])('preserves the checkout ID while namespacing hosted launches (%s)', async enabled => {
    const { access, devices } = harness(undefined, STORE, enabled);
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'sage-pi' }];
    fx.launchReply = { status: 200, body: { taskId: 'native-new1', engineId: 'sage-pi' } };
    const key = '38f6dba9-436d-40fb-9ec3-7e259290ca91';
    const path = `/personal/v1/local-tasks/${STORE}/tasks`;
    const body = { ...base, requestKey: key };
    await remote(access, 'POST', path, body, key);
    await remote(access, 'POST', path, body, key);
    const posts = fx.posts('/local/v1/tasks');
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ requestKey: expect.stringMatching(/^mobile-[a-f0-9]{64}$/) });
    if (enabled) expect(posts[0].body).toHaveProperty('cloudDevOperation', key);
    else expect(posts[0].body).not.toHaveProperty('cloudDevOperation');
  });

  it('dispatches only the local MCP binding and reuses the launch receipt', async () => {
    let admissions = 0;
    const binding = { id: 'xagt-files-mcp', command: '/local/mcp', args: ['--bridge', '/local/socket', 'task-only'] };
    const { access, devices } = harness(async (file, sourceKey) => {
      expect(file).toEqual(attachment);
      expect(sourceKey).toMatch(/^mobile-[a-f0-9]{64}$/);
      admissions++;
      return binding;
    });
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'sage-pi' }];
    fx.launchReply = { status: 200, body: { taskId: 'native-new1', engineId: 'sage-pi' } };
    const path = `/personal/v1/local-tasks/${STORE}/tasks`;
    const body = { ...base, linkFile: attachment };
    const first = await remote(access, 'POST', path, body, base.requestKey);
    const posted = fx.posts('/local/v1/tasks').at(-1)!.body as Record<string, unknown>;
    expect(posted.mcpServers).toEqual([binding]);
    expect(posted).not.toHaveProperty('linkFile');
    expect(first.body).not.toHaveProperty('mcpServers');
    await remote(access, 'POST', path, body, base.requestKey);
    expect(admissions).toBe(1);
    expect(fx.posts('/local/v1/tasks')).toHaveLength(1);
    expect(await codeOf(remote(access, 'POST', path, { ...body, linkFile: { ...attachment, transferID: 'other' } }, base.requestKey)))
      .toEqual({ code: 'IDEMPOTENCY_PAYLOAD_MISMATCH', status: 409 });
  });

  it('records a definitive rejection when Mac declines the attachment', async () => {
    const { access, devices } = harness(async () => {
      throw new GatewayError('LINK_FILE_ATTACHMENT_UNAVAILABLE', 409);
    });
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'sage-pi' }];
    const path = `/personal/v1/local-tasks/${STORE}`;
    const result = await remote(access, 'POST', path + '/tasks', { ...base, linkFile: attachment }, base.requestKey);
    expect(result.body).toMatchObject({ state: 'REJECTED', code: 'LINK_FILE_ATTACHMENT_UNAVAILABLE' });
    const lookup = await remote(access, 'GET', path + '/task-requests/' + base.requestKey);
    expect(lookup.body).toEqual(result.body);
    expect(fx.posts('/local/v1/tasks')).toHaveLength(0);
  });

  it('rejects raw MCP configuration and mismatched attachment bindings before dispatch', async () => {
    const { access, devices } = harness(async () => { throw new Error('must not authorize'); });
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'sage-pi' }];
    const path = `/personal/v1/local-tasks/${STORE}/tasks`;
    for (const body of [{ ...base, mcpServers: [] }, { ...base, linkFile: { ...attachment, requestID: 'other' } }]) {
      expect(await codeOf(remote(access, 'POST', path, body, base.requestKey)))
        .toEqual({ code: 'INVALID_REQUEST', status: 400 });
    }
    expect(fx.posts('/local/v1/tasks')).toHaveLength(0);
  });
});

const inputBody = (extra: Record<string, unknown>): Record<string, unknown> => ({
  generation: 'g1', nativeSessionId: 's1', nativeTurnId: 't9', targetCommandId: 'c3',
  ...extra,
});

// ---- LocalTransport ---------------------------------------------------------

describe('LocalTransport', () => {
  it('sends bearer + store guard + idempotency headers', async () => {
    const { transport } = harness();
    const out = await transport.raw(STORE, 'POST', '/tasks/native-t1/commands', { intent: 'STOP' }, 'k-9', STORE);
    expect(out.status).toBe(200);
    const post = fx.posts('/local/v1/tasks/native-t1/commands').at(-1)!;
    expect(post.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(post.headers['x-worker-local-store']).toBe(STORE);
    expect(post.headers['idempotency-key']).toBe('k-9');
  });

  it('fails missing / wrong-kind / non-loopback / missing-token connections', async () => {
    const rows: ConnectionRowLite[] = [
      { connectionId: STORE, kind: 'worker-local', baseUrl, tokenRef: 'tok1' },
      { connectionId: 'cloud', kind: 'acs', baseUrl, tokenRef: 'tok1' },
      { connectionId: 'remote', kind: 'worker-local', baseUrl: 'http://192.168.1.5:9', tokenRef: 'tok1' },
      { connectionId: 'notoken', kind: 'worker-local', baseUrl, tokenRef: 'missing' },
    ];
    const transport = new LocalTransport(
      { getConnection: (id) => rows.find((r) => r.connectionId === id), listConnections: () => rows },
      (ref) => (ref === 'tok1' ? TOKEN : undefined));
    expect(await codeOf(transport.raw('gone', 'GET', '/identity'))).toEqual({ code: 'LOCAL_SOURCE_UNAVAILABLE', status: 503 });
    expect(await codeOf(transport.raw('cloud', 'GET', '/identity'))).toEqual({ code: 'LOCAL_SOURCE_UNAVAILABLE', status: 503 });
    expect(await codeOf(transport.raw('remote', 'GET', '/identity'))).toEqual({ code: 'LOCAL_SOURCE_UNAVAILABLE', status: 503 });
    expect(await codeOf(transport.raw('notoken', 'GET', '/identity'))).toEqual({ code: 'LOCAL_UPSTREAM_AUTH_MISSING', status: 503 });
  });
});

// ---- catalog / options ------------------------------------------------------

describe('LocalTaskAccess catalog', () => {
  it('GET root returns granted resources and launch scopes', async () => {
    const { access } = harness();
    const out = await remote(access, 'GET', ROOT);
    expect(out.status).toBe(200);
    const body = out.body as Record<string, unknown>;
    expect(body.schemaVersion).toBe('personal-local-access/1');
    expect(body.resources).toEqual([
      { kind: 'WORKER_LOCAL', backendStoreId: STORE, taskId: 'native-t1' },
    ]);
    expect(body.launchScopes).toEqual([
      { backendStoreId: STORE, projectId: 'p1', engineId: 'pi' },
    ]);
  });

  it('GET options trims the owner catalog to granted launch scopes', async () => {
    const { access } = harness();
    const out = await remote(access, 'GET', `${ROOT}/${STORE}/options`);
    expect(out.status).toBe(200);
    const body = out.body as Record<string, unknown>;
    expect(body.backendStoreId).toBe(STORE);
    expect(body.projects).toEqual([{ projectId: 'p1', displayName: 'One' }]);
    expect((body.engines as unknown[]).length).toBe(1);
  });

  it('GET options denies without LAUNCH', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.actions = ['OBSERVE'];
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/options`)))
      .toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
  });
});

// ---- session history + session questions -------------------------------------

describe('LocalTaskAccess session history', () => {
  it('binds peer controls only to an observed shared turn and leaves files and approvals private', async () => {
    const {access,devices,store} = harness();
    const reader = devices.get('dev1')!;
    reader.ownerPhone = true;
    reader.resources = [];
    const owner = {...makeDevice(),id:'dev2',ownerPhone:true};
    devices.set(owner.id,owner);
    for (const d of [reader,owner]) access.attestHistory(d.id,'member');
    store.put('local-launch','turn',{backendStoreId:STORE,projectId:'p1',engineId:'pi',
      deviceId:owner.id,taskId:'native-t1',operation:'LAUNCH',state:'OBSERVED',wire:{sharedSession:true}});
    const path = ROOT+'/'+STORE+'/tasks/native-t1';
    const get = (tail='',member='member') => access.remote(DEVICE_TOKEN,'GET',path+tail,null,null,null,member);
    expect((await get()).body).toMatchObject({memberTurn:true,taskId:'native-t1',capabilities:{stop:true}});
    for (const tail of ['/files','/input-requests','/messages']) await expect(get(tail)).rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
    await expect(get('','other')).rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
    const key = 'peer-stop';
    const stop = () => access.remote(DEVICE_TOKEN,'POST',path+'/commands',inputBody({requestKey:key,intent:'STOP'}),key,null,'member');
    expect((await stop()).body).toMatchObject({operation:'STOP',state:'OBSERVED'});
    expect((await stop()).body).toMatchObject({operation:'STOP',state:'OBSERVED'});
    expect(fx.posts('/local/v1/tasks/native-t1/commands')).toHaveLength(1);
    expect(reader.resources).toEqual([]);
    owner.ownerPhone = false;
    await expect(get()).rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
  });

  it('recovers a legacy private session from the exact task grant but never from a folder alone', async () => {
    const { access, devices, store, auth } = harness();
    const scope = {backendStoreId:'original',projectId:'old',engineId:'claude'};
    const d = devices.get('dev1')!;
    d.actions = ['OBSERVE','LAUNCH'];
    d.launchScopes = [{...scope,backendStoreId:STORE,projectId:'p1'}];
    const group = (projectId:string) => [{group:'system-default',targets:[{engineId:'claude',projectId}]}];
    workspaceOwner(auth,{catalogs:{dev1:group('p1'),dev2:group('old')}});
    const origin = {...makeDevice(),id:'dev2',label:'First',launchScopes:[scope]};
    store.put('device','dev2',origin);
    access.attestHistory('dev1','member');
    access.attestHistory('dev2','member');
    const read = async () => (await access.remote(DEVICE_TOKEN,'GET',ROOT+'/'+STORE+'/history',
      null,null,'projectId=p1&engine=claude&limit=20&q=originTest','member')).body;
    expect(await read()).toMatchObject({items:[]});
    store.put('device','dev2',{...origin,resources:[{kind:'WORKER_LOCAL',backendStoreId:'original',taskId:'one'}]});
    expect(await read()).toMatchObject({items:[{id:'s2',originDeviceLabel:'First'}]});
  });

  it('shares observed phone history across directories only for attested owners, without a task grant', async () => {
    const { access, devices, store, auth } = harness();
    const d = devices.get('dev1')!;
    d.actions = ['OBSERVE','LAUNCH','CONTROL','INTERACT'];
    d.launchScopes = [{backendStoreId:STORE,projectId:'p1',engineId:'claude'}];
    workspaceOwner(auth,{catalogs:{
      dev1:[{group:'system-default',targets:[{engineId:'claude',projectId:'p1'}]}],
      dev2:[{group:'work',name:'Example',targets:[{engineId:'claude',projectId:'old',workspaceName:'Folder'}]}],
    }});
    store.put('device','dev2',{label:'Original'});
    store.put('local-launch','one',{backendStoreId:'original',projectId:'old',engineId:'claude',
      deviceId:'dev2',taskId:'one',operation:'LAUNCH',state:'OBSERVED'});
    const read = async () => (await access.remote(DEVICE_TOKEN,'GET',ROOT+'/'+STORE+'/history',
      null,null,'projectId=p1&engine=claude&limit=20&q=originTest','member')).body;
    access.attestHistory('dev1','member');
    access.attestHistory('other','another');
    expect(await read()).toMatchObject({items:[]});
    access.attestHistory('dev2','member');
    expect(await read()).toMatchObject({items:[{id:'s2',memberHistory:true,originDeviceLabel:'Original',
      originProjectName:'Example',originWorkspaceName:'Folder'}]});
    expect(JSON.stringify(await read())).not.toContain('foreign');
    d.ownerPhone = true;
    await read();
    d.revision++;
    const transcript = await access.remote(DEVICE_TOKEN,'GET',ROOT+'/'+STORE+'/history/sessions/s2',
      null,null,'projectId=p1&engine=claude&limit=20','member');
    expect(transcript.body).toMatchObject({sessionId:'s2'});
    expect(transcript.body).not.toHaveProperty('historyTurn');
    expect(transcript.body).not.toHaveProperty('sessionTurn');
    expect(d.launchScopes).toHaveLength(1);
    d.actions = ['OBSERVE','LAUNCH'];
    expect(await read()).toMatchObject({items:[{id:'s2'}]});
    access.attestHistory('dev1','another');
    expect(access.historyAttested('dev1','another')).toBe(false);
    d.engineControlBlocks = [{engineId:'claude',backendStoreIds:[STORE]}];
    expect(JSON.stringify(await read())).not.toContain('s2');
  });

  it('shows the originating phone after another phone resumes, subject to current workspace access', async () => {
    const { access, devices, store } = harness();
    const scope = {backendStoreId:STORE,projectId:'p1',engineId:'claude'};
    devices.get('dev1')!.launchScopes = [scope];
    for (const [deviceId,taskId,label] of [['dev2','native-first','Phone A'],['dev1','native-latest','Phone B']] as const) {
      store.put('device',deviceId,{label});
      store.put('local-launch',taskId,{...scope,deviceId,taskId,operation:'LAUNCH',state:'OBSERVED'});
    }
    const read = () => remote(access,'GET',`${ROOT}/${STORE}/history`,null,null,'projectId=p1&engine=claude&limit=20&q=originTest');
    expect((await read()).body).toMatchObject({items:[{engine:'claude',id:'s',source:'phone',
      originDeviceLabel:'Phone A',taskId:'native-latest'}]});
    devices.get('dev1')!.launchScopes = [];
    expect(await codeOf(read())).toMatchObject({code:'DEVICE_SCOPE_DENIED'});
  });

  it('binds a Windows managed CLI history read to the selected workspace and denies after removal', async () => {
    const { access, devices } = harness(undefined, 'managed-claude-test');
    const device = devices.get('dev1')!;
    device.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'claude' }];
    const history = `${ROOT}/${STORE}/history`;
    const result = await remote(access, 'GET', history);
    expect(result.body).toMatchObject({ projectId: 'p1' });
    expect(fx.gets('/local/v1/history?engine=claude&projectId=p1&limit=100')).toHaveLength(1);
    expect(await codeOf(remote(access, 'GET', history, null, null, 'engine=codex')))
      .toMatchObject({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
    expect(await codeOf(remote(access, 'GET', history + '/sessions/sess-1', null, null, 'engine=claude')))
      .toMatchObject({ code: 'LOCAL_BINDING_MISMATCH', status: 409 });
    device.launchScopes = [];
    expect(await codeOf(remote(access, 'GET', history))).toMatchObject({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
  });

  it('reads a managed peer session on its attested source without delegating its workspace', async () => {
    vi.stubEnv('DEVICE_GATEWAY_WINDOWS_LINK', '1');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const {access,devices,auth,store,transport} = harness(undefined,'managed-reader');
    const reader = devices.get('dev1')!;
    reader.ownerPhone = true;
    reader.launchScopes = [{backendStoreId:STORE,projectId:'p1',engineId:'claude'}];
    const before = structuredClone(reader);
    workspaceOwner(auth,{catalogs:{
      dev1:[{group:'system-default',targets:[{engineId:'claude',projectId:'p1'}]}],
    }});
    store.put('local-launch','one',{backendStoreId:'original',projectId:'old',engineId:'claude',
      deviceId:'dev2',taskId:'one',operation:'LAUNCH',state:'OBSERVED'});
    const conn = transport.workerLocalRows()[0]!;
    vi.spyOn(transport,'workerLocalRows').mockReturnValue([conn,{...conn,connectionId:'managed-origin'}]);
    const real = transport.raw.bind(transport);
    const reads: string[] = [];
    vi.spyOn(transport,'raw').mockImplementation(async (...args) => {
      const [id,method,tail,,,expected] = args;
      if (id !== 'managed-origin') return real(...args);
      if (tail === '/identity') return {status:200,data:{storeId:'original',storeGuard:'HEADER_V1'}};
      expect(method).toBe('GET');
      expect(expected).toBe('original');
      expect(tail).toContain('/history/sessions/s2?');
      const params = new URLSearchParams(tail.split('?')[1]);
      expect(params.get('projectId')).toBe('old');
      expect(params.has('hostSession')).toBe(false);
      reads.push(tail);
      return {status:200,data:{schemaVersion:'worker-vendor-transcript/1',engine:'claude',sessionId:'s2',
        projectId:'old',items:[{role:'user',text:'peer message'}],
        ...(params.has('handoffCount') ? {handoff:{preview:'conversation.md',format:'md',sizeBytes:3,
          index:0,sha256:'a'.repeat(64),dataBase64:'YWJj'}} : {})}};
    });
    const path = ROOT+'/'+STORE+'/history';
    const scope = 'projectId=p1&engine=claude';
    const list = async () => (await access.remote(DEVICE_TOKEN,'GET',path,null,null,scope+'&limit=20&q=originTest','member')).body;
    const read = (extra='',principal='member') => access.remote(DEVICE_TOKEN,'GET',path+'/sessions/s2',
      null,null,scope+extra,principal);
    access.attestHistory(reader.id,'member');
    expect(JSON.stringify(await list())).not.toContain('s2');
    access.attestHistory('dev2','member');
    expect(await list()).toMatchObject({items:[{memberHistory:true,id:'s2'}]});
    expect(reader).toEqual(before);
    expect((await read('&before=2')).body).toMatchObject({projectId:'p1',backendStoreId:STORE,items:[{text:'peer message'}]});
    expect(reads[0]).toContain('before=2');
    const origin = vi.fn(() => 'locator');
    access.handoffLink = {handoffStatus:()=>({}),handoffOrigin:origin};
    const result = await read('&handoffCount=all&handoffFiles=1&handoffFormat=md&handoffOnline=1');
    expect(result.body).toMatchObject({projectId:'p1',backendStoreId:STORE,handoff:{origin:'locator'}});
    expect(origin).toHaveBeenCalledWith('managed-origin','original','claude','s2');
    expect((await codeOf(read('','someone-else'))).status).toBe(404);
    reader.ownerPhone = false;
    expect((await codeOf(read())).status).toBe(404);
    reader.ownerPhone = true;
    reader.engineControlBlocks = [{engineId:'claude',backendStoreIds:[STORE]}];
    expect(JSON.stringify(await list())).not.toContain('s2');
    reader.state = 'REVOKED';
    expect((await codeOf(read())).status).toBe(401);
    expect(reads).toHaveLength(2);
  });

  it.each(['managed-','link-'])('fills visible pages, coalesces reads and rechecks %s member grants', async prefix => {
    vi.stubEnv(prefix === 'managed-' ? 'DEVICE_GATEWAY_WINDOWS_LINK' : 'DEVICE_GATEWAY_LINK_HOST','1');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const {access,devices,auth,store,transport} = harness(undefined,prefix+'reader');
    const d = devices.get('dev1')!;
    d.ownerPhone = true;
    d.launchScopes = [{backendStoreId:STORE,projectId:'p1',engineId:'claude'}];
    workspaceOwner(auth,{catalogs:{
      dev1:[{group:'system-default',targets:[{engineId:'claude',projectId:'p1'}]}]
    }});
    access.attestHistory('dev1','member');
    store.put('local-launch','one',{backendStoreId:'original',projectId:'old',engineId:'claude',
      deviceId:'dev2',taskId:'one',operation:'LAUNCH',state:'OBSERVED'});
    const raw = transport.raw.bind(transport);
    const loads: number[] = [];
    vi.spyOn(transport,'raw').mockImplementation(async (...args) => {
      if (!args[2].startsWith('/history?')) return raw(...args);
      const q = new URLSearchParams(args[2].split('?')[1]);
      const start = Number(q.get('cursor') || 0);
      const limit = Number(q.get('limit'));
      loads.push(limit);
      const items = Array.from({length:Math.min(limit,125-start)},(_,j) => ({
        engine:'claude',source:'phone',id:'session-'+(start+j),
        ...(start+j<25 ? { historyOrigin:{store:'original',project:'old',task:'one'} } : {})
      }));
      const end = start+items.length;
      return {status:200,data:{schemaVersion:'worker-local-history/2',items,engineId:'claude',projectId:'p1',
        pages:[{engine:'claude',...(end<125?{cursor:String(end)}:{})}]}};
    });
    type Page = {items:{id:string}[],pages:{cursor?:string}[]};
    const read = async (cursor='',query='') => (await access.remote(DEVICE_TOKEN,'GET',ROOT+'/'+STORE+'/history',
      null,null,'projectId=p1&engine=claude&limit=20'+(cursor?'&cursor='+cursor:'')+query,'member')).body as Page;
    const start = await Promise.all([read(),read(),read()]);
    expect(loads).toEqual([20,20,5]);
    expect(start[0].items).toHaveLength(20);
    start[0].items.pop();
    expect((await read()).items).toHaveLength(20);
    expect(loads).toHaveLength(3);
    const ids:string[] = [];
    for (let page = start[1]; ; page = await read(page.pages[0].cursor)) {
      ids.push(...page.items.map(item=>item.id));
      if (!page.pages[0].cursor) break;
    }
    expect(ids).toEqual(Array.from({length:100},(_,i)=>'session-'+(i+25)));
    access.attestHistory('dev2','member');
    loads.length = 0;
    for (let i=0;i<10;i++) expect((await read()).items[0].id).toBe('session-0');
    expect(loads).toEqual([20]);
    await read('','&q=other');
    d.revision++;
    await read();
    expect(loads).toEqual([20,20,20]);
    store.put('history-owner','dev2','different');
    expect((await read()).items[0].id).toBe('session-25');
    d.state='REVOKED';
    await expect(read()).rejects.toMatchObject({code:'DEVICE_REVOKED'});
  });

  it('separates Windows owner PC history from the default phone workspace', async () => {
    vi.stubEnv('DEVICE_GATEWAY_WINDOWS_LINK', '1');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { access, devices, auth } = harness(undefined, 'managed-claude-test');
    const d = devices.get('dev1')!;
    d.ownerPhone = true;
    d.actions = ['OBSERVE', 'LAUNCH'];
    d.launchScopes = [{backendStoreId:STORE, projectId:'p1', engineId:'claude'}];
    workspaceOwner(auth,{catalogs:{
      dev1:[{group:'system-default',targets:[{engineId:'claude',projectId:'p1'}]}],
    }});
    const read = (query:string) => remote(access,'GET',ROOT+'/'+STORE+'/history',null,null,query);
    expect((await read('limit=19')).body).toMatchObject({items:[{id:'pc'}]});
    expect(fx.gets('/local/v1/history?limit=19&engine=claude')).toHaveLength(1);
    expect((await read('projectId=p1&engine=claude&q=originTest')).body).toMatchObject({projectId:'p1'});
    expect(await codeOf(read('projectId=p2&engine=claude'))).toMatchObject({status:403});
    expect(access.recentHostHistory('dev1')).toEqual({claude:1});
    expect(access.recentHostHistory('dev2')).toBeUndefined();
    d.ownerPhone = false;
    expect((await read('q=originTest')).body).toMatchObject({projectId:'p1'});
    d.launchScopes = [];
    expect(await codeOf(read('limit=19'))).toMatchObject({status:403});
  });

  it('GET history forwards the bridge session list', async () => {
    const { access } = harness();
    const out = await remote(access, 'GET', `${ROOT}/${STORE}/history`);
    expect(out.status).toBe(200);
    const body = out.body as Record<string, unknown>;
    expect(body.backendStoreId).toBe(STORE);
    expect((body.items as unknown[]).length).toBe(1);
  });

  it('binds opaque desktop pointers to this gateway and ignores worker-supplied pointers', async () => {
    const { access } = harness();
    const read = async (client: typeof access) => {
      const result = await remote(client, 'GET', `${ROOT}/${STORE}/history`, null, null, 'engine=codex-desktop&q=pointerTest');
      return (result.body as {items: {directoryPointer: string}[]}).items[0].directoryPointer;
    };
    const first = await read(access);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await read(access)).toBe(first);
    expect(await read(harness().access)).not.toBe(first);
  });

  it('batches first pages with per-store authorization, cursors and request order', async () => {
    const { access, devices } = harness();
    const read = (q: string) => remote(access,'GET', ROOT + '/history-pages', null, null, q);
    const ok = STORE + ',devin';
    const denied = STORE + ',devin,ungranted';
    const result = await read('s=' + ok + '&s=' + denied + '&s=' + STORE + ',');
    expect(result.body).toMatchObject({schemaVersion:'history-pages/1', items:[
      {source:ok, status:200,page:{backendStoreId:STORE,pages:[{engine:'devin',cursor:'next-page'}]}},
      {source:denied,status:403,code:'DEVICE_SCOPE_DENIED'},
      {source:STORE+',',status:200,page:{backendStoreId:STORE}},
    ]});
    devices.get('dev1')!.actions = ['OBSERVE'];
    expect((await read('s=' + ok)).body).toMatchObject({items:[{source:ok,status:403}]});
    for (const q of ['s=../x,devin','s=x,,p','s=x,y,p,extra','s=x&s=x','s=x&cursor=t',Array.from({length:11},(_,i)=>'s=x'+i).join('&')]) {
      expect(await codeOf(read(q))).toEqual({code:'INVALID_REQUEST',status:400});
    }
  });

  it('forwards one bounded search term to authorized history pages only', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'claude' }];
    const read = (q:string) => remote(access,'GET', ROOT + '/history-pages',null,null,q);
    const host = STORE+',';
    const shared = STORE+',claude,p1';
    const denied = STORE+',claude,ungranted';
    const result = await read('pack=deflate&s='+host+'&s='+shared+'&s='+denied+'&q=originTest');
    expect(result.body).toMatchObject({schemaVersion:'history-pages/1',items:[
      {source:host,status:200,page:{items:[{id:'s'}],pages:[{cursor:'next-page'}]}},
      {source:shared,status:200,page:{projectId:'p1',items:[{id:'s'}]}},
      {source:denied,status:403,code:'DEVICE_SCOPE_DENIED'},
    ]});
    expect(fx.gets('/local/v1/history?limit=40&q=originTest')).toHaveLength(1);
    expect(fx.gets('/local/v1/history?limit=20&engine=claude&projectId=p1&q=originTest')).toHaveLength(1);
    for (const q of ['s='+host+'&q=x&q=y','s='+host+'&q=','s='+STORE+'&q=x',
        's='+host+'&q='+encodeURIComponent('測'.repeat(67))]) {
      expect(await codeOf(read(q))).toEqual({code:'INVALID_REQUEST',status:400});
    }
  });

  it('packs bounded first windows without dropping permissions, source order or cursors', async () => {
    const { access } = harness();
    const read = (q:string) => remote(access,'GET', ROOT + '/history-pages',null,null,q);
    const keys = [STORE + ',devin',...Array.from({length:19},(_,i)=>STORE+',devin,missing-'+i)];
    const q = keys.map(source=>'s='+source).join('&');
    const body = (await read('pack=deflate&' + q)).body as Record<string, unknown>;
    expect(body.schemaVersion).toBe('history-deflate/1');
    const bytes = inflateRawSync(Buffer.from(String(body.data),'base64'));
    expect(bytes.length).toBe(body.size);
    expect(bytes.length).toBeGreaterThan(JSON.stringify(body).length);
    const decoded = JSON.parse(bytes.toString());
    expect(decoded.schemaVersion).toBe('history-pages/1');
    expect(decoded.items.map((item: {source:string}) => item.source)).toEqual(keys);
    expect(decoded.items[0].page.pages[0].cursor).toBe('next-page');
    expect(decoded.items[19]).toMatchObject({status:403,code:'DEVICE_SCOPE_DENIED'});
    expect((await read('pack=deflate&s='+keys[1])).body).toMatchObject({schemaVersion:'history-pages/1'});
    for (const bad of [q,'pack=deflate&'+q+'&s=extra','pack=deflate&pack=deflate&s=x','pack=no&s=x']) {
      expect(await codeOf(read(bad))).toEqual({code:'INVALID_REQUEST',status:400});
    }
  });

  it('GET history denies without LAUNCH scope', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.actions = ['OBSERVE'];
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/history`)))
      .toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
  });

  it('forwards history cursors and requires a scoped, matching transcript', async () => {
    const { access, devices } = harness();
    const history = `${ROOT}/${STORE}/history`;
    const query = 'limit=20&engine=devin&cursor=next-page&q=%E6%B5%8B%E8%AF%95';
    const page = await remote(access, 'GET', history, null, null, query);
    expect(page.body).toMatchObject({ backendStoreId: STORE, pages: [{ engine: 'devin', cursor: 'next-page' }] });
    expect(fx.gets('/local/v1/history?' + query)).toHaveLength(1);
    expect((await remote(access, 'GET', history + '/sessions/sess-1', null, null, 'engine=devin&before=25')).body)
      .toMatchObject({ engine: 'devin', sessionId: 'sess-1' });
    expect(await codeOf(remote(access, 'GET', history + '/sessions/sess-2', null, null, 'engine=devin')))
      .toEqual({ code: 'LOCAL_BINDING_MISMATCH', status: 409 });
    expect(await codeOf(remote(access, 'GET', history, null, null, 'cursor=invalid&limit=20')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
    devices.get('dev1')!.actions = ['OBSERVE'];
    expect(await codeOf(remote(access, 'GET', history + '/sessions/sess-1', null, null, 'engine=devin')))
      .toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
  });

  it('binds shared history to the exact granted workspace and rejects unscoped Worker receipts', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'desk', engineId: 'codex' }];
    const history = `${ROOT}/${STORE}/history`;
    const elsewhere = 'engine=codex&projectId=another&limit=20';
    expect(await codeOf(remote(access, 'GET', history, null, null, elsewhere)))
      .toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
    expect(fx.gets('/local/v1/history?' + elsewhere)).toHaveLength(0);
    const allowed = 'engine=codex&projectId=desk&limit=20';
    expect(await codeOf(remote(access, 'GET', history, null, null, allowed)))
      .toEqual({ code: 'LOCAL_BINDING_MISMATCH', status: 409 });
    expect(await codeOf(remote(access, 'GET', history + '/sessions/sess-1', null, null, 'engine=codex&after=1')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });

  it('forwards scoped Codex Desktop timeline, review and image queries through the phone gateway', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'desktop-project', engineId: 'codex-desktop' }];
    const path = `${ROOT}/${STORE}/history/sessions/sess-1`;
    const worker = '/local/v1/history/sessions/sess-1';
    const query = 'engine=codex-desktop&projectId=desktop-project&display=control';
    const ref = 'a'.repeat(64);
    const read = (params: string, route = path) => remote(access, 'GET', route, null, null, params);
    const extensions = query.replace('display=control', 'extensionsOnly=1');
    expect((await read(extensions)).body).toEqual({ schemaVersion: 'worker-vendor-transcript/1', engine: 'codex-desktop',
      projectId: 'desktop-project', sessionId: 'sess-1', backendStoreId: STORE, extensionsOnly: true,
      skills: ['build'], servers: [{ name: 'tools', status: 'configured' }] });
    expect(await codeOf(read(extensions + '&contextOnly=1'))).toEqual({code:'INVALID_REQUEST',status:400});
    expect(await codeOf(read(extensions.replace('desktop-project', 'other')))).toEqual({code:'DEVICE_SCOPE_DENIED',status:403});
    const context = query.replace('display=control', 'contextOnly=1');
    const snapshot = await read(context);
    expect(snapshot.body).toEqual({ schemaVersion: 'worker-vendor-transcript/1', engine: 'codex-desktop',
      projectId: 'desktop-project', sessionId: 'sess-1', backendStoreId: STORE, contextOnly: true,
      contextCompaction: true, contextUsage: { usedTokens: 100, windowTokens: 400 } });
    expect(await codeOf(read(context + '&limit=1'))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
    expect(await codeOf(read('engine=codex-desktop&contextOnly=1'))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
    expect(await codeOf(read(context.replace('desktop-project', 'other')))).toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
    expect((await read(query + '&after=8&wait=2&liveSeq=0')).body).toMatchObject({
      projection: 'codex-desktop-timeline/1', backendStoreId: STORE, projectId: 'desktop-project',
    });
    expect(fx.gets(worker + '?' + query + '&after=8&wait=2&liveSeq=0')).toHaveLength(1);
    const handoff = query.replace('display=control', 'handoffCount=50&handoffFiles=1');
    expect((await read(handoff)).body).toMatchObject({ handoff: { preview: 'visible', dataBase64: 'YWI=' } });
    const textOnly = (await read(handoff.replace('Files=1', 'Files=0'))).body;
    expect(textOnly).toMatchObject({ handoff: { preview: 'visible' } });
    expect(textOnly).not.toHaveProperty('handoff.dataBase64');
    const all = handoff.replace('Count=50&handoffFiles=1','Count=all&handoffFiles=0&handoffFormat=md');
    expect((await read(all)).body).toMatchObject({handoff:{dataBase64:'YWI=', sha256:hash('ab')}});
    expect(await codeOf(read(all + '&handoffOnline=1'))).toMatchObject({code:'LINK_QUERY_UNAVAILABLE'});
    expect(await codeOf(read(all.replace('Format=md','Format=local')))).toMatchObject({status:400});
    expect(await codeOf(read(handoff.replace('desktop-project','other')))).toEqual({code:'DEVICE_SCOPE_DENIED',status:403});
    const part = '&textRef=3.' + ref + '&textIndex=0';
    expect((await read(query + part)).body).toMatchObject({textPart: {ref: '3.' + ref}});
    expect(await codeOf(read(query.replace('desktop-project', 'other') + part)))
      .toEqual({code: 'DEVICE_SCOPE_DENIED', status: 403});
    expect((await read(query + '&reviewTurn=turn-1')).body).toMatchObject({ review: { turnId: 'turn-1' } });
    expect((await read(query + '&imageRef=' + ref + '&imageIndex=0')).body).toMatchObject({ image: { ref, index: 0 } });
    const thumbnail = '&imageIndex=0&imageVariant=thumbnail&imageRef=';
    expect((await read(query + thumbnail + ref)).body).toMatchObject({ image: { ref, variant: 'thumbnail' } });
    expect(await codeOf(read(query + thumbnail + 'e'.repeat(64))))
      .toEqual({code: 'LOCAL_SOURCE_UPGRADE_REQUIRED', status: 409});
    expect(await codeOf(read(query.replace('desktop-project', 'other-project'))))
      .toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
    const invalid = [
      'engine=codex-desktop&display=control',
      query.replace('codex-desktop', 'codex'),
      query.replace('display=control', 'display=workbench'),
      handoff + '&before=2', handoff + '&handoffIndex=1', handoff + '&handoffRef=' + ref,
      handoff.replace('Count=50','Count=51'), handoff + '&handoffCount=10',
      handoff.replace('Files=1','Files=0') + '&handoffRef=' + ref + '&handoffIndex=1',
      query + part + '&before=3', query + part + '&reviewTurn=turn-1', query + part + '&textIndex=1',
      query + '&textIndex=0', query + '&textRef=live.' + ref, query + part.replace('3.', '0.'),
      query + part.replace('Index=0','Index=43'),
      query + '&reviewTurn=turn-1&before=3',
      query + '&imageRef=' + ref,
      query + '&imageIndex=0',
      query + '&imageVariant=thumbnail',
      query + thumbnail.replace('thumbnail', 'other') + ref,
      query + thumbnail.replace('Index=0','Index=1') + ref,
      query + '&imageIndex=100&imageRef=' + ref,
      query + '&imageRef=' + ref + '&imageIndex=0&reviewTurn=turn-1',
      'engine=codex-desktop&projectId=desktop-project&reviewTurn=turn-1',
    ];
    for (const params of invalid) {
      expect(await codeOf(read(params))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
      expect(fx.gets(worker + '?' + params)).toHaveLength(0);
    }
    expect(await codeOf(read(query, `${ROOT}/${STORE}/history`))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });

  it('POST history/questions forwards the validated body', async () => {
    const { access } = harness();
    const body = { requestKey: 'k-q1', sessionId: 'sess-1', question: 'what did it do', engine: 'pi', model: 'm1' };
    const out = await remote(access, 'POST', `${ROOT}/${STORE}/history/questions`, body, 'k-q1');
    expect(out.status).toBe(200);
    const forwarded = fx.posts('/local/v1/history/questions').at(-1);
    expect(forwarded?.body).toMatchObject({ sessionId: 'sess-1', question: 'what did it do', engine: 'pi', model: 'm1' });
    expect((out.body as Record<string, unknown>).backendStoreId).toBe(STORE);
  });

  it.each(['DEVICE_GATEWAY_WINDOWS_LINK', 'DEVICE_GATEWAY_LINK_HOST'])('uses only a live same-Agent grant after source retirement (%s)', async flag => {
    vi.stubEnv(flag, '1');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { access, devices } = harness(undefined, 'managed-claude-test');
    const device = devices.get('dev1')!;
    device.launchScopes = ['retired', STORE].map(backendStoreId => ({backendStoreId, projectId: 'p1', engineId: 'claude'}));
    fx.preflightReplies['p1|claude'] = {status: 200, body: {
      engineId:'claude', projectId:'p1', engineVersion:'1', optionsRevision:'v1',
    }};
    const read = () => remote(access, 'GET', ROOT + '/retired/history/sessions/native-2', null, null,
      'engine=claude&continuation=1');
    expect((await read()).body).toMatchObject({backendStoreId: 'retired', continuation: {backendStoreId: STORE}});
    device.launchScopes[0]!.engineId = 'codex';
    expect((await codeOf(read())).status).toBe(403);
  });

  it.each(['phone', 'bot'])('rechecks %s permissions after the final Worker identity probe', async actor => {
    vi.stubEnv('DEVICE_GATEWAY_LINK_HOST', '1');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const {access, devices, transport} = harness();
    const device = devices.get('dev1')!;
    const identity = transport.identity.bind(transport);
    transport.identity = async (...args) => {
      const store = await identity(...args);
      if (actor === 'phone') device.engineControlBlocks = [{engineId: 'pi', backendStoreIds: [STORE]}];
      else device.actions = ['LAUNCH', 'OBSERVE'];
      return store;
    };
    const body = {requestKey:'late-revoke', projectId:'p1', engineId:'pi', instruction:'test', optionsRevision:'r1'};
    const result = actor === 'phone' ? remote(access, 'POST', ROOT + '/' + STORE + '/tasks', body, body.requestKey)
      : access.launchBot({deviceId: device.id}, STORE, body, body.requestKey, {});
    expect(await codeOf(result)).toMatchObject({code:'DEVICE_SCOPE_DENIED',status:403});
    expect(fx.posts('/local/v1/tasks')).toHaveLength(0);
  });

  it.each([false, true])('resumes via PC Agent control and rechecks revocation (Windows %s)', async (windows) => {
    vi.stubEnv('DEVICE_GATEWAY_WINDOWS_LINK', windows ? '1' : undefined);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const {access, devices, auth} = harness(undefined, 'managed-claude-test');
    const device = devices.get('dev1')!;
    const target = {backendStoreId: STORE, projectId: 'p1', engineId: 'claude'};
    device.launchScopes = [target];
    fx.sharedEngine = 'claude';
    fx.preflightReplies['p1|claude'] = {status: 200, body: {
      engineId: 'claude', projectId: 'p1', engineVersion: '1', optionsRevision: 'v1',
    }};
    fx.launchReply = {status: 200, body: {taskId: 'native-new1', engineId: 'claude', engineVersion: '1'}};
    const read = () => remote(access, 'GET', ROOT + '/' + STORE + '/history/sessions/native-2', null, null,
      'engine=claude&continuation=1');
    device.actions = ['OBSERVE', 'LAUNCH'];
    // No workspace catalog on first open, e.g. immediately after pairing.
    const route = ((await read()).body as {continuation: {route: string}}).continuation.route;
    const send = () => remote(access, 'POST', ROOT + '/' + STORE + '/tasks', {
      requestKey: 'message-1', engineId: 'claude', continueSessionId: 'native-2',
      instruction: 'continue', optionsRevision: 'v1', sessionRoute: route}, 'message-1');
    device.engineControlBlocks = [{engineId: 'claude', backendStoreIds: [STORE]}];
    if (windows) {
      const count = fx.posts('/local/v1/task-preflights').length;
      const page = await read();
      expect(page.body).toMatchObject({sessionId: 'native-2'});
      expect(page.body).not.toHaveProperty('continuation');
      expect(page.body).not.toHaveProperty('historyTurn');
      for (const query of ['engine=claude&before=3&limit=2', 'engine=claude&projectId=p1&before=3&sessionRoute=' + route]) {
        const older = await remote(access, 'GET', ROOT + '/' + STORE + '/history/sessions/native-2', null, null, query);
        expect(older.body).toMatchObject({sessionId: 'native-2'});
        expect(older.body).not.toHaveProperty('continuation');
        expect(older.body).not.toHaveProperty('historyTurn');
      }
      const forged = remote(access, 'GET', ROOT + '/' + STORE + '/history/sessions/native-2', null, null,
        'engine=claude&before=3&projectId=other');
      expect((await codeOf(forged)).status).toBe(403);
      expect(fx.posts('/local/v1/task-preflights')).toHaveLength(count);
      expect(device.actions).toEqual(['OBSERVE', 'LAUNCH']);
    } else expect((await codeOf(read())).status).toBe(404);
    expect((await codeOf(send())).status).toBe(403);
    expect(fx.posts('/local/v1/tasks')).toHaveLength(0);
    device.engineControlBlocks = [];
    workspaceOwner(auth, {catalogs: {dev1: [{group: 'custom', ready: false, targets: [target]}]}});
    await send();
    expect(fx.posts('/local/v1/tasks')[0]?.body).toMatchObject({hostSession: true, adoptSessionId: 'native-2'});
  });

  it.each(['codex', 'claude', 'codex-desktop', 'claude-desktop', 'grok', 'devin', 'acp-example'])(
    '%s routes messages to the original session, preserves the model and honors revocation', async engineId => {
    const options = engineId.startsWith('codex')
      ? {model: 'gpt-5.6-luna', effort: 'medium'} : {model: engineId === 'grok' ? 'grok-4.7' : 'deepseek-v4.1-flash'};
    const {access, devices} = harness();
    fx.sharedEngine = engineId;
    const device = devices.get('dev1')!;
    device.launchScopes = [{backendStoreId: STORE, projectId: 'p1', engineId}];
    fx.preflightReplies['p1|' + engineId] = {status: 200, body: {
      engineId, projectId: 'p1', engineVersion: '1', optionsRevision: 'v1',
    }};
    fx.launchReply = {status: 200, body: {taskId: 'native-new1', engineId, engineVersion: '1'}};
    const page = await remote(access, 'GET', `${ROOT}/${STORE}/history/sessions/sess-1`, null, null,
      'engine=' + engineId + '&continuation=1');
    const route = (page.body as {continuation: {route: string}}).continuation.route;
    const message = {requestKey: 'message-1', engineId, continueSessionId: 'sess-1',
      ...options, instruction: 'continue', optionsRevision: 'v1', sessionRoute: route};
    const send = (changes = {}) => remote(access, 'POST', `${ROOT}/${STORE}/tasks`, {...message, ...changes}, message.requestKey);
    for (const change of [{projectId: 'other'}, {accessMode: 'open'}, {cwd: '/tmp'}]) {
      expect(await codeOf(send(change))).toEqual({code: 'INVALID_REQUEST', status: 400});
    }
    expect(await codeOf(send({continueSessionId: 'sess-2'}))).toEqual({code: 'DEVICE_SCOPE_DENIED', status: 403});
    await send();
    await send();
    expect(fx.posts('/local/v1/tasks')).toHaveLength(1);
    expect(fx.posts('/local/v1/tasks')[0]?.body).toMatchObject({...options, engineId, projectId: 'p1', sharedSession: true, adoptSessionId: 'sess-1'});
    device.launchScopes = [];
    expect(await codeOf(send())).toEqual({code: 'DEVICE_SCOPE_DENIED', status: 403});
  });

  it('scopes a side answer stop to an attempt and rejects mixed requests', async () => {
    const { access } = harness();
    const path = `${ROOT}/${STORE}/history/questions`;
    const body = { requestKey: 'k-stop', sessionId: 'sess-1', stopAttemptId: 'attempt-1' };
    expect((await remote(access, 'POST', path, body, body.requestKey)).status).toBe(200);
    expect(fx.posts('/local/v1/history/questions').at(-1)?.body).toEqual(body);
    expect(await codeOf(remote(access, 'POST', path, { ...body, question: 'mixed' }, body.requestKey))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });

  it('POST history/questions rejects an idempotency-key mismatch', async () => {
    const { access } = harness();
    const body = { requestKey: 'k-q2', sessionId: 'sess-1', question: 'x' };
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/history/questions`, body, 'other-key')))
      .toEqual({ code: 'IDEMPOTENCY_KEY_MISMATCH', status: 400 });
  });

  it('forwards the parent question on both session and task side threads', async () => {
    const { access } = harness();
    const parentQuestionId = 'q-first-turn';
    for (const [path, source, extra] of [
      [`${ROOT}/${STORE}/history/questions`, '/local/v1/history/questions', { sessionId: 'sess-1' }],
      [`${ROOT}/${STORE}/tasks/native-t1/questions`, '/local/v1/tasks/native-t1/questions', {}],
    ] as const) {
      const stop = { ...extra, requestKey: 'k-stop-attempt', stopAttemptId: 'attempt-12' };
      expect((await remote(access, 'POST', path, stop, stop.requestKey)).status).toBe(200);
      expect(fx.posts(source).at(-1)?.body).toMatchObject({ stopAttemptId: 'attempt-12' });
      const body = { ...extra, requestKey: 'k-thread', question: 'continue', engine: 'claude', parentQuestionId };
      expect((await remote(access, 'POST', path, body, body.requestKey)).status).toBe(200);
      expect(fx.posts(source).at(-1)?.body).toMatchObject({ parentQuestionId });
      expect((await codeOf(remote(access, 'POST', path, { ...body, parentQuestionId: '../invalid' }, body.requestKey))).status).toBe(400);
    }
  });

  it('GET history/questions forwards list and single-question reads', async () => {
    const { access } = harness();
    const list = await remote(access, 'GET', `${ROOT}/${STORE}/history/questions`);
    expect(list.status).toBe(200);
    expect(((list.body as Record<string, unknown>).items as unknown[]).length).toBe(1);
    const scoped = await remote(access, 'GET', `${ROOT}/${STORE}/history/questions`, undefined, null, 'sessionId=sess-1');
    expect(scoped.status).toBe(200);
    expect(fx.gets('/local/v1/history/questions?sessionId=sess-1')).toHaveLength(1);
    for (const query of ['sessionId=', 'sessionId=sess-1&sessionId=sess-2', 'limit=10']) {
      expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/history/questions`, undefined, null, query)))
        .toEqual({ code: 'INVALID_REQUEST', status: 400 });
    }
    const one = await remote(access, 'GET', `${ROOT}/${STORE}/history/questions/q-1`);
    expect(one.status).toBe(200);
    expect((one.body as Record<string, unknown>).questionId).toBe('q-1');
    expect(fx.gets('/local/v1/history/questions/q-1').length).toBe(1);
  });
});

// ---- launches ----------------------------------------------------------------

describe('LocalTaskAccess launches', () => {
  const launchBody = { requestKey: 'key-1', projectId: 'p1', engineId: 'pi', optionsRevision: 'r1', instruction: 'do it' };

  it('branches pin an authorized snapshot and keep ordinary task receipts and history links', async () => {
    const { access } = harness();
    const branchSource = { backendStoreId: STORE, engineId: 'pi', sessionId: 'sess-1' };
    const body = { ...launchBody, accessMode: 'phone', branchSource };
    const path = `${ROOT}/${STORE}/tasks`;
    const first = await remote(access, 'POST', path, body, 'key-1');
    expect(first.body).toMatchObject({ state: 'OBSERVED', taskId: 'native-new1' });
    expect(fx.posts('/local/v1/branch-tasks')[0]?.body).toMatchObject({
      branchSource, accessMode: 'phone', instruction: 'do it', branchContext: 'source excerpt',
    });
    await remote(access, 'POST', path, body, 'key-1');
    expect(fx.posts('/local/v1/branch-context')).toHaveLength(1);
    expect(fx.posts('/local/v1/branch-tasks')).toHaveLength(1);
    const history = await remote(access, 'GET', `${ROOT}/${STORE}/history/questions`, undefined, null, 'sessionId=sess-1');
    expect((history.body as any).items).toContainEqual(expect.objectContaining({
      sessionId: 'sess-1', branchTaskId: 'native-new1', question: 'do it',
    }));
    expect(JSON.stringify(history.body)).not.toContain('source excerpt');
  });

  it('rejects foreign source tasks and injected context before starting any branch', async () => {
    const { access } = harness();
    const path = `${ROOT}/${STORE}/tasks`;
    for (const extra of [{ branchSource: { backendStoreId: STORE, taskId: 'native-wrong' } },
      { branchSource: { backendStoreId: STORE, taskId: 'native-t1', sessionId: 'sess-1' } },
      { branchContext: 'untrusted' }]) {
      await expect(remote(access, 'POST', path, { ...launchBody, ...extra }, 'key-1')).rejects.toThrow();
    }
    expect(fx.posts('/local/v1/branch-context')).toHaveLength(0);
    expect(fx.posts('/local/v1/branch-tasks')).toHaveLength(0);
  });

  it('POST tasks is ledgered, replays by key and rejects payload drift', async () => {
    const { access, devices, store } = harness();
    const first = await remote(access, 'POST', `${ROOT}/${STORE}/tasks`, launchBody, 'key-1');
    expect(first.status).toBe(200);
    const view = first.body as Record<string, unknown>;
    expect(view.state).toBe('OBSERVED');
    expect(view.taskId).toBe('native-new1');
    expect(view.requestKey).toBe('key-1');
    // The upstream sees the deterministic source key, not the client key.
    const posted = fx.posts('/local/v1/tasks').at(-1)!;
    expect((posted.body as Record<string, unknown>).requestKey).toMatch(/^mobile-[a-f0-9]{64}$/);
    // Java appendLaunchedTask: scope append + revision bump.
    const device = devices.get('dev1')!;
    expect(scopeContains(device, 'WORKER_LOCAL', STORE, 'native-new1')).toBe(true);
    expect(device.revision).toBe(8);

    const posts = fx.posts('/local/v1/tasks').length;
    const replay = await remote(access, 'POST', `${ROOT}/${STORE}/tasks`, launchBody, 'key-1');
    expect(replay.body).toEqual(view);
    expect(fx.posts('/local/v1/tasks').length).toBe(posts);

    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { ...launchBody, instruction: 'different' }, 'key-1')))
      .toEqual({ code: 'IDEMPOTENCY_PAYLOAD_MISMATCH', status: 409 });
    expect(store.launches().length).toBe(1);
  });

  it('passes the source engine and independent handoff mode to the worker', async () => {
    const { access } = harness();
    const selection = { ...launchBody, adoptEngine: 'devin', adoptSessionId: 'devin-old', model: 'fixture-model', forkHandoff: true };
    const result = await remote(access, 'POST', `${ROOT}/${STORE}/tasks`, selection, 'key-1');
    expect(result.body).toMatchObject({ state: 'OBSERVED' });
    expect(fx.posts('/local/v1/tasks').at(-1)?.body)
      .toMatchObject({ adoptEngine: 'devin', adoptSessionId: 'devin-old', model: 'fixture-model', forkHandoff: true });
  });

  it('forwards model/effort selections to the worker and keys drift on them', async () => {
    const { access } = harness();
    const out = await remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { ...launchBody, model: 'mimo-v2.6', effort: 'high' }, 'key-1');
    expect(out.status).toBe(200);
    const posted = fx.posts('/local/v1/tasks').at(-1)!.body as Record<string, unknown>;
    expect(posted.model).toBe('mimo-v2.6');
    expect(posted.effort).toBe('high');
    // Replaying the same key with a changed model must not reuse the receipt.
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { ...launchBody, model: 'mimo-v2.6-flash', effort: 'high' }, 'key-1')))
      .toEqual({ code: 'IDEMPOTENCY_PAYLOAD_MISMATCH', status: 409 });
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { ...launchBody, model: 42 }, 'key-9'))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });

  it('forwards phoneTools:false and rejects any other value', async () => {
    const { access } = harness();
    const out = await remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { ...launchBody, phoneTools: false }, 'key-1');
    expect(out.status).toBe(200);
    const posted = fx.posts('/local/v1/tasks').at(-1)!.body as Record<string, unknown>;
    expect(posted.phoneTools).toBe(false);
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { ...launchBody, phoneTools: true }, 'key-9'))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });

  it('limits an older phone directory pick to the delegated worker root',async()=>{
    const {access}=harness();
    const fs=await import('node:fs');
    const dir=fs.mkdtempSync(resolve((await import('node:os')).tmpdir(),'private-worker-'));
    const old=process.env.DEVICE_GATEWAY_PHONE_GROUPS;
    const file=resolve(dir,'groups.json');
    try {
      fs.writeFileSync(file,JSON.stringify({restricted:['p1'],groups:{}}));
      process.env.DEVICE_GATEWAY_PHONE_GROUPS=file;
      fx.preflightReplies['p1|pi']={status:200,body:{projectId:'p1',engineId:'pi',
        workspaceRoot:dir,workspaces:[dir,resolve('other')]}};
      const pre=await remote(access,'POST',ROOT+'/'+STORE+'/task-preflights',{projectId:'p1',engineId:'pi'});
      expect(pre.body).toMatchObject({workspaces:[dir]});
      const path=ROOT+'/'+STORE+'/tasks';
      expect((await codeOf(remote(access,'POST',path,{...launchBody,cwd:resolve('other')},'key-1'))).status).toBe(403);
      expect((await remote(access,'POST',path,{...launchBody,cwd:dir},'key-1')).status).toBe(200);
    } finally {
      delete fx.preflightReplies['p1|pi'];
      if(old===undefined) delete process.env.DEVICE_GATEWAY_PHONE_GROUPS;
      else process.env.DEVICE_GATEWAY_PHONE_GROUPS=old;
      fs.rmSync(dir,{recursive:true,force:true});
    }
  });

  it('forwards a launch cwd pick and rejects non-absolute dirs', async () => {
    const { access } = harness();
    const dir = resolve('picked-workspace');
    const out = await remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { ...launchBody, cwd: dir }, 'key-1');
    expect(out.status).toBe(200);
    expect((fx.posts('/local/v1/tasks').at(-1)!.body as Record<string, unknown>).cwd).toBe(dir);
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { ...launchBody, cwd: 'relative/dir' }, 'key-9'))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { ...launchBody, cwd: 42 }, 'key-9'))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });

  it('escape-pod terminals: LAUNCH scope gates, bodies and since pass through', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.launchScopes = [];
    const denied = await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/terminals`, {}));
    expect(denied).toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });

    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'macos' }];
    const created = await remote(access, 'POST', `${ROOT}/${STORE}/terminals`, {});
    expect(created.status).toBe(200);
    expect((created.body as Record<string, unknown>).terminalId).toBe('term-fx1');

    const events = await remote(access, 'GET', `${ROOT}/${STORE}/terminals/term-fx1/events`, null, null, 'since=7');
    expect(events.status).toBe(200);
    expect(fx.gets('/local/v1/terminals/term-fx1/events?since=7')).toHaveLength(1);

    const fed = await remote(access, 'POST', `${ROOT}/${STORE}/terminals/term-fx1/input`, { data: 'dir\r\n' });
    expect(fed.status).toBe(200);
    expect((fx.posts('/local/v1/terminals/term-fx1/input').at(-1)!.body as Record<string, unknown>).data).toBe('dir\r\n');

    const closed = await remote(access, 'POST', `${ROOT}/${STORE}/terminals/term-fx1/close`, {});
    expect(closed.status).toBe(200);
    expect((closed.body as Record<string, unknown>).closed).toBe(true);

    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/terminals/term-fx1/events`,
      null, null, 'limit=9'))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });

  it('requires Idempotency-Key == requestKey and a launch scope', async () => {
    const { access } = harness();
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks`, launchBody, 'other-key')))
      .toEqual({ code: 'IDEMPOTENCY_KEY_MISMATCH', status: 400 });
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { ...launchBody, requestKey: 'k2', projectId: 'p2' }, 'k2')))
      .toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
  });

  it('records a binding mismatch on the ledger instead of dispatching a task', async () => {
    const { access } = harness();
    fx.launchReply = { status: 200, body: { taskId: 'bogus', engineId: 'pi' } };
    // Java: a malformed accept is stored on the request row (UNKNOWN) — the
    // receipt view carries the code rather than throwing away the outcome.
    const out = await remote(access, 'POST', `${ROOT}/${STORE}/tasks`, launchBody, 'key-1');
    const view = out.body as Record<string, unknown>;
    expect(view.state).toBe('UNKNOWN');
    expect(view.code).toBe('LOCAL_BINDING_MISMATCH');
  });

  it('shares observed project routes between phones without sharing task grants', () => {
    const { access, store } = harness();
    const row = {deviceId:'dev1', operation:'LAUNCH', state:'OBSERVED', backendStoreId:STORE,
      engineId:'codex-desktop', projectId:'workspace-1234567890', taskId:'native-bound', wire:{sharedSession:true}};
    store.put('local-launch','a', row);
    store.put('local-launch','b', {...row, taskId:'native-next'});
    store.put('local-launch','c', {...row, deviceId:'dev2', engineId:'pi'});
    store.put('local-launch','d', {...row, state:'ACCEPTED_OWNER_ONLY', engineId:'claude'});
    expect(access.workspaceHistory()).toEqual({'codex-desktop':['workspace-1234567890'],pi:['workspace-1234567890']});
  });

  it('recovers a capacity-stranded shared receipt only at its original revision without another dispatch', async () => {
    const { access, devices, store } = harness();
    const record = { deviceId: 'dev1', clientKey: 'old', sourceKey: 'old-source', backendStoreId: STORE,
      projectId: 'p1', engineId: 'pi', taskId: 'native-bound', operation: 'LAUNCH',
      grantRevision: 7, state: 'ACCEPTED_OWNER_ONLY', code: 'SCOPE_RESOURCE_LIMIT', wire: {sharedSession: true} };
    store.put('local-launch', 'dev1:old', record);
    const lookup = () => remote(access, 'GET', `${ROOT}/${STORE}/task-requests/old`);
    const device = devices.get('dev1')!;
    device.revision = 8;
    expect(await codeOf(lookup())).toEqual({code: 'GRANT_REVISION_CONFLICT', status: 409});
    device.revision = 7;
    expect((await lookup()).body).toMatchObject({state: 'OBSERVED', taskId: 'native-bound'});
    expect(scopeContains(device, 'WORKER_LOCAL', STORE, 'native-bound')).toBe(true);
    expect(fx.posts('/local/v1/tasks')).toHaveLength(0);
    const index = await remote(access, 'GET', ROOT);
    expect((index.body as any).resources).toContainEqual(expect.objectContaining({taskId: 'native-bound', sharedSession: true}));
  });

  it('GET task-requests/{key} recovers the launch receipt', async () => {
    const { access } = harness();
    await remote(access, 'POST', `${ROOT}/${STORE}/tasks`, launchBody, 'key-1');
    const recovered = await remote(access, 'GET', `${ROOT}/${STORE}/task-requests/key-1`);
    expect((recovered.body as Record<string, unknown>).taskId).toBe('native-new1');
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/task-requests/nope`)))
      .toEqual({ code: 'NOT_FOUND', status: 404 });
  });
});

// ---- task reads ----------------------------------------------------------------

describe('LocalTaskAccess task reads', () => {
  it('exposes only scoped file identities and versions on the existing task read', async () => {
    const { access, devices } = harness();
    const report = 'file-' + '1'.repeat(64);
    const restricted = 'file-' + '2'.repeat(64);
    const withheld = 'file-' + '3'.repeat(64);
    const sha256 = 'a'.repeat(64);
    fx.tasks['native-t1']!.sessionFiles = {
      schemaVersion: 'worker-session-files/1', complete: true,
      artifacts: [
        { artifactId: report, status: 'AVAILABLE', sha256, path: '/local/report.md' },
        { artifactId: restricted, status: 'WITHHELD_SIZE' },
        { artifactId: withheld, status: 'WITHHELD_SECRET', sha256 },
      ], staged: [],
    };
    const path = `${ROOT}/${STORE}/tasks/native-t1`;
    const result = await remote(access, 'GET', path);
    expect(result.body).toHaveProperty('sessionFiles', {
      schemaVersion: 'personal-session-files/1', complete: true,
      items: [{ key: 'artifact:' + report, sha256 }, { key: 'artifact:' + restricted }],
    });
    devices.get('dev1')!.resources = [];
    expect(await codeOf(remote(access, 'GET', path))).toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
  });

  it.each(['before=9223372036854775807&limit=100', 'cursor=0&limit=1'])('forwards bounded message paging: %s', async query => {
    const { access } = harness();
    fx.taskErrors[`native-t1|/messages?${query}`] = {status: 200, body: {
      taskId: 'native-t1', storeId: STORE, messageSchemaVersion: 'native-messages/1', items: [],
      messageTransportVersion: 'untrusted-upstream',
    }};
    const out = await remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/messages`, null, null, query);
    expect(out.body).toMatchObject({messageTransportVersion: 'native-messages-page/1', backendStoreId: STORE});
    expect(fx.gets(`/local/v1/tasks/native-t1/messages?${query}`)).toHaveLength(1);
  });

  it('marks first structured reads, strips forged legacy paging claims, and retains source/auth fences', async () => {
    const { access, devices } = harness();
    fx.taskErrors['native-t1|/messages'] = {status: 200, body: {
      messageSchemaVersion: 'native-messages/1', items: [],
    }};
    expect((await remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/messages`)).body)
      .toMatchObject({messageTransportVersion: 'native-messages-page/1'});
    fx.taskErrors['native-t1|/messages'].body = {text: 'legacy', messageTransportVersion: 'native-messages-page/1'};
    expect((await remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/messages`)).body)
      .not.toHaveProperty('messageTransportVersion');
    fx.identityQueue.push(STORE, 'changed-store');
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/messages`, null, null, 'before=2')))
      .toEqual({code: 'LOCAL_SOURCE_IDENTITY_CHANGED', status: 409});
    fx.identityQueue = [];
    fx.taskErrors['native-t1|/messages?before=2'] = {status: 200, body: {items: []}};
    fx.requestHook = req => { if (req.url.endsWith('/messages?before=2')) devices.get('dev1')!.resources = []; };
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/messages`, null, null, 'before=2')))
      .toEqual({code: 'DEVICE_SCOPE_DENIED', status: 403});
  });

  it.each(['before=0', 'cursor=9223372036854775808', 'before=01', 'before=2&cursor=0',
    'cursor=1&cursor=2', 'limit=101', 'limit=0', 'before=-1', 'before=1=2', 'before=%31',
    'other=1', 'before=1&', 'cursor=1.0'])('rejects invalid message query without forwarding: %s', async query => {
    const { access } = harness();
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/messages`, null, null, query)))
      .toEqual({code: 'INVALID_REQUEST', status: 400});
    expect(fx.requests).toHaveLength(0);
  });

  it('keeps message-only before queries out of other fixed routes', async () => {
    const { access } = harness();
    for (const leaf of ['events', 'output', 'artifacts']) {
      expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/${leaf}`, null, null, 'before=2')))
        .toEqual({code: 'INVALID_REQUEST', status: 400});
    }
  });

  it('GET task hides filesystem fields and adds clientAccess projection', async () => {
    const { access } = harness();
    const out = await remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1`);
    expect(out.status).toBe(200);
    const view = out.body as Record<string, unknown>;
    expect(view.taskId).toBe('native-t1');
    expect(view.backendStoreId).toBe(STORE);
    expect(view.env).toBeUndefined();
    expect(view.workspace).toBeUndefined();
    const client = view.clientAccess as Record<string, unknown>;
    expect(client.storeId).toBe('host-store');
    expect(typeof client.agentRef).toBe('string');
  });

  it('sources Bot details only from the gateway for an authorized task', async () => {
    const { access } = harness();
    const path = ROOT + '/' + STORE + '/tasks/native-t1';
    fx.tasks['native-t1']!.botSession = { name: 'forged' };
    expect((await remote(access, 'GET', path)).body).not.toHaveProperty('botSession');
    let calls = 0;
    access.botSessionInfo = (token, backend, task, facts) => {
      expect([token, backend, task]).toEqual([DEVICE_TOKEN, STORE, 'native-t1']);
      expect(facts.botSession).toBeUndefined();
      calls++;
      return { name: 'linked' };
    };
    expect((await remote(access, 'GET', path)).body).toHaveProperty('botSession.name', 'linked');
    await remote(access, 'GET', path + '/messages');
    expect(calls).toBe(1);
  });

  it('GET task subfeeds pass through the visible view', async () => {
    const { access } = harness();
    const out = await remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/output`);
    expect(out.status).toBe(200);
    expect((out.body as Record<string, unknown>).backendStoreId).toBe(STORE);
  });

  it('propagates source 4xx code and status through ok()', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.resources!.push(
      { kind: 'WORKER_LOCAL', backendStoreId: STORE, taskId: 'native-fail' });
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-fail`)))
      .toEqual({ code: 'CUSTOM_CODE', status: 422 });
  });

  it('enforces the resource grant and the identity pin', async () => {
    const { access } = harness();
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-other`)))
      .toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
    fx.identityQueue.push(STORE, 'evil-store');
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1`)))
      .toEqual({ code: 'LOCAL_SOURCE_IDENTITY_CHANGED', status: 409 });
  });

  it('rejects malformed read query params like Java validateQuery', async () => {
    const { access } = harness();
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/events`, null, null, 'cursor=abc')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/events`, null, null, 'limit=200')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });
});

it.each(['claude', 'claude-desktop', 'grok'])('forwards authorized %s compaction with the bound receipt', async engine => {
  const { access, devices } = harness();
  const device = devices.get('dev1')!;
  const path = `${ROOT}/${STORE}/history/sessions/sess-1/commands`;
  const body = { engine, projectId: 'p1', intent: 'COMPACT', requestKey: engine + '-compact' };
  const submit = () => remote(access, 'POST', path, body, body.requestKey);
  device.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: engine }];
  device.actions = ['LAUNCH'];
  expect(await codeOf(submit())).toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
  device.actions.push('CONTROL');
  expect((await submit()).body).toMatchObject({ schemaVersion: engine === 'grok' ? 'grok-context-compaction/1' : 'claude-context-compaction/1',
    engine, state: 'SUCCEEDED', requestKey: body.requestKey, turnId: 'compact-turn-1' });
  body.engine = 'acp-grok-cli';
  expect(await codeOf(submit())).toEqual({ code: 'COMPACTION_UNAVAILABLE', status: 409 });
});

it('requires the exact Codex launch scope and control permission before forwarding context compaction', async () => {
  const { access, devices } = harness();
  const path = `${ROOT}/${STORE}/history/sessions/sess-1/commands`;
  const workerPath = '/local/v1/history/sessions/sess-1/commands';
  const body = { engine: 'codex', projectId: 'p1', intent: 'COMPACT', requestKey: 'compact-key' };
  const submit = () => remote(access, 'POST', path, body, body.requestKey);
  const device = devices.get('dev1')!;
  expect(await codeOf(submit())).toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
  device.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'codex' }];
  device.actions = ['LAUNCH'];
  expect(await codeOf(submit())).toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
  expect(fx.posts(workerPath)).toHaveLength(0);
  device.actions.push('CONTROL');
  const first = await submit();
  const replay = await submit();
  expect(first.body).toMatchObject({ state: 'SUCCEEDED', requestKey: body.requestKey,
    turnId: 'compact-turn-1', backendStoreId: STORE });
  expect(replay.body).toEqual(first.body);
  const requests = fx.posts(workerPath);
  expect(requests).toHaveLength(2);
  expect(requests[0]?.body).toMatchObject({ ...body, requestKey: expect.stringMatching(/^mobile-[a-f0-9]{64}$/) });
  expect(requests[0]?.body).toEqual(requests[1]?.body);
  const hostRoute = hash(JSON.stringify([device.id, STORE, 'p1', 'codex', 'sess-1']));
  const routed = {...body, requestKey: 'host-compact', sessionRoute: hostRoute};
  expect(await codeOf(remote(access, 'POST', path, {...routed, sessionRoute: '0'.repeat(64)}, routed.requestKey)))
    .toEqual({code: 'DEVICE_SCOPE_DENIED', status: 403});
  expect((await remote(access, 'POST', path, routed, routed.requestKey)).status).toBe(200);
  expect(fx.posts(workerPath).at(-1)?.body).toMatchObject({hostSession: true});
  expect(fx.posts(workerPath).at(-1)?.body).not.toHaveProperty('sessionRoute');
});

// ---- commands / messages / input responses -------------------------------------

describe('LocalTaskAccess inputs', () => {
  it.each(['STOP', 'PAUSE', 'RESUME'] as const)('dispatches command %s with guard checks', async (intent) => {
    const { access } = harness();
    const out = await remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: `c-${intent}`, intent }), `c-${intent}`);
    expect(out.status).toBe(200);
    const view = out.body as Record<string, unknown>;
    expect(view.operation).toBe(intent);
    expect(view.state).toBe('OBSERVED');
    const posted = fx.posts('/local/v1/tasks/native-t1/commands').at(-1)!;
    expect(view.sourceRequestKey).toBe((posted.body as Record<string, unknown>).requestKey);
    expect((posted.body as Record<string, unknown>).intent).toBe(intent);
    expect((posted.body as Record<string, unknown>).requestKey).toMatch(/^mobile-/);
  });

  it('can stop before native session initialization with the original turn pins', async () => {
    const { access } = harness();
    const path = `${ROOT}/${STORE}/tasks/native-t1/commands`;
    fx.tasks['native-t1']!.nativeSessionId = null;
    const body = { generation: 'g1', nativeTurnId: 't9', targetCommandId: 'c3', intent: 'STOP', requestKey: 'early' };
    expect(await codeOf(remote(access, 'POST', path, { ...body, nativeTurnId: 'wrong' }, 'early')))
      .toEqual({ code: 'NATIVE_TARGET_CHANGED', status: 409 });
    expect((await remote(access, 'POST', path, body, 'early')).status).toBe(200);
    expect(fx.posts('/local/v1/tasks/native-t1/commands')).toHaveLength(1);
  });

  it('rejects unknown intents, stale guards and unsupported capabilities', async () => {
    const { access, devices } = harness();
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: 'c-x', intent: 'EXPLODE' }), 'c-x')))
      .toEqual({ code: 'OPERATION_NOT_ALLOWED', status: 403 });
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: 'c-y', intent: 'STOP', generation: 'stale' }), 'c-y')))
      .toEqual({ code: 'NATIVE_TARGET_CHANGED', status: 409 });
    fx.tasks['native-t1']!.capabilities = { stop: false };
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: 'c-z', intent: 'STOP' }), 'c-z')))
      .toEqual({ code: 'NATIVE_ACTION_UNSUPPORTED', status: 409 });
    devices.get('dev1')!.actions = ['OBSERVE'];
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: 'c-w', intent: 'STOP' }), 'c-w')))
      .toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
  });

  it('binds auxiliary questions to INTERACT and rejects cross-route key reuse', async () => {
    const {access, devices} = harness();
    const path = `${ROOT}/${STORE}/tasks/native-t1`;
    const payload = {requestKey:'aux-create',question:'why?'};
    const create = () => remote(access, 'POST', path+'/auxiliary-sessions', payload, payload.requestKey);
    expect((await create()).body).toMatchObject({operation:'AUX_SESSION_CREATE', state:'OBSERVED',
      source:{auxSessionId:'aux-one'}});
    await create();
    expect(fx.posts('/local/v1/tasks/native-t1/auxiliary-sessions')).toHaveLength(1);
    expect(await codeOf(remote(access,'POST',path+'/questions',payload,payload.requestKey)))
      .toEqual({code:'IDEMPOTENCY_PAYLOAD_MISMATCH',status:409});
    devices.get('dev1')!.actions = ['OBSERVE'];
    expect(await codeOf(create())).toEqual({code:'DEVICE_SCOPE_DENIED',status:403});
  });

  it('dispatches a side question without target pins or a session capability', async () => {
    const { access } = harness();
    const out = await remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/questions`,
      { requestKey: 'q-1', question: '为什么这样改？', engine: 'codex' }, 'q-1');
    expect(out.status).toBe(200);
    const view = out.body as Record<string, unknown>;
    expect(view.operation).toBe('QUESTION');
    const posted = fx.posts('/local/v1/tasks/native-t1/questions').at(-1)!;
    const body = posted.body as Record<string, unknown>;
    expect(body.question).toBe('为什么这样改？');
    expect(body.engine).toBe('codex');
    expect(body.requestKey).toMatch(/^mobile-/);
  });

  it('forwards a model pin on a side question', async () => {
    const { access } = harness();
    const out = await remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/questions`,
      { requestKey: 'q-1m', question: '为什么这样改？', engine: 'claude', model: 'opus' }, 'q-1m');
    expect(out.status).toBe(200);
    const body = fx.posts('/local/v1/tasks/native-t1/questions').at(-1)!.body as Record<string, unknown>;
    expect(body.model).toBe('opus');
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/questions`,
      { requestKey: 'q-2m', question: 'x', context: 8192 }, 'q-2m')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });

  it('rejects an empty question', async () => {
    const { access } = harness();
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/questions`,
      { requestKey: 'q-2', question: '  ' }, 'q-2')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });

  it('limits Grok desktop control to Grok and protects both delegated modes with APPROVE', async () => {
    const { access, devices } = harness();
    const device = devices.get('dev1')!;
    device.launchScopes = ['grok', 'codex'].map(engineId => ({ backendStoreId: STORE, projectId: 'p1', engineId }));
    fx.sharedEngine = 'grok';
    fx.launchReply = { status: 200, body: { taskId: 'native-new1', engineId: 'grok' } };
    const send = (requestKey: string, accessMode: string, engineId = 'grok') => remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { requestKey, projectId: 'p1', engineId, optionsRevision: 'r1', instruction: 'begin', sharedSession: true, accessMode }, requestKey);
    expect(await codeOf(send('wrong-engine', 'desktop', 'codex'))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
    for (const mode of ['open', 'phone']) await send('with-' + mode, mode);
    device.actions = ['OBSERVE', 'CONTROL', 'INTERACT', 'LAUNCH'];
    for (const mode of ['open', 'phone']) {
      expect(await codeOf(send('without-' + mode, mode))).toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
    }
    await send('desktop-only', 'desktop');
    expect(fx.posts('/local/v1/tasks').map(row => (row.body as { accessMode: string }).accessMode)).toEqual(['open', 'phone', 'desktop']);
  });

  it('forwards all three Grok branch modes and requires approval scope for delegation', async () => {
    const { access, devices } = harness();
    const device = devices.get('dev1')!;
    device.launchScopes = ['grok', 'pi'].map(engineId => ({ backendStoreId: STORE, projectId: 'p1', engineId }));
    fx.launchReply = { status: 200, body: { taskId: 'native-new1', engineId: 'grok' } };
    const branchSource = { backendStoreId: STORE, engineId: 'pi', sessionId: 'sess-1' };
    const send = (requestKey: string, accessMode: string, engineId = 'grok') => remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { requestKey, projectId: 'p1', engineId, optionsRevision: 'r1', instruction: 'ask', branchSource, accessMode }, requestKey);
    expect(await codeOf(send('wrong-branch', 'desktop', 'pi'))).toMatchObject({ status: 400 });
    for (const mode of ['phone', 'open']) await send('branch-' + mode, mode);
    device.actions = ['OBSERVE', 'CONTROL', 'INTERACT', 'LAUNCH'];
    for (const mode of ['phone', 'open']) {
      expect(await codeOf(send('denied-' + mode, mode))).toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
    }
    await send('branch-desktop', 'desktop');
    expect(fx.posts('/local/v1/branch-tasks').map(row => (row.body as { accessMode: string }).accessMode))
      .toEqual(['phone', 'open', 'desktop']);
  });

  it('forwards launch-picked access modes and rejects mode changes without approval scope', async () => {
    const path = `${ROOT}/${STORE}/tasks`;
    for (const accessMode of ['workspace', 'phone', 'open']) {
      const { access, devices } = harness();
      devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'sage-pi' }];
      fx.launchReply = { status: 200, body: { taskId: 'native-new1', engineId: 'sage-pi' } };
      const body = { requestKey: 'launch-' + accessMode, projectId: 'p1', engineId: 'sage-pi',
        optionsRevision: 'r1', instruction: 'Apply the selected mode', accessMode };
      await remote(access, 'POST', path, body, body.requestKey);
      expect(fx.posts('/local/v1/tasks').at(-1)?.body).toMatchObject({ accessMode, projectId: 'p1', engineId: 'sage-pi' });
    }
    const { access, devices } = harness();
    const pathWithApproval = `${ROOT}/${STORE}/tasks`;
    devices.get('dev1')!.actions = ['OBSERVE', 'CONTROL', 'INTERACT', 'LAUNCH'];
    expect(await codeOf(remote(access, 'POST', pathWithApproval,
      { requestKey: 'no-approve', projectId: 'p1', engineId: 'pi', optionsRevision: 'r1',
        instruction: 'needs phone approval', accessMode: 'phone' }, 'no-approve')))
      .toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
    expect(await codeOf(remote(access, 'POST', pathWithApproval + '/native-t1/commands',
      inputBody({ requestKey: 'mode', intent: 'ACCESS_MODE', accessMode: 'open' }), 'mode')))
      .toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
    expect(fx.posts('/local/v1/tasks/native-t1/commands')).toHaveLength(0);
  });

  it('changes mode only for a bound turn with launch, control and approval grants', async () => {
    const { access, devices } = harness();
    const path = `${ROOT}/${STORE}/tasks/native-t1/commands`;
    const change = (key: string) => remote(access, 'POST', path,
      inputBody({ requestKey: key, intent: 'ACCESS_MODE', accessMode: 'workspace' }), key);
    fx.tasks['native-t1']!.capabilities = { access_mode: true };
    await change('switch-1');
    expect(fx.posts('/local/v1/tasks/native-t1/commands').at(-1)?.body)
      .toMatchObject({ intent: 'ACCESS_MODE', accessMode: 'workspace' });
    devices.get('dev1')!.launchScopes = [];
    expect((await codeOf(change('switch-2'))).status).toEqual(403);
    expect(fx.posts('/local/v1/tasks/native-t1/commands')).toHaveLength(1);
  });

  it('batches only pending, authorized device inputs and observes desktop resolution', async () => {
    const { access } = harness();
    const read = (query: string) => remote(access, 'GET', ROOT + '/' + STORE + '/session-inputs', null, null, query);
    const pending = {inputRequestId:'q', state:'PENDING', method:'select', options:['a','b']};
    fx.pendingInputs['native-t1'] = [pending, {...pending, inputRequestId:'old', state:'EXPIRED'},
      {...pending, inputRequestId:'review', toolReview:{}}];
    access.controllerHandlesInput = (_, __, id) => id === 'review';
    const result = await read('task=native-t1&task=other');
    expect(result.body).toMatchObject({schemaVersion:'session-inputs/1', backendStoreId:STORE, items:[
      {taskId:'native-t1', status:200, facts:{taskId:'native-t1', backendStoreId:STORE}, inputs:[pending]},
      {taskId:'other', status:403},
    ]});
    expect((result.body as {items:unknown[]}).items[1]).not.toHaveProperty('facts');
    fx.pendingInputs['native-t1'] = [];
    expect((await read('task=native-t1')).body).toMatchObject({items:[{status:200, inputs:[]}]});
    for (const q of ['task=a&task=a','task=a&extra=b','task=a%2Fb',
      Array.from({length:9},(_,i) => 'task=t'+i).join('&')]) {
      await expect(read(q)).rejects.toBeInstanceOf(GatewayError);
    }
    fx.pendingInputs['native-t1'] = [{...pending, title:'a'.repeat(241000)}];
    expect((await read('task=native-t1')).body).toMatchObject({items:[{status:413,code:'RESPONSE_TOO_LARGE'}]});
  });

  it('command requests replay by Idempotency-Key without re-posting', async () => {
    const { access } = harness();
    const first = await remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: 'c-1', intent: 'STOP' }), 'c-1');
    const posts = fx.posts('/local/v1/tasks/native-t1/commands').length;
    const replay = await remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: 'c-1', intent: 'STOP' }), 'c-1');
    expect(replay.body).toEqual(first.body);
    expect(fx.posts('/local/v1/tasks/native-t1/commands').length).toBe(posts);
  });

  it.each([
    { operation: 'STOP', tail: '/commands', fields: { intent: 'STOP' } },
    { operation: 'INPUT_RESPONSE', tail: '/input-requests/original-question/responses', fields: { response: { confirmed: true } } },
  ])('reconciles $operation by the original key after the native round changes', async ({ operation, tail, fields }) => {
    const { access } = harness();
    const taskPath = `${ROOT}/${STORE}/tasks/native-t1`;
    const requestKey = 'lost-original-round';
    const body = inputBody({ requestKey, ...fields });
    fx.pendingInputs['native-t1'] = [{ inputRequestId: 'original-question', kind: 'confirm', state: 'PENDING' }];
    fx.dropReplyPath = tail;
    const first = await remote(access, 'POST', taskPath + tail, body, requestKey);
    expect(first.body).toMatchObject({ operation, state: 'UNKNOWN' });
    const posted = fx.posts(`/local/v1/tasks/native-t1${tail}`)[0]!;
    const sourceKey = (posted.body as Record<string, unknown>).requestKey as string;
    expect(sourceKey).toMatch(/^mobile-[a-f0-9]{64}$/);
    const receipt = { requestKey: sourceKey, taskId: 'native-t1', generation: 'g1', state: 'APPLIED' };
    fx.recoveryReplies[sourceKey] = { status: 200, body: receipt };
    Object.assign(fx.tasks['native-t1']!, { generation: 'g2', nativeTurnId: 'new-turn', currentCommandId: 'new-command' });
    fx.pendingInputs['native-t1'] = [{ inputRequestId: 'new-question', kind: 'confirm', state: 'PENDING' }];

    const recovered = await remote(access, 'GET', `${taskPath}/requests/${requestKey}`);
    expect(recovered.body).toMatchObject({ operation, state: 'OBSERVED' });
    const replay = await remote(access, 'POST', taskPath + tail, body, requestKey);
    expect(replay.body).toEqual(recovered.body);
    expect(fx.gets(`/local/v1/tasks/native-t1/interaction-requests/${sourceKey}`).length).toBeGreaterThanOrEqual(1);
    expect(fx.requests.filter(row => row.method === 'POST').map(row => row.url)).toEqual([`/local/v1/tasks/native-t1${tail}`]);
  });

  it('forwards model/effort on follow-up messages and keys drift on them', async () => {
    const { access } = harness();
    const out = await remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/messages`,
      inputBody({ requestKey: 'm-sw', kind: 'NATIVE_STEER', content: 'switch up', model: 'mimo-v2.6-pro', effort: 'high' }), 'm-sw');
    expect(out.status).toBe(200);
    const posted = fx.posts('/local/v1/tasks/native-t1/messages').at(-1)!.body as Record<string, unknown>;
    expect(posted.model).toBe('mimo-v2.6-pro');
    expect(posted.effort).toBe('high');
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/messages`,
      inputBody({ requestKey: 'm-sw', kind: 'NATIVE_STEER', content: 'switch up', model: 'other' }), 'm-sw')))
      .toEqual({ code: 'IDEMPOTENCY_PAYLOAD_MISMATCH', status: 409 });
    // Commands and input responses do not carry a model selection.
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: 'c-m', intent: 'STOP', model: 'x' }), 'c-m')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });

  it('rejects a pending Windows follow-up if INTERACT is revoked before dispatch', async () => {
    vi.stubEnv('DEVICE_GATEWAY_WINDOWS_LINK', '1');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { access, devices, transport, store } = harness();
    const identity = transport.identity.bind(transport);
    transport.identity = async (...args) => {
      const id = await identity(...args);
      if (store.list<DeviceRequest>('local-input').length) devices.get('dev1')!.actions = ['OBSERVE', 'LAUNCH'];
      return id;
    };
    const path = '/tasks/native-t1/messages';
    const result = remote(access, 'POST', ROOT + '/' + STORE + path,
      inputBody({ requestKey: 'revoke', kind: 'NATIVE_STEER', content: 'test' }), 'revoke');
    expect(await codeOf(result)).toMatchObject({code: 'DEVICE_SCOPE_DENIED', status: 403});
    expect(store.list<DeviceRequest>('local-input')[0]?.state).toBe('REJECTED');
    expect(fx.posts('/local/v1' + path)).toHaveLength(0);
  });

  it('sends NATIVE_STEER messages when the task advertises steer', async () => {
    const { access } = harness();
    const out = await remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/messages`,
      inputBody({ requestKey: 'm-1', kind: 'NATIVE_STEER', content: 'keep going' }), 'm-1');
    expect((out.body as Record<string, unknown>).operation).toBe('NATIVE_STEER');
    fx.tasks['native-t1']!.capabilities = { steer: false };
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/messages`,
      inputBody({ requestKey: 'm-2', kind: 'NATIVE_STEER', content: 'x' }), 'm-2')))
      .toEqual({ code: 'NATIVE_ACTION_UNSUPPORTED', status: 409 });
  });

  it('gates native text answers by explicit source contract and pending method', async () => {
    const { access } = harness();
    fx.pendingInputs['native-t1'] = [{ inputRequestId:'text-q', method:'input', state:'PENDING' }];
    const path = `${ROOT}/${STORE}/tasks/native-t1/input-requests/text-q/responses`;
    expect(await codeOf(remote(access,'POST',path,inputBody({requestKey:'text-old',response:{text:'Internal review'}}),'text-old'))).toEqual({code:'LOCAL_SOURCE_UPGRADE_REQUIRED',status:409});
    (fx.manifest as Record<string,unknown>).contracts=['worker-local/1','mac-native-input/1'];
    const answer=await remote(access,'POST',path,inputBody({requestKey:'text-ok',response:{text:'Internal review'}}),'text-ok');
    expect((answer.body as Record<string,unknown>).operation).toBe('INPUT_RESPONSE');
    (fx.manifest as Record<string,unknown>).contracts=['worker-local/1'];
    const replay=await remote(access,'POST',path,inputBody({requestKey:'text-ok',response:{text:'Internal review'}}),'text-ok');
    expect((replay.body as Record<string,unknown>).operation).toBe('INPUT_RESPONSE');
    (fx.manifest as Record<string,unknown>).contracts=['worker-local/1','mac-native-input/1'];
    fx.pendingInputs['native-t1'] = [{ inputRequestId:'text-q', method:'confirm', state:'PENDING' }];
    expect(await codeOf(remote(access,'POST',path,inputBody({requestKey:'text-wrong',response:{text:'x'}}),'text-wrong'))).toEqual({code:'NATIVE_INPUT_EXPIRED',status:409});
  });

  it('answers pending input requests and expires stale ones', async () => {
    const { access } = harness();
    fx.pendingInputs['native-t1'] = [
      { inputRequestId: 'ir-1', kind: 'confirm', state: 'PENDING', title: 'ok?' },
    ];
    const ok = await remote(access, 'POST',
      `${ROOT}/${STORE}/tasks/native-t1/input-requests/ir-1/responses`,
      inputBody({ requestKey: 'r-1', response: { confirmed: true } }), 'r-1');
    expect((ok.body as Record<string, unknown>).operation).toBe('INPUT_RESPONSE');
    const wire = fx.posts('/local/v1/tasks/native-t1/input-requests/ir-1/responses').at(-1)!.body as Record<string,unknown>;
    const key = wire.requestKey as string;
    const native = {taskId:'native-t1',requestKey:key,kind:'INPUT_RESPONSE',state:'DISPATCHING',
      request:{...wire,kind:'INPUT_RESPONSE',inputRequestId:'ir-1'}};
    const lookup = `${ROOT}/${STORE}/tasks/native-t1/requests/r-1`;
    fx.recoveryReplies[key] = {status:200,body:native};
    expect((await remote(access,'GET',lookup)).body).toMatchObject({source:{inputRequestId:'ir-1',state:'DISPATCHING'}});
    native.state = 'CONSUMED';
    expect((await remote(access,'GET',lookup)).body).toMatchObject({taskId:'native-t1',state:'OBSERVED',
      source:{inputRequestId:'ir-1',state:'ACKNOWLEDGED',nativeState:'CONSUMED'}});
    native.request.inputRequestId = 'different-question';
    expect(await codeOf(remote(access,'GET',lookup))).toEqual({code:'LOCAL_BINDING_MISMATCH',status:409});
    // ir-9 is not pending upstream → NATIVE_INPUT_EXPIRED.
    expect(await codeOf(remote(access, 'POST',
      `${ROOT}/${STORE}/tasks/native-t1/input-requests/ir-9/responses`,
      inputBody({ requestKey: 'r-9', response: { confirmed: true } }), 'r-9')))
      .toEqual({ code: 'NATIVE_INPUT_EXPIRED', status: 409 });
    // malformed response envelope → INVALID_REQUEST.
    expect(await codeOf(remote(access, 'POST',
      `${ROOT}/${STORE}/tasks/native-t1/input-requests/ir-1/responses`,
      inputBody({ requestKey: 'r-b', response: { confirmed: true, value: 'x' } }), 'r-b')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });
});

// ---- owner surface / signal -----------------------------------------------------

describe('LocalTaskAccess owner + signal', () => {
  it('ownerCatalog returns projects, engines and launched tasks', async () => {
    const { access } = harness();
    const out = await access.ownerCatalog();
    expect(out.backendStoreId).toBe(STORE);
    expect((out.projects as unknown[]).length).toBe(2);
    expect((out.engines as unknown[]).length).toBe(2);
  });

  it('linkTargets projects the catalog into the v2 targets vocabulary', () => {
    const { access } = harness();
    const catalog = {
      backendStoreId: 'b1',
      projects: [
        { projectId: 'p1', availability: 'AVAILABLE' },
        { projectId: 'p2', availability: 'UNAVAILABLE' },
      ],
      engines: [
        { engineId: 'pi', engineVersion: '2.0', version: '9', availability: 'AVAILABLE' },
        { engineId: 'macos', availability: 'AVAILABLE' },
        { engineId: 'codex', availability: 'UNAVAILABLE' },
      ],
      backends: [
        { backendStoreId: 'b1', projects: [{ projectId: 'p1' }],
          engines: [{ engineId: 'pi' }] },
        { backendStoreId: 'b2', projects: [{ projectId: 'p3' }],
          engines: [{ engineId: 'sage-pi' }] },
      ],
    };
    const out = access.linkTargets(catalog) as {
      schemaVersion: string; targets: Record<string, unknown>[] };
    expect(out.schemaVersion).toBe('link-targets/2');
    expect(out.targets).toEqual([
      { sourceKind: 'NATIVE', backendId: 'b1', projectId: 'p1',
        engineId: 'pi', capabilityRevision: '2.0|9' },
      { sourceKind: 'MAC_OWNED', backendId: 'b1', projectId: 'p1',
        engineId: 'macos', capabilityRevision: '1' },
      { sourceKind: 'NATIVE', backendId: 'b2', projectId: 'p3',
        engineId: 'sage-pi', capabilityRevision: '1' },
    ]);
  });

  it('revalidates completed inbox reads without waking a parked bridge, then observes a new turn', async () => {
    const { access, devices } = harness();
    const resource: Resource = { kind: 'WORKER_LOCAL', backendStoreId: STORE, taskId: 'native-t1' };
    const poll = () => access.signal(devices.get('dev1')!, resource, Date.now() + 5_000);
    const path = '/local/v1/tasks/native-t1';
    const task = fx.tasks['native-t1']!;
    fx.inboxRevision = 'commit-one';
    Object.assign(task, { state: 'SUCCEEDED', quiescent: true, inboxRevision: fx.inboxRevision });
    fx.outputs['native-t1'] = { text: 'first result' };
    const read = await poll();
    expect(read.signals[0]?.kind).toBe('RESULT_READY');
    read.signals.length = 0;
    expect((await poll()).signals[0]?.kind).toBe('RESULT_READY');
    for (const suffix of ['', '/input-requests', '/output']) expect(fx.gets(path + suffix)).toHaveLength(1);
    fx.inboxRevision = 'commit-two';
    Object.assign(task, { state: 'RUNNING', quiescent: false, inboxRevision: fx.inboxRevision });
    fx.pendingInputs['native-t1'] = [{ inputRequestId: 'new', state: 'PENDING' }];
    expect((await poll()).signals[0]?.kind).toBe('NEEDS_INPUT');
    await poll();
    expect(fx.gets(path)).toHaveLength(3);
  });

  it('signal() maps pending inputs and terminal states', async () => {
    const { access, devices } = harness();
    const device = devices.get('dev1')!;
    const resource: Resource = { kind: 'WORKER_LOCAL', backendStoreId: STORE, taskId: 'native-t1' };
    fx.pendingInputs['native-t1'] = [
      { inputRequestId: 'ir-1', state: 'PENDING', title: 'confirm?' },
    ];
    fx.tasks['native-t1']!.state = 'FAILED';
    const read = await access.signal(device, resource, Date.now() + 5_000);
    const kinds = read.signals.map((s) => s.kind);
    expect(kinds).toContain('NEEDS_INPUT');
    expect(kinds).toContain('ATTENTION_REQUIRED');
  });

  it('signal() preserves the absent turn on a pending input locator', async () => {
    const { access, devices } = harness();
    const device = devices.get('dev1')!;
    const resource: Resource = { kind: 'WORKER_LOCAL', backendStoreId: STORE, taskId: 'native-t1' };
    fx.pendingInputs['native-t1'] = [{ inputRequestId: 'ir-1', state: 'PENDING' }];
    fx.tasks['native-t1']!.nativeTurnId = null;

    const read = await access.signal(device, resource, Date.now() + 5_000);
    expect(read.signals.find(({ kind }) => kind === 'NEEDS_INPUT')?.subject).toMatchObject({
      inputRequestId: 'ir-1',
      generation: 'g1',
      nativeSessionId: 's1',
      nativeTurnId: null,
      targetCommandId: 'c3',
    });
  });
});

// ---- task-preflights + request history ---------------------------------------------

describe('LocalTaskAccess preflights + history', () => {
  it('POST task-preflights validates exact fields and returns the view', async () => {
    const { access } = harness();
    const out = await remote(access, 'POST', `${ROOT}/${STORE}/task-preflights`,
      { projectId: 'p1', engineId: 'pi' });
    expect(out.status).toBe(200);
    expect((out.body as Record<string, unknown>).backendStoreId).toBe(STORE);
    const posted = fx.posts('/local/v1/task-preflights').at(-1)!;
    expect(posted.body).toEqual({ projectId: 'p1', engineId: 'pi' });
    // Exact-fields + id() + launch scope all apply.
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/task-preflights`,
      { projectId: 'p1' }))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/task-preflights`,
      { projectId: 'p1', engineId: 'pi', extra: 1 }))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/task-preflights`,
      { projectId: 'p2', engineId: 'pi' }))).toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
  });

  it('limits unresolved dispatches while retaining completed requests', async () => {
    const { access, store } = harness();
    for (let i = 0; i < 2000; i++) {
      store.put('local-launch', `dev1:seed-${i}`, {
        deviceId: 'dev1', clientKey: `seed-${i}`, sourceKey: `sk-${i}`,
        backendStoreId: STORE, taskId: `t${i}`, operation: 'LAUNCH',
        hash: `h${i}`, grantRevision: 7, state: 'DISPATCHED',
      });
    }
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks`,
      { requestKey: 'k-new', projectId: 'p1', engineId: 'pi', optionsRevision: 'r1', instruction: 'x' }, 'k-new')))
      .toEqual({ code: 'LOCAL_REQUEST_HISTORY_LIMIT', status: 429 });
    // Completed receipts, including shared turns, must not block new work.
    const { access: access2, store: store2 } = harness();
    for (let i = 0; i < 128; i++) {
      store2.put('local-launch', `dev1:seed-${i}`, {
        deviceId: 'dev1', wire: {sharedSession: i % 2 === 0}, clientKey: `seed-${i}`, sourceKey: `sk-${i}`,
        backendStoreId: STORE, taskId: `t${i}`, operation: 'LAUNCH',
        hash: `h${i}`, grantRevision: 7, state: 'OBSERVED',
      });
    }
    const out = await remote(access2, 'POST', `${ROOT}/${STORE}/tasks`,
      { requestKey: 'k-new', projectId: 'p1', engineId: 'pi', optionsRevision: 'r1', instruction: 'x' }, 'k-new');
    expect(out.status).toBe(200);
    void store2;
  });
});

// ---- graphics ------------------------------------------------------------------------

const GFX_TASK = 'gfx-t1';
const gfxGuard = { generation: 'g1', nativeSessionId: 's1', segmentId: 'seg1', ownerEpoch: 'e1' };

function graphicsHarness() {
  const h = harness();
  const device = h.devices.get('dev1')!;
  device.actions = [...(device.actions ?? []), 'GRAPHICS_OBSERVE', 'GRAPHICS_CAPTURE'];
  device.launchScopes = [...(device.launchScopes ?? []),
    { backendStoreId: STORE, projectId: 'gproj', engineId: 'macos' }];
  device.resources = [...(device.resources ?? []),
    { kind: 'WORKER_LOCAL', backendStoreId: STORE, taskId: GFX_TASK }];
  fx.tasks[GFX_TASK] = {
    taskId: GFX_TASK, engineId: 'macos', projectId: 'gproj', state: 'RUNNING',
    recipeID: 'mac.app-workflow/1',
    generation: 'g1', nativeSessionId: 's1', segmentId: 'seg1', ownerEpoch: 'e1',
    graphicsObservationValid: true, graphicsObservationRevision: 'rev-7',
    graphicsProfile: { id: 'gproj' },
    remoteGraphicsEnabled: true,
  };
  (fx.manifest as Record<string, unknown>).contracts = ['worker-local/1', 'mac-graphics/1'];
  fx.preflightReplies['gproj|macos'] = {
    status: 200,
    body: {
      projectId: 'gproj', engineId: 'macos', profileId: 'MAC_MANAGED',
      profileHome: null, loadsUserExtensions: false, hasUncommittedChanges: false,
      workingCopyPolicy: 'REGISTERED_TARGET_ONLY', headRevision: null, treeRevision: null,
      registryDigest: 'a'.repeat(64), optionsRevision: 'r9',
      macProfile: {
        recipeID: 'mac.app-workflow/1', remoteGraphicsEnabled: true,
        graphicsProfile: { id: 'gproj' },
      },
    },
  };
  return h;
}

describe('LocalTaskAccess graphics', () => {
  it('POST observe dispatches to the exact upstream tail and recovers by request key', async () => {
    const { access, store } = graphicsHarness();
    const out = await remote(access, 'POST', `${ROOT}/${STORE}/tasks/${GFX_TASK}/graphics/observe`,
      { requestKey: 'k-g1', guard: gfxGuard }, 'k-g1');
    expect(out.status).toBe(200);
    const posted = fx.posts(`/local/v1/tasks/${GFX_TASK}/graphics/observe`).at(-1)!;
    // The upstream sees the deterministic source key, not the client key.
    expect((posted.body as Record<string, unknown>).requestKey).toMatch(/^mobile-[a-f0-9]{64}$/);
    const view = out.body as Record<string, unknown>;
    expect(view.operation).toBe('GRAPHICS_OBSERVE');
    expect(view.state).toBe('OBSERVED');
    expect(view.sourceRequestKey).toMatch(/^mobile-[a-f0-9]{64}$/);
    const ledger = store.get<Record<string, unknown>>('local-graphics', 'dev1:k-g1')!;
    expect(ledger.operation).toBe('GRAPHICS_OBSERVE');
    // Replay the same key → recoverGraphics → upstream interaction-requests GET.
    const sourceKey = ledger.sourceKey as string;
    const replay = await remote(access, 'POST', `${ROOT}/${STORE}/tasks/${GFX_TASK}/graphics/observe`,
      { requestKey: 'k-g1', guard: gfxGuard }, 'k-g1');
    expect(replay.status).toBe(200);
    const recovery = fx.gets(`/local/v1/tasks/${GFX_TASK}/interaction-requests/${sourceKey}`).at(-1);
    expect(recovery).toBeDefined();
    // Explicit recovery route reaches the same tail.
    const recovered = await remote(access, 'GET', `${ROOT}/${STORE}/tasks/${GFX_TASK}/graphics/requests/k-g1`);
    expect(recovered.status).toBe(200);
    // Payload drift under the same key is rejected before any upstream call.
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/${GFX_TASK}/graphics/observe`,
      { requestKey: 'k-g1', guard: { ...gfxGuard, generation: 'g2' } }, 'k-g1')))
      .toEqual({ code: 'IDEMPOTENCY_PAYLOAD_MISMATCH', status: 409 });
  });

  it('rejects stale guards, stale observation revisions and missing actions', async () => {
    const { access } = graphicsHarness();
    const captureBody = {
      requestKey: 'k-c1', guard: gfxGuard, observationRevision: 'rev-7',
    };
    // Stale guard → NATIVE_TARGET_CHANGED.
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/${GFX_TASK}/graphics/capture`,
      { ...captureBody, guard: { ...gfxGuard, ownerEpoch: 'e2' } }, 'k-c1')))
      .toEqual({ code: 'NATIVE_TARGET_CHANGED', status: 409 });
    // Stale observationRevision → NATIVE_TARGET_CHANGED.
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/${GFX_TASK}/graphics/capture`,
      { ...captureBody, observationRevision: 'rev-6' }, 'k-c1')))
      .toEqual({ code: 'NATIVE_TARGET_CHANGED', status: 409 });
    // GRAPHICS_ACT requires CONTROL + action scope; device lacks GRAPHICS_ACT.
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/${GFX_TASK}/graphics/actions`,
      { requestKey: 'k-a1', guard: gfxGuard, observationRevision: 'rev-7',
        action: 'press', elementIdentifier: 'btn-1' }, 'k-a1')))
      .toEqual({ code: 'DEVICE_SCOPE_DENIED', status: 403 });
    // Query is never allowed on graphics routes.
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/${GFX_TASK}/graphics/observations`,
      null, null, 'limit=1'))).toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });
});

// ---- artifacts -----------------------------------------------------------------------

describe('LocalTaskAccess artifacts', () => {
  const bytes = Buffer.from('hello artifact', 'utf8');
  const b64 = bytes.toString('base64');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const artifactId = `file-${sha}`;

  it('verifies bytes, sha256 and the published listing before returning the view', async () => {
    const { access } = harness();
    fx.artifactItems[`native-t1|${artifactId}`] = {
      status: 200,
      body: { artifactId, encoding: 'base64', bytes: b64, sha256: sha, path: 'out/report.bin' },
    };
    fx.artifactLists['native-t1'] = {
      status: 200,
      body: { items: [{ artifactId, status: 'AVAILABLE', path: 'out/report.bin', sha256: sha, size: bytes.length }] },
    };
    const out = await remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/artifacts/${artifactId}`);
    expect(out.status).toBe(200);
    // The listing re-read hit the exact upstream tail.
    expect(fx.gets('/local/v1/tasks/native-t1/artifacts').length).toBeGreaterThan(0);
  });

  it('verifies bounded chunk offsets and source manifest before forwarding', async () => {
    const { access } = harness();
    const piece = Buffer.alloc(262144, 65), total = 700001;
    const digest = 'a'.repeat(64), chunkId = `file-${'b'.repeat(64)}`;
    const key = `native-t1|${chunkId}/chunks/${digest}/0`;
    const chunk = { schemaVersion: 'mac-artifact-chunk/1', taskId: 'native-t1', artifactId: chunkId, sha256: digest, offset: 0, sizeBytes: String(total), chunkSHA256: createHash('sha256').update(piece).digest('hex'), encoding: 'base64', bytes: piece.toString('base64') };
    fx.artifactItems[key] = { status: 200, body: chunk };
    fx.artifactLists['native-t1'] = { status: 200, body: { items: [{ artifactId: chunkId, status: 'AVAILABLE_CHUNKED', transferMode: 'CHUNKS_V1', sha256: digest, sizeBytes: String(total) }] } };
    const path = `${ROOT}/${STORE}/tasks/native-t1/artifacts/${chunkId}/chunks/${digest}/0`;
    expect(((await remote(access, 'GET', path)).body as Record<string, unknown>).chunkSHA256).toBe(chunk.chunkSHA256);
    fx.artifactItems[key] = { status: 200, body: { ...chunk, offset: 1 } };
    expect(await codeOf(remote(access, 'GET', path))).toEqual({ code: 'LOCAL_ARTIFACT_INVALID', status: 502 });
    fx.artifactItems[key] = { status: 200, body: chunk };
    fx.artifactLists['native-t1'] = { status: 200, body: { items: [] } };
    expect(await codeOf(remote(access, 'GET', path))).toEqual({ code: 'LOCAL_ARTIFACT_CHANGED', status: 409 });
  });

  it('fails LOCAL_ARTIFACT_CHANGED on tampered bytes or a drifted listing', async () => {
    const { access } = harness();
    const good = { artifactId, encoding: 'base64', bytes: b64, sha256: sha, path: 'out/report.bin' };
    fx.artifactLists['native-t1'] = {
      status: 200,
      body: { items: [{ artifactId, status: 'AVAILABLE', path: 'out/report.bin', sha256: sha, size: bytes.length }] },
    };
    // sha256 does not match the decoded bytes.
    fx.artifactItems[`native-t1|${artifactId}`] = {
      status: 200, body: { ...good, bytes: Buffer.from('tampered').toString('base64') },
    };
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/artifacts/${artifactId}`)))
      .toEqual({ code: 'LOCAL_ARTIFACT_CHANGED', status: 409 });
    // Listing drift (different path) → changed, not missing.
    fx.artifactItems[`native-t1|${artifactId}`] = { status: 200, body: good };
    fx.artifactLists['native-t1'] = {
      status: 200,
      body: { items: [{ artifactId, status: 'AVAILABLE', path: 'other.bin', sha256: sha, size: bytes.length }] },
    };
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/artifacts/${artifactId}`)))
      .toEqual({ code: 'LOCAL_ARTIFACT_CHANGED', status: 409 });
    // Unknown artifact id → the upstream 404 propagates its own code.
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/artifacts/${'b'.repeat(64)}`)))
      .toEqual({ code: 'NOT_FOUND', status: 404 });
    // A 2xx reply that violates the artifact binding → LOCAL_ARTIFACT_INVALID.
    fx.artifactItems[`native-t1|${artifactId}`] = {
      status: 200, body: { artifactId, encoding: 'binary', bytes: b64, sha256: sha, path: 'out/report.bin' },
    };
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1/artifacts/${artifactId}`)))
      .toEqual({ code: 'LOCAL_ARTIFACT_INVALID', status: 502 });
  });
});

describe('native material upload routing', () => {
  it('binds upload forwarding to the authenticated device revision', async () => {
    const {access}=harness();
    if (fx.manifest && typeof fx.manifest !== 'string') fx.manifest.contracts=['mac-material-uploads/1'];
    const body={requestKey:'material-key',name:'source.txt',sizeBytes:'12'};
    const out=await remote(access,'POST',`${ROOT}/${STORE}/tasks/native-t1/uploads`,body,'material-key');
    const expected=createHash('sha256').update('material|dev1|7').digest('hex');
    expect((out.body as Record<string,unknown>).principal).toBe(expected);
    const calls=fx.requests.filter(r=>r.method==='POST'&&r.url.endsWith('/uploads'));
    expect(calls).toHaveLength(1);expect(calls[0]?.body).toMatchObject({...body,principal:expected});
    await expect(remote(access,'POST',`${ROOT}/${STORE}/tasks/native-t1/uploads`,{...body,principal:'forged'},'material-key')).rejects.toMatchObject({code:'INVALID_REQUEST'});
  });
  it('refuses material writes when the source has no upload contract', async () => {
    const {access}=harness();
    if (fx.manifest && typeof fx.manifest !== 'string') fx.manifest.contracts=[];
    await expect(remote(access,'POST',`${ROOT}/${STORE}/tasks/native-t1/uploads`,{requestKey:'old-host'},'old-host')).rejects.toMatchObject({code:'LOCAL_SOURCE_UPGRADE_REQUIRED'});
    expect(fx.requests.filter(r=>r.method==='POST' && r.url.includes('/uploads'))).toHaveLength(0);
  });
  it('lists and cancels only the authorized material principal', async () => {
    const {access}=harness();
    if (fx.manifest && typeof fx.manifest !== 'string') fx.manifest.contracts=['mac-material-uploads/1','mac-material-upload-lifecycle/1'];
    await remote(access,'GET',`${ROOT}/${STORE}/tasks/native-t1/uploads`,null,null);
    await remote(access,'POST',`${ROOT}/${STORE}/tasks/native-t1/uploads/upload-id/cancel`,{requestKey:'cancel-key'},'cancel-key');
    const sent=fx.requests.filter(r=>r.method==='POST' && r.url.includes('/cancel'));
    expect(sent).toHaveLength(1);expect(sent[0]?.body).toMatchObject({principal:createHash('sha256').update('material|dev1|7').digest('hex')});
  });
  it('requires task scope and INTERACT before forwarding material bytes', async () => {
    const {access,devices}=harness();
    devices.get('dev1')!.actions=['OBSERVE'];
    await expect(remote(access,'POST',`${ROOT}/${STORE}/tasks/native-t1/uploads`,{requestKey:'k'},'k')).rejects.toBeInstanceOf(GatewayError);
    expect(fx.requests.filter(r=>r.url.includes('/uploads'))).toHaveLength(0);
    await expect(remote(access,'GET',`${ROOT}/${STORE}/tasks/foreign/uploads/id`,null,null)).rejects.toBeInstanceOf(GatewayError);
  });
});

describe('native workspace uploads + CONTINUE', () => {
  const uploadSourceKey = (clientKey: string, revision = 7): string =>
    'upload-' + hash(`host1|dev1|${revision}|${STORE}|p1|${clientKey}`);
  const pausedTask = (): Record<string, unknown> => ({
    taskId: 'native-t1', projectId: 'p1', recipeID: 'mac.native-work/1',
    nativeWorkSpec: { engine: 'OWNED_FRAMEWORK' },
    state: 'PAUSED_MATERIALS', materialPauseReady: true, quiescent: true, runtimeActive: false,
    generation: 'g1', nativeSessionId: 's1', nativeTurnId: 't9', currentCommandId: 'c3',
    capabilities: { continue: true },
  });

  it('forwards begin under the derived source key and returns the client key view', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'macos' }];
    const result = await remote(access, 'POST', `${ROOT}/${STORE}/workspaces/p1/uploads/k1`,
      { requestKey: 'k1-begin', name: 'notes.md', sizeBytes: 4, sha256: 'a'.repeat(64) }, 'k1-begin');
    expect(result.status).toBe(200);
    const sourceKey = uploadSourceKey('k1');
    const posts = fx.posts(`/local/v1/native/v1/workspaces/p1/uploads/${sourceKey}`);
    expect(posts).toHaveLength(1);
    expect((posts[0]!.body as Record<string, unknown>).requestKey).toBe(`${sourceKey}-begin`);
    const view = result.body as Record<string, unknown>;
    expect(view.uploadKey).toBe('k1');
    expect(view.backendStoreId).toBe(STORE);
    expect(view.workspaceRef).toBe('p1');
    expect(view.state).toBe('OPEN');
  });

  it('chunks and seal share the source key with suffixed request keys', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'macos' }];
    const data = Buffer.from('data');
    const digest = createHash('sha256').update(data).digest('hex');
    await remote(access, 'POST', `${ROOT}/${STORE}/workspaces/p1/uploads/k2/chunks`,
      { requestKey: 'k2-chunk-0', offset: 0, sha256: digest, dataBase64: data.toString('base64') }, 'k2-chunk-0');
    const sealed = await remote(access, 'POST', `${ROOT}/${STORE}/workspaces/p1/uploads/k2/seal`,
      { requestKey: 'k2-seal' }, 'k2-seal');
    const sourceKey = uploadSourceKey('k2');
    const chunks = fx.posts(`/local/v1/native/v1/workspaces/p1/uploads/${sourceKey}/chunks`);
    const seals = fx.posts(`/local/v1/native/v1/workspaces/p1/uploads/${sourceKey}/seal`);
    expect(chunks).toHaveLength(1);
    expect((chunks[0]!.body as Record<string, unknown>).requestKey).toBe(`${sourceKey}-chunk-0`);
    expect(seals).toHaveLength(1);
    expect((sealed.body as Record<string, unknown>).uploadKey).toBe('k2');
    expect((sealed.body as Record<string, unknown>).state).toBe('SEALED');
  });

  it('reads the upload view without a request body', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'macos' }];
    const result = await remote(access, 'GET', `${ROOT}/${STORE}/workspaces/p1/uploads/k4`);
    expect(result.status).toBe(200);
    const view = result.body as Record<string, unknown>;
    expect(view.uploadKey).toBe('k4');
    expect(view.state).toBe('SEALED');
    expect(fx.gets(`/local/v1/native/v1/workspaces/p1/uploads/${uploadSourceKey('k4')}`)).toHaveLength(1);
  });

  it('rejects invalid descriptors, mismatched keys and denied launch scope', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'macos' }];
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/workspaces/p1/uploads/k3`,
      { requestKey: 'k3-begin', name: 'evil.sh', sizeBytes: 4, sha256: 'a'.repeat(64) }, 'k3-begin')))
      .toEqual({ code: 'INVALID_MATERIAL', status: 400 });
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/workspaces/p1/uploads/k3`,
      { requestKey: 'k3-begin', name: 'ok.md', sizeBytes: 4, sha256: 'a'.repeat(64) }, 'wrong')))
      .toEqual({ code: 'IDEMPOTENCY_KEY_MISMATCH', status: 400 });
    devices.get('dev1')!.actions = ['OBSERVE', 'CONTROL'];
    await expect(remote(access, 'POST', `${ROOT}/${STORE}/workspaces/p1/uploads/k3`,
      { requestKey: 'k3-begin', name: 'ok.md', sizeBytes: 4, sha256: 'a'.repeat(64) }, 'k3-begin'))
      .rejects.toMatchObject({ code: 'DEVICE_SCOPE_DENIED' });
  });

  it('CONTINUE verifies each sealed upload and rewrites them to source keys', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'macos' }];
    fx.tasks['native-t1'] = pausedTask();
    const result = await remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: 'cont-1', intent: 'CONTINUE', sealedUploadKeys: ['mat-1', 'mat-2'] }), 'cont-1');
    expect(result.status).toBe(200);
    const expected = ['mat-1', 'mat-2'].map((item) => uploadSourceKey(item));
    for (const upload of expected) {
      expect(fx.gets(`/local/v1/native/v1/workspaces/p1/uploads/${upload}`).length).toBeGreaterThanOrEqual(1);
    }
    const posts = fx.posts('/local/v1/tasks/native-t1/commands');
    expect(posts).toHaveLength(1);
    const wire = posts[0]!.body as Record<string, unknown>;
    expect(wire.sealedUploadKeys).toEqual(expected);
    const view = result.body as Record<string, unknown>;
    expect(view.operation).toBe('CONTINUE');
    expect(view.sourceRequestKey).toBe(wire.requestKey);
    expect(view.requestKey).toBe('cont-1');
  });

  it('requires the material pause, sealed evidence and a CONTINUE intent', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.launchScopes = [{ backendStoreId: STORE, projectId: 'p1', engineId: 'macos' }];
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: 'bad-1', intent: 'PAUSE', sealedUploadKeys: ['m1'] }), 'bad-1')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: 'bad-2', intent: 'CONTINUE', sealedUploadKeys: ['m1', 'm1'] }), 'bad-2')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
    fx.tasks['native-t1'] = { ...pausedTask(), state: 'RUNNING', quiescent: false, materialPauseReady: false };
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: 'bad-3', intent: 'CONTINUE', sealedUploadKeys: ['m1'] }), 'bad-3')))
      .toEqual({ code: 'MATERIAL_PAUSE_REQUIRED', status: 409 });
    fx.tasks['native-t1'] = pausedTask();
    const open = uploadSourceKey('m2');
    fx.workspaceUploads[open] = {
      status: 200,
      body: {
        schemaVersion: 'mac-material-upload/1', uploadKey: open, workspaceRef: 'p1',
        name: 'n.md', sizeBytes: 4, sha256: 'a'.repeat(64), nextOffset: 0, state: 'OPEN',
      },
    };
    expect(await codeOf(remote(access, 'POST', `${ROOT}/${STORE}/tasks/native-t1/commands`,
      inputBody({ requestKey: 'bad-4', intent: 'CONTINUE', sealedUploadKeys: ['m2'] }), 'bad-4')))
      .toEqual({ code: 'MATERIAL_UPLOAD_UNCONFIRMED', status: 409 });
    expect(fx.posts('/local/v1/tasks/native-t1/commands')).toHaveLength(0);
  });
});

describe('task-bound material uploads (material-upload/1)', () => {
  const matRoot = `${ROOT}/${STORE}/projects/p1/material-uploads`;
  const sourceKey = (clientKey: string): string =>
    'mat-' + hash(`host1|dev1|7|${STORE}|p1|${clientKey}`);
  const beginBody = (key: string) => ({
    requestKey: `${key}-begin`, uploadKey: key,
    target: { taskId: 'native-t1' }, name: 'qr.png', mediaType: 'image/png',
    sizeBytes: 4, sha256: 'b'.repeat(64),
  });

  it('seals a local Markdown snapshot without shipping bytes to the caller and checks both scopes', async () => {
    const { access, devices } = harness();
    devices.get('dev1')!.launchScopes!.push({backendStoreId:STORE, projectId:'desktop-project', engineId:'codex-desktop'});
    const localSession = { backendStoreId:STORE, sessionId:'sess-1', engine:'codex-desktop',
      projectId:'desktop-project', count:'all', online:true };
    const body = { uploadKey:'up2', requestKey:'up2-begin', target:{ projectId:'p1', engineId:'pi' }, localSession };
    const origin = 'xho.YQ.xst-' + 'a'.repeat(40);
    access.handoffLink = { handoffStatus: () => ({enabled:true}), handoffOrigin: () => origin };
    const sealed = await remote(access, 'POST', matRoot, body, body.requestKey);
    expect(sealed.body).toMatchObject({uploadKey:'up2',target:body.target,state:'SEALED',origin,handoffReady:true,sha256:hash('ab')});
    expect(sealed.body).not.toHaveProperty('dataBase64');
    const denied = { ...body, localSession: { ...localSession, projectId:'another' } };
    expect(await codeOf(remote(access,'POST',matRoot,denied,body.requestKey))).toMatchObject({status:403});
    const wrong = { ...body, target: {...body.target,projectId:'another'} };
    expect(await codeOf(remote(access,'POST',matRoot,wrong,body.requestKey))).toMatchObject({status:400});
  });

  it('forwards begin/chunk/seal with namespace-rewritten keys', async () => {
    const { access } = harness();
    const begun = await remote(access, 'POST', matRoot, beginBody('up1'), 'up1-begin');
    expect(begun.status).toBe(200);
    const sk = sourceKey('up1');
    const posts = fx.posts('/local/v1/material-uploads');
    expect(posts).toHaveLength(1);
    const wire = posts[0]!.body as Record<string, unknown>;
    expect(wire.uploadKey).toBe(sk);
    expect(wire.requestKey).toBe(`${sk}-begin`);
    expect(wire.target).toEqual({ taskId: 'native-t1' });

    const data = Buffer.from('data');
    const digest = createHash('sha256').update(data).digest('hex');
    const chunked = await remote(access, 'PUT', `${matRoot}/up1/chunks/0`,
      { requestKey: 'up1-chunk-0', chunkDigest: digest, dataBase64: data.toString('base64') }, 'up1-chunk-0');
    expect(chunked.status).toBe(200);
    const chunks = fx.posts(`/local/v1/material-uploads/${sk}/chunks/0`);
    expect(chunks).toHaveLength(1);
    expect((chunks[0]!.body as Record<string, unknown>).requestKey).toBe(`${sk}-chunk-0`);

    const sealed = await remote(access, 'POST', `${matRoot}/up1/seal`,
      { requestKey: 'up1-seal', sha256: 'b'.repeat(64) }, 'up1-seal');
    expect(sealed.status).toBe(200);
    expect((sealed.body as Record<string, unknown>).materialRef).toBe(`material://${sk}`);
    expect((sealed.body as Record<string, unknown>).uploadKey).toBe('up1');
  });

  it('reads and cancels through the derived source key', async () => {
    const { access } = harness();
    const read = await remote(access, 'GET', `${matRoot}/up2`);
    expect((read.body as Record<string, unknown>).uploadKey).toBe('up2');
    expect(fx.gets(`/local/v1/material-uploads/${sourceKey('up2')}`)).toHaveLength(1);
    const del = await remote(access, 'DELETE', `${matRoot}/up2`, null, null);
    expect(del.status).toBe(200);
    const cancels = fx.posts(`/local/v1/material-uploads/${sourceKey('up2')}/cancel`);
    expect(cancels).toHaveLength(1);
    expect((cancels[0]!.body as Record<string, unknown>).requestKey)
      .toBe(`${sourceKey('up2')}-cancel`);
  });

  it('rejects bad descriptors, wrong chunk digest, key drift and missing scope', async () => {
    const { access, devices } = harness();
    expect(await codeOf(remote(access, 'POST', matRoot,
      { ...beginBody('up3'), name: 'evil/x.png' }, 'up3-begin')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
    expect(await codeOf(remote(access, 'POST', matRoot,
      { ...beginBody('up3'), sha256: 'not-hex' }, 'up3-begin')))
      .toEqual({ code: 'INVALID_MATERIAL', status: 400 });
    expect(await codeOf(remote(access, 'POST', matRoot,
      { ...beginBody('up3'), target: {} }, 'up3-begin')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
    expect(await codeOf(remote(access, 'PUT', `${matRoot}/up3/chunks/0`,
      { requestKey: 'up3-chunk-0', chunkDigest: 'x'.repeat(64), dataBase64: Buffer.from('data').toString('base64') }, 'up3-chunk-0')))
      .toEqual({ code: 'INVALID_MATERIAL_CHUNK', status: 400 });
    expect(await codeOf(remote(access, 'PUT', `${matRoot}/up3/chunks/0`,
      { requestKey: 'up3-chunk-0', chunkDigest: createHash('sha256').update('data').digest('hex'),
        dataBase64: Buffer.from('data').toString('base64') }, 'wrong')))
      .toEqual({ code: 'IDEMPOTENCY_KEY_MISMATCH', status: 400 });
    devices.get('dev1')!.launchScopes = [];
    await expect(remote(access, 'POST', matRoot, beginBody('up3'), 'up3-begin'))
      .rejects.toMatchObject({ code: 'DEVICE_SCOPE_DENIED' });
  });

  it('rejects chunk offsets that are not plain integers', async () => {
    const { access } = harness();
    expect(await codeOf(remote(access, 'PUT', `${matRoot}/up4/chunks/-1`,
      { requestKey: 'up4-chunk--1', chunkDigest: 'x'.repeat(64), dataBase64: 'ZA==' }, 'up4-chunk--1')))
      .toEqual({ code: 'INVALID_REQUEST', status: 400 });
  });
});

// ---- multi-backend routing --------------------------------------------------

/**
 * Two registered worker-local rows (the primary host plus a per-engine
 * companion): the path's backend storeId selects the upstream.
 * `managed-pi` is listed first to prove the primary is kept by connectionId,
 * not by registry ordering.
 */
function multiHarness(piUrl: string = baseUrl2) {
  fx.reset();
  fx2.reset();
  fx2.storeId = PI;
  const devices = new Map<string, Device>([['dev1', makeDevice()]]);
  const device = devices.get('dev1')!;
  device.resources = [...(device.resources ?? []), { kind: 'WORKER_LOCAL', backendStoreId: PI, taskId: 'pi-t1' }];
  device.launchScopes = [...(device.launchScopes ?? []), { backendStoreId: PI, projectId: 'p1', engineId: 'pi' }];
  const auth = new Auth(devices);
  const store = new Store();
  const rows: ConnectionRowLite[] = [
    { connectionId: 'managed-pi', kind: 'worker-local', baseUrl: piUrl, tokenRef: 'tok1' },
    { connectionId: 'this-mac', kind: 'worker-local', baseUrl, tokenRef: 'tok1' },
  ];
  const registry = {
    getConnection: (id: string) => rows.find((r) => r.connectionId === id),
    listConnections: () => rows,
  };
  const transport = new LocalTransport(registry, (ref) => (ref === 'tok1' ? TOKEN : undefined), fetch, 'this-mac');
  const access = new LocalTaskAccess(auth, transport, store);
  return { devices, store, transport, access };
}

describe('LocalTaskAccess multi-backend routing', () => {
  it('workerLocal() resolves the configured primary, not the first row', () => {
    const { transport } = multiHarness();
    expect(transport.workerLocal().connectionId).toBe('this-mac');
  });

  it('routes task reads to the host whose storeId matches the path backend', async () => {
    const { access } = multiHarness();
    const out = await remote(access, 'GET', `${ROOT}/${PI}/tasks/pi-t1`);
    expect(out.status).toBe(200);
    expect((out.body as Record<string, unknown>).backendStoreId).toBe(PI);
    expect(fx2.gets('/local/v1/tasks/pi-t1').length).toBeGreaterThanOrEqual(1);
    expect(fx.gets('/local/v1/tasks/pi-t1')).toHaveLength(0);
  });

  it('launches on the engine backend and appends the grant for that store', async () => {
    const { access, devices } = multiHarness();
    const out = await remote(access, 'POST', `${ROOT}/${PI}/tasks`,
      { requestKey: 'k1', projectId: 'p1', engineId: 'pi', optionsRevision: 'r1', instruction: 'go' }, 'k1');
    expect(out.status).toBe(200);
    expect(fx2.posts('/local/v1/tasks')).toHaveLength(1);
    expect(fx.posts('/local/v1/tasks')).toHaveLength(0);
    expect(scopeContains(devices.get('dev1')!, 'WORKER_LOCAL', PI, 'native-new1')).toBe(true);
  });

  it('fails IDENTITY_CHANGED when no registered host claims the backend store', async () => {
    const { access, devices } = multiHarness();
    const device = devices.get('dev1')!;
    device.resources = [...(device.resources ?? []), { kind: 'WORKER_LOCAL', backendStoreId: 'ghost-store', taskId: 'gx' }];
    expect(await codeOf(remote(access, 'GET', `${ROOT}/ghost-store/tasks/gx`)))
      .toEqual({ code: 'LOCAL_SOURCE_IDENTITY_CHANGED', status: 409 });
  });

  it('fails IDENTITY_CHANGED when the matched host claims a different store', async () => {
    const { access } = multiHarness();
    fx2.identityQueue.push('renamed-store');
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${PI}/tasks/pi-t1`)))
      .toEqual({ code: 'LOCAL_SOURCE_IDENTITY_CHANGED', status: 409 });
  });

  it('reports an unreachable engine backend while the primary keeps serving', async () => {
    const { access } = multiHarness('http://127.0.0.1:1');
    expect(await codeOf(remote(access, 'GET', `${ROOT}/${PI}/tasks/pi-t1`)))
      .toEqual({ code: 'LOCAL_SOURCE_UNAVAILABLE', status: 503 });
    const out = await remote(access, 'GET', `${ROOT}/${STORE}/tasks/native-t1`);
    expect(out.status).toBe(200);
  });

  it('ownerCatalog merges every reachable backend with the primary first', async () => {
    const { access } = multiHarness();
    const catalog = await access.ownerCatalog();
    expect(catalog.backendStoreId).toBe(STORE);
    const backends = catalog.backends as { backendStoreId: string }[];
    expect(backends.map((b) => b.backendStoreId)).toEqual([STORE, PI]);
  });

  it('options serve the catalog of the backend named in the path', async () => {
    const { access } = multiHarness();
    const out = await remote(access, 'GET', `${ROOT}/${PI}/options`);
    expect(out.status).toBe(200);
    const body = out.body as Record<string, unknown>;
    expect(body.backendStoreId).toBe(PI);
    expect((body.projects as Record<string, unknown>[]).map((p) => p.projectId)).toEqual(['p1']);
    expect((body.engines as Record<string, unknown>[]).map((e) => e.engineId)).toEqual(['pi']);
    expect((body.launchScopes as unknown[]).length).toBe(2);
  });

  it('owner scope validation accepts launch scopes for engine backends', async () => {
    const { access } = multiHarness();
    await expect(access.validateOwnerResources([], [{ backendStoreId: PI, projectId: 'p1', engineId: 'pi' }]))
      .resolves.toBeUndefined();
    expect(fx2.posts('/local/v1/task-preflights')).toHaveLength(1);
    expect(fx.posts('/local/v1/task-preflights')).toHaveLength(0);
  });

  it('reports explicit messages before a running task completes', async () => {
    const { access, devices } = multiHarness();
    fx2.tasks['pi-t1'] = {taskId:'pi-t1', state:'RUNNING', phoneMessages:[
      {id:'msg-12345678-1234-1234-1234-123456789abc', text:'Build complete'},
      {id:'bad', text:'ignore'}]};
    const read = await access.signal(devices.get('dev1')!,
      {kind:'WORKER_LOCAL',backendStoreId:PI,taskId:'pi-t1'}, Date.now()+5000);
    expect(read.signals.map(row=>row.title)).toEqual(['Build complete']);
  });

  it('signal reads from the backend named by the resource', async () => {
    const { access, devices } = multiHarness();
    const read = await access.signal(
      devices.get('dev1')!,
      { kind: 'WORKER_LOCAL', backendStoreId: PI, taskId: 'pi-t1' },
      Date.now() + 5_000);
    expect(read.verifiedKinds.has('RESULT_READY')).toBe(true);
    expect(fx2.gets('/local/v1/tasks/pi-t1').length).toBeGreaterThanOrEqual(1);
    expect(fx.gets('/local/v1/tasks/pi-t1')).toHaveLength(0);
  });
});

describe('retired task sources', () => {
  const old = { kind: 'WORKER_LOCAL', backendStoreId: 'old', taskId: 'old-task' };

  it('keeps read-only grants, skips absent stores and rediscovers them without changing the grant', async () => {
    const { access, devices } = harness();
    const device = devices.get('dev1')!;
    device.launchScopes = [];
    device.resources!.unshift(old);
    const index = await remote(access, 'GET', ROOT);
    expect(index.body).toMatchObject({
      resources: [{ backendStoreId: STORE }], unavailableBackendStoreIds: ['old'],
    });
    expect(device.resources).toHaveLength(2);
    expect(await codeOf(remote(access, 'GET', ROOT + '/old/tasks/old-task')))
      .toEqual({ status: 409, code: 'LOCAL_SOURCE_IDENTITY_CHANGED' });
    fx.storeId = 'old';
    expect((await remote(access, 'GET', ROOT)).body).toMatchObject({ resources: [old] });
  });

  it('does not infer retirement when identity probing fails', async () => {
    const { access, devices, transport } = multiHarness();
    devices.get('dev1')!.resources!.push(old);
    transport.identity = async () => { throw new Error('offline'); };
    expect((await remote(access, 'GET', ROOT)).body).toMatchObject({
      resources: expect.arrayContaining([old]),
    });
  });

  it('enumerates healthy agents after a stale grant but still propagates access failures', async () => {
    const { access, devices } = harness();
    const d = devices.get('dev1')!;
    d.resources!.unshift(old);
    d.launchScopes = [];
    const auth = Object.assign(new Auth(devices), { authorize: () => d });
    const client = createClientAccess({ auth, localTasks: access, storeId: STORE,
      bootId: 'boot', source: async () => ({}) });
    const agents = async () => client.handle(DEVICE_TOKEN, 'GET', '/agents', null, null, null);
    expect(await agents()).toMatchObject({ items: [expect.anything()] });
    access.remote = async () => { throw new GatewayError('DEVICE_SCOPE_DENIED', 403); };
    expect(await codeOf(agents())).toEqual({ status: 403, code: 'DEVICE_SCOPE_DENIED' });
  });
});

const sharedBridge = resolve(process.env.WORKERS_ROOT ?? '../../AgentWorkersCode','cli-bridge/host.mjs');

it.skipIf(!existsSync(sharedBridge) && !process.env.WORKERS_ROOT).each([
  ['managed-',true], ['link-',true], ['managed-',false], ['link-',false],
] as const)('shares history and material chunks across %s workers (private=%s)', async (prefix, privateSource) => {
  vi.stubEnv(prefix === 'managed-' ? 'DEVICE_GATEWAY_WINDOWS_LINK' : 'DEVICE_GATEWAY_LINK_HOST','1');
  const home = mkdtempSync(join(tmpdir(),'session-owners-'));
  const children: ChildProcess[] = [];
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await Promise.all(children.filter(c=>c.exitCode===null && c.signalCode===null).map(async child => {
      const done = once(child,'exit');
      child.kill();
      await done;
    }));
    rmSync(home,{recursive:true,force:true});
  });
  const id = randomUUID(), marker = randomUUID();
  const image = randomBytes(145000), attachment = randomUUID(), generated = randomBytes(100);
  const embedded = (mime:string, bytes:Buffer) => 'data:' + mime + ';base64,' + bytes.toString('base64');
  const dir = join(home,'.codex','sessions');
  mkdirSync(dir,{recursive:true});
  const stores = [randomUUID(), randomUUID()];
  const bearer = randomBytes(32).toString('hex');
  async function start(index:number) {
    const projectId = index && !privateSource ? 'ordinary' : 'Sessions-' + String(index).repeat(20);
    const project = join(home,'XAGT',projectId), state = join(home,'workers',String(index));
    const cwd = join(project,'task');
    mkdirSync(cwd,{recursive:true});
    mkdirSync(state,{recursive:true});
    const storeId = stores[index]!;
    const task = {engineId:'codex',nativeSessionId:id,projectId,taskId:'task',sharedSession:true,
      state:'SUCCEEDED',quiescent:true,createdAt:new Date().toISOString(),cwd};
    writeFileSync(join(state,'ledger.json'),JSON.stringify({storeId,requests:{},tasks:index ? {task} : {}}));
    if (index) writeFileSync(join(dir,'rollout-'+id+'.jsonl'),[
      {type:'session_meta',payload:{cwd}},
      {payload:{type:'message',role:'user',content:[
        {type:'input_text',text:marker},
        {type:'input_image',image_url:embedded('image/png',image)},
        {type:'input_file',filename:'input.txt',url:embedded('text/plain',Buffer.from(attachment))},
      ]}},
      {payload:{type:'image_generation_call',result:generated.toString('base64')}},
      {payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'answer'}]}},
    ].map(row=>JSON.stringify(row)).join('\n'));
    const socket = createServer();
    socket.listen(0,'127.0.0.1');
    await once(socket,'listening');
    const port = (socket.address() as AddressInfo).port;
    await new Promise<void>(done=>socket.close(()=>done()));
    const url = 'http://127.0.0.1:'+port;
    const child = spawn(process.execPath,[sharedBridge,'serve','--engine','codex','--port',String(port),
      '--state',state,'--project',project,'--project-id',projectId,'--phone-default',index && !privateSource ? '0' : '1','--executable',process.execPath],{
      cwd:home,env:{HOME:home,USERPROFILE:home,PATH:home,CODEX_HOME:join(home,'.codex'),WORKER_LOCAL_TOKEN:bearer},
      stdio:['ignore','ignore','inherit'],
    });
    children.push(child);
    await vi.waitFor(async () => {
      const r = await fetch(url+'/local/v1/identity',{headers:{authorization:'Bearer '+bearer}});
      expect(r.ok).toBe(true);
    },{timeout:5000});
    return {connectionId:prefix+index,kind:'worker-local',baseUrl:url,tokenRef:'local',projectId};
  }
  const rows = [await start(0),await start(1)];
  const transport = new LocalTransport({listConnections:()=>rows,getConnection:id=>rows.find(r=>r.connectionId===id)},()=>bearer);
  const {auth,devices,store}=harness();
  const access=new LocalTaskAccess(auth,transport,store);
  const reader=devices.get('dev1')!;
  reader.ownerPhone=true;
  const projectId=rows[0]!.projectId;
  reader.launchScopes=[{engineId:'codex',backendStoreId:stores[0]!,projectId}];
  workspaceOwner(auth,{catalogs:{dev1:[{group:'system-default',targets:[{engineId:'codex',projectId}]}]}});
  store.put('local-launch','one',{backendStoreId:stores[1],projectId:rows[1]!.projectId,engineId:'codex',
    deviceId:'dev2',taskId:'task',operation:'LAUNCH',state:'OBSERVED'});
  access.attestHistory('dev1','owner');
  const read = async (suffix:string,query:string) => (await access.remote(DEVICE_TOKEN,'GET',
    ROOT+'/'+stores[0]+'/history'+suffix,null,null,'projectId='+projectId+'&engine=codex&'+query,'owner')).body;
  const query='limit=20&q='+marker;
  expect(await read('',query)).toMatchObject({items:[]});
  access.attestHistory('dev2','owner');
  const source = stores[0]+',codex,'+projectId;
  const batch = await access.remote(DEVICE_TOKEN,'GET', ROOT+'/history-pages',null,null,
    'pack=deflate&s='+source+'&q='+marker,'owner');
  const packed = batch.body as {data:string,schemaVersion:string};
  const pages = packed.schemaVersion==='history-deflate/1'
    ? JSON.parse(inflateRawSync(Buffer.from(packed.data,'base64')).toString()) : packed;
  expect(pages).toMatchObject({items:[{source,status:200,page:{items:[{id,memberHistory:true}]}}]});
  expect(JSON.stringify(pages)).not.toContain('nativeStore');
  expect(JSON.stringify(pages)).not.toContain('nativeReadable');
  const calls = vi.spyOn(transport,'raw');
  const path='/sessions/'+id;
  const last = await read(path,'limit=1') as {before:string};
  expect(last).toMatchObject({before:expect.any(String),items:[{text:'answer'}]});
  expect(JSON.stringify(await read(path,'limit=1&before='+last.before))).toContain(marker);
  expect(calls.mock.calls.filter(c=>c[2].startsWith('/history/')).map(c=>c[0]))
    .toEqual([prefix+Number(privateSource),prefix+Number(privateSource)]);
  expect((await codeOf(read(path,'nativeStore='+'a'.repeat(64)))).status).toBe(400);
  expect((await codeOf(read(path,'memberHistory=1'))).status).toBe(400);
  expect((await codeOf(access.remote(DEVICE_TOKEN,'GET',ROOT+'/'+stores[1]+'/history'+path,
    null,null,'engine=codex&projectId='+rows[1]!.projectId,'owner'))).status).toBe(403);
  const queryPack = 'handoffCount=all&handoffFiles=1&handoffFormat=md';
  type Pack = {handoff:{dataBase64:string,sha256:string,sizeBytes:number}};
  const pack = await read(path,queryPack) as Pack;
  expect(pack).toMatchObject({backendStoreId:stores[0],projectId,handoff:{preview:'conversation.md',index:0}});
  const first = pack.handoff;
  const tail = await read(path,queryPack+'&handoffIndex=1&handoffRef='+first.sha256) as Pack;
  expect(tail).toMatchObject({backendStoreId:stores[0],projectId,handoff:{index:1,sha256:first.sha256}});
  const bytes = Buffer.concat([first, tail.handoff].map(chunk=>Buffer.from(chunk.dataBase64,'base64')));
  expect(bytes.length).toBe(first.sizeBytes);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(first.sha256);
  for (const value of [marker,image,attachment,generated]) expect(bytes.includes(value)).toBe(true);
  const plain = await read(path,'handoffCount=all&handoffFiles=0&handoffFormat=md') as Pack;
  const text = Buffer.from(plain.handoff.dataBase64,'base64');
  expect(text.includes(marker)).toBe(true);
  for (const value of [image,attachment,generated]) expect(text.includes(value)).toBe(false);
  rows.pop();
  if (privateSource) {
    await expect(read(path,'limit=20')).rejects.toMatchObject({code:'LOCAL_SOURCE_IDENTITY_CHANGED'});
  } else {
    expect(JSON.stringify(await read(path,'limit=20'))).toContain(marker);
    const detached = await read(path,'handoffCount=all&handoffFiles=0&handoffFormat=md') as Pack;
    expect(Buffer.from(detached.handoff.dataBase64,'base64').includes(marker)).toBe(true);
  }
  await expect(read(path,queryPack)).rejects.toMatchObject({code:'LOCAL_SOURCE_IDENTITY_CHANGED'});
},15000);

const pageAdapter = resolve(sharedBridge,'../adapters/idle-history.mjs');
it.skipIf(process.platform !== 'darwin' || !existsSync(pageAdapter))(
  'batches parked first pages by native store and projects each authorized result independently', async () => {
  const {realpathSync} = await import('node:fs');
  const {createWorkerPool} = await import(/* @vite-ignore */ resolve(sharedBridge,'../adapters/worker-pool.mjs'));
  vi.stubEnv('DEVICE_GATEWAY_LINK_HOST','1');
  const home = realpathSync(mkdtempSync(join(tmpdir(),'project-pages-')));
  const ended:Promise<unknown>[] = [];
  const starts:string[] = [];
  const slots:Array<{park(force:boolean):Promise<boolean>}> = [];
  let slices = 0;
  const pool = await createWorkerPool({idleHistory:true,onChild(child:ChildProcess) {
    starts.push(child.spawnargs[2]!);
    ended.push(once(child,'close'));
    child.on('message',(message:any) => { if (message?.channel === 'native-history/1' && message.done) slices++; });
  }});
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    pool.close();
    await Promise.all(ended);
    rmSync(home,{recursive:true,force:true});
  });
  const {auth,devices,store} = harness();
  const device = devices.get('dev1')!;
  const rows:ConnectionRowLite[] = [];
  const sources:string[] = [], owners = new Map<string,string>();
  device.launchScopes = [];
  for (let i=0; i<5; i++) {
    const state = join(home,'workers',String(i)), projectId = 'project-'+i, project = join(home,projectId);
    const root = join(home, i < 2 ? 'one' : 'two'), token = randomUUID();
    for (const dir of [state,project,join(root,'sessions')]) mkdirSync(dir,{recursive:true});
    for (let n=0; n<23; n++) {
      const id = randomUUID();
      owners.set(id,projectId);
      writeFileSync(join(root,'sessions','rollout-'+id+'.jsonl'),[
        {type:'session_meta',payload:{cwd:project}},
        {payload:{type:'message',role:'user',content:[{type:'input_text',text:projectId+' sample '+n}]}},
        {payload:{type:'message',role:'assistant',content:[{type:'output_text',text:id}]}}
      ].map(v=>JSON.stringify(v)).join('\n'));
    }
    slots.push(await pool.add({script:sharedBridge,cwd:home,state,engine:'codex',project,
      args:['serve','--engine','codex','--state',state,'--project',project,'--project-id',projectId,'--executable',process.execPath],
      env:{HOME:home,PATH:home,CODEX_HOME:root,WORKER_LOCAL_TOKEN:token}}));
    const {storeId} = await (await fetch(pool.url+'/local/v1/identity',{headers:{authorization:'Bearer '+token}})).json() as {storeId:string};
    rows.push({connectionId:'link-'+i,kind:'worker-local',baseUrl:pool.url,tokenRef:token});
    sources.push([storeId,'codex',projectId].join(','));
    if (i!==4) device.launchScopes.push({engineId:'codex',projectId,backendStoreId:storeId});
  }
  const sent:any[] = [];
  let mode = 'normal';
  const transport = new LocalTransport({listConnections:()=>rows,getConnection:id=>rows.find(row=>row.connectionId===id)},
    ref=>ref, async (url,init) => {
      if (String(url).endsWith('/local/v1/history-pages')) {
        sent.push(JSON.parse(String(init!.body)));
        if (mode==='unavailable') return Response.json({}, {status:503});
        const response = await fetch(url,init);
        if (mode==='revoked') device.revision++;
        return response;
      }
      return fetch(url,init);
    });
  const raw = vi.spyOn(transport,'raw');
  const access = new LocalTaskAccess(auth,transport,store);
  const read = async (term='') => {
    const params = new URLSearchParams({pack:'deflate'});
    for (const source of sources) params.append('s',source);
    if (term) params.set('q',term);
    const {body} = await remote(access,'GET',ROOT+'/history-pages',null,null,params.toString());
    const wire = body as any;
    return wire.schemaVersion==='history-deflate/1' ? JSON.parse(inflateRawSync(Buffer.from(wire.data,'base64')).toString()) : wire;
  };
  starts.length=0;
  const first = await read();
  expect(first.items.map((r:any)=>r.status)).toEqual([200,200,200,200,403]);
  expect(sent).toHaveLength(2);
  expect(new Set(sent.map(row=>row.nativeStore)).size).toBe(2);
  expect(sent.every(row=>row.items.length===2)).toBe(true);
  expect(raw.mock.calls.filter(c=>c[2].startsWith('/history?'))).toHaveLength(0);
  expect(starts).toEqual(['history-reader','history-reader']);
  expect(slices).toBeLessThanOrEqual(5);
  for (const row of rows) expect(JSON.stringify(sent)).not.toContain(row.tokenRef);
  expect(JSON.stringify(first)).not.toMatch(/ticket|historyBatch|nativeStore/);
  expect(first.items.map((r:any)=>r.source)).toEqual(sources);
  for (const {page} of first.items.slice(0,4)) {
    expect(page.items).toHaveLength(20);
    expect(page.items.every((item:any)=>owners.get(item.id)===page.projectId)).toBe(true);
    expect(page.pages[0].cursor).toBeTruthy();
  }
  expect(await read()).toEqual(first);
  expect(sent).toHaveLength(2);
  const hits = await read('project-1');
  expect(hits.items.slice(0,4).map((r:any)=>r.page.items.length)).toEqual([0,20,0,0]);
  expect(sent).toHaveLength(4);
  mode = 'unavailable';
  const fallback = await read('sample');
  expect(fallback.items.slice(0,4).map((r:any)=>r.page.items)).toEqual(first.items.slice(0,4).map((r:any)=>r.page.items));
  expect(raw.mock.calls.filter(c=>c[2].startsWith('/history?'))).toHaveLength(4);
  await Promise.all(slots.map(slot=>slot.park(true)));
  mode = 'revoked';
  expect(await codeOf(read('sample 1'))).toEqual({code:'GRANT_REVISION_CONFLICT',status:409});
},30000);

describe.skipIf(process.platform !== 'darwin')('Mac owner session inputs', () => {
  function peerFixture() {
    vi.stubEnv('DEVICE_GATEWAY_LINK_HOST','1');
    onTestFinished(()=>{vi.unstubAllEnvs();});
    const {access,devices,store}=harness();
    const reader=devices.get('dev1')!;
    reader.ownerPhone=true;
    reader.resources=[];
    reader.launchScopes=[{backendStoreId:'different',engineId:'codex',projectId:'other'}];
    const owner={...makeDevice(),id:'dev2',ownerPhone:true};
    owner.launchScopes=[{backendStoreId:STORE,engineId:'codex',projectId:'p1'}];
    devices.set(owner.id,owner);
    for (const phone of [reader,owner]) access.attestHistory(phone.id,'member');
    const task='native-t1';
    store.put('local-launch','turn',{backendStoreId:STORE,projectId:'p1',engineId:'codex',
      deviceId:owner.id,taskId:task,operation:'LAUNCH',state:'OBSERVED',wire:{sharedSession:true}});
    const card=inputBody({inputRequestId:'card',title:'Proceed?',method:'item/requestApproval',
      options:['allow','deny'],state:'PENDING',answer:'private'});
    const facts=fx.tasks[task]!;
    Object.assign(facts,{engineId:'codex',sharedSession:true,memberInputs:[card]});
    const path=ROOT+'/'+STORE+'/tasks/'+task;
    const get=async ()=>(await access.remote(DEVICE_TOKEN,'GET',path,null,null,null,'member')).body;
    const answer=(key:string,extra={},member='member')=>access.remote(DEVICE_TOKEN,'POST',
      path+'/input-requests/card/responses',inputBody({response:{decision:'allow'},requestKey:key,...extra}),key,null,member);
    return {reader,owner,card,facts,get,answer};
  }

  it('projects only current cards and sends a pinned answer once without granting the task',async()=>{
    const {card,get,answer,reader,facts}=peerFixture();
    facts.memberInputs=[card,{...card,inputRequestId:'old',targetCommandId:'old'},
      {...card,inputRequestId:'bot',toolReview:{}},{...card,inputRequestId:'done',state:'RESPONDED'},
      {...card,inputRequestId:'timeout',expiresAt:Date.now()-1},{...card,inputRequestId:'other',nativeSessionId:'other'}];
    const page=await get();
    expect(page).toMatchObject({memberTurn:true,memberInputs:[{inputRequestId:'card',options:['allow','deny']}]});
    expect(JSON.stringify(page)).not.toContain('private');
    await expect(answer('wrong',{response:{confirmed:true}})).rejects.toMatchObject({code:'INVALID_REQUEST'});
    await expect(answer('moved',{nativeTurnId:'old'})).rejects.toMatchObject({code:'NATIVE_TARGET_CHANGED'});
    await expect(answer('different',{},'other')).rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
    expect((await answer('send')).body).toMatchObject({operation:'INPUT_RESPONSE',state:'OBSERVED'});
    card.state='RESPONDED';
    expect((await answer('send')).body).toMatchObject({operation:'INPUT_RESPONSE'});
    await expect(answer('duplicate')).rejects.toMatchObject({code:'NATIVE_INPUT_EXPIRED'});
    const posts=fx.posts('/local/v1/tasks/native-t1/input-requests/card/responses');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toMatchObject(inputBody({memberInput:true,response:{decision:'allow'}}));
    expect(reader.resources).toEqual([]);
  });

  it('requires an opted-in worker, a stopped child and both control grants to resume',async()=>{
    const {reader,owner,facts,get}=peerFixture();
    Object.assign(facts,{state:'PAUSED',quiescent:true,capabilities:{resume:true,followUp:true}});
    expect(await get()).not.toHaveProperty('capabilities.resume');
    facts.memberControl='member-turn/1';
    expect(await get()).toMatchObject({capabilities:{resume:true,followUp:true}});
    facts.quiescent=false;
    expect(await get()).not.toHaveProperty('capabilities.resume');
    facts.quiescent=true;
    for (const phone of [reader,owner]) {
      const actions=phone.actions;
      phone.actions=actions!.filter(a=>a!=='INTERACT');
      expect(await get()).toMatchObject({capabilities:{resume:true}});
      expect(await get()).not.toHaveProperty('capabilities.followUp');
      phone.actions=actions!.filter(a=>a!=='CONTROL');
      expect(await get()).not.toHaveProperty('capabilities.resume');
      phone.actions=actions;
    }
  });

  it('keeps legacy sources and unsupported turns read-only and rechecks both owners',async()=>{
    const {reader,owner,get,answer,facts,card}=peerFixture();
    delete facts.memberInputs;
    expect(await get()).not.toHaveProperty('memberInputs');
    await expect(answer('old')).rejects.toMatchObject({code:'NATIVE_INPUT_EXPIRED'});
    facts.memberInputs=[card];
    for (const phone of [reader,owner]) {
      const actions=phone.actions;
      phone.actions=['OBSERVE','LAUNCH'];
      expect(await get()).not.toHaveProperty('memberInputs');
      await expect(answer('denied')).rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
      phone.actions=actions;
    }
    fx.requestHook=req=>{
      if (req.url.includes('memberInputs')) owner.ownerPhone=false;
    };
    await expect(answer('revoked')).rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
    expect(fx.posts('/local/v1/tasks/native-t1/input-requests/card/responses')).toHaveLength(0);
  });
});

async function macSharedSession(engine:string, shortcut=false) {
  const {realpathSync}=await import('node:fs');
  const {createWorkerPool}=await import(/* @vite-ignore */ resolve(sharedBridge,'../adapters/worker-pool.mjs'));
  vi.stubEnv('DEVICE_GATEWAY_LINK_HOST','1');
  const home=realpathSync(mkdtempSync(join(tmpdir(),'peer-turn-')));
  const closed: Promise<unknown>[]=[];
  const pool=await createWorkerPool({idleHistory:true,onChild(child:ChildProcess){closed.push(once(child,'close'));}});
  onTestFinished(async()=>{
    vi.unstubAllEnvs();
    pool.close();
    await Promise.all(closed);
    rmSync(home,{recursive:true,force:true});
  });
  const sid=randomUUID(), marker=randomUUID(), binary=join(home,'fixture-cli');
  const trace=join(home,'trace');
  const init=engine==='claude' ? {type:'system',subtype:'init',session_id:sid} : {type:'thread.started',thread_id:sid};
  writeFileSync(binary,`#!${process.execPath}
    if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
    if (process.argv.includes('debug')) { console.log('{"models":[]}'); process.exit(0); }
    require('node:fs').writeFileSync(${JSON.stringify(trace)},JSON.stringify([process.cwd(),process.argv]));
    console.log(JSON.stringify(${JSON.stringify(init)}));
    setInterval(()=>{},500);
  `,{mode:0o700});
  const {auth,devices,store}=harness();
  const reader=devices.get('dev1')!, creator={...makeDevice(),id:'dev2'};
  devices.set(creator.id,creator);
  const authenticate=auth.authenticate.bind(auth);
  auth.authenticate=token=>token==='second' ? auth.activeDevice(creator.id) : authenticate(token);
  const rows:ConnectionRowLite[]=[];
  const catalogs:Record<string,unknown>={};
  const stores=[randomUUID(),randomUUID()];
  const roots=[0,1].map(i=>join(home,'XAGT',String(i).repeat(24),'Sessions'));
  if (shortcut) roots[1]=join(home,'project');
  const cwd=shortcut ? roots[1]! : join(roots[1]!,'initial');
  mkdirSync(cwd,{recursive:true});
  const sessions=engine==='claude' ? join(home,'.claude','projects','demo') : join(home,'.codex','sessions');
  mkdirSync(sessions,{recursive:true});
  if (engine==='codex') writeFileSync(join(sessions,'rollout-'+sid+'.jsonl'),[
    {type:'session_meta',payload:{id:sid,cwd}},
    {payload:{type:'message',role:'user',content:[{type:'input_text',text:marker}]}},
  ].map(row=>JSON.stringify(row)).join('\n'));
  else writeFileSync(join(sessions,sid+'.jsonl'),JSON.stringify({type:'user',cwd,sessionId:sid,
    message:{role:'user',content:marker},timestamp:new Date().toISOString()})+'\n');
  for (const [i,phone] of [reader,creator].entries()) {
    const storeId=stores[i]!, project=roots[i]!;
    const projectId='workspace-'+createHash('sha256').update(engine+'\0'+project).digest('hex').slice(0,10);
    const state=join(home,'workers',String(i)), token=randomUUID();
    mkdirSync(state,{recursive:true});
    mkdirSync(project,{recursive:true});
    const initial={taskId:'initial',engineId:engine,nativeSessionId:sid,projectId,
      sharedSession:true,state:'SUCCEEDED',cwd,quiescent:true,createdAt:new Date(Date.now()-30000).toISOString()};
    writeFileSync(join(state,'ledger.json'),JSON.stringify({storeId,requests:{},tasks:i ? {initial} : {}}));
    await pool.add({script:sharedBridge,engine,project,state,cwd:home,
      args:['serve','--engine',engine,'--state',state,'--project',project,'--project-id',projectId,
        '--phone-default',shortcut && i ? '0' : '1','--executable',binary],
      env:{HOME:home,PATH:home,WORKER_LOCAL_TOKEN:token}});
    rows.push({connectionId:'link-'+i,kind:'worker-local',baseUrl:pool.url,tokenRef:token});
    phone.ownerPhone=true;
    phone.launchScopes=[{backendStoreId:storeId,projectId,engineId:engine}];
    phone.resources=i ? [{kind:'WORKER_LOCAL',backendStoreId:storeId,taskId:'initial'}] : [];
    catalogs[phone.id]=[{group:shortcut && i ? 'favorite' : 'system-default',targets:[{engineId:engine,projectId}]}];
  }
  workspaceOwner(auth,{catalogs});
  const transport=new LocalTransport({listConnections:()=>rows,getConnection:id=>rows.find(r=>r.connectionId===id)},ref=>ref);
  const access=new LocalTaskAccess(auth,transport,store);
  for (const phone of [reader,creator]) access.attestHistory(phone.id,'member');
  store.put('local-launch','initial',{...creator.launchScopes![0],deviceId:creator.id,taskId:'initial',
    operation:'LAUNCH',state:'OBSERVED',wire:{sharedSession:true}});
  if (shortcut) {
    // Remove the last shortcut before a fresh reader has ever queried the list.
    creator.launchScopes=[];
    catalogs[creator.id]=[];
    rows.pop();
    workspaceOwner(auth,{catalogs});
  }
  const first=ROOT+'/'+stores[0], second=ROOT+'/'+stores[1];
  const query='engine='+engine+'&projectId='+reader.launchScopes![0]!.projectId;
  const call=async(path:string,params:string|null=null,body:Record<string,unknown>|null=null,token=DEVICE_TOKEN)=>
    (await access.remote(token,body?'POST':'GET',path,body,(body?.requestKey as string | undefined) ?? null,params,'member')).body as Record<string,unknown>;
  return {call,first,second,query,sid,marker,reader,creator,cwd,trace,stores,rows,transport,access,home,sessions};
}

it.skipIf(process.platform !== 'darwin' || !existsSync(pageAdapter)).each(['claude','codex'])(
  'reads a peer %s delta when its registered workspace disappears after listing',async(engine)=>{
  const {renameSync}=await import('node:fs');
  const {call,first,query,sid,marker,cwd,trace,transport}=await macSharedSession(engine);
  const path=first+'/history/sessions/'+sid;
  expect(await call(first+'/history',query+'&limit=20')).toMatchObject({items:[{id:sid,memberHistory:true}]});
  expect(JSON.stringify(await call(path,query))).toContain(marker);
  // A denied read, unrelated 404 or changed binding must not try the reader's store.
  const raw=transport.raw.bind(transport);
  for (const [status,code] of [[403,'SESSION_NOT_FOUND'],[404,'NOT_FOUND'],[409,'LOCAL_SOURCE_IDENTITY_CHANGED']] as const) {
    const reads:string[]=[];
    const spy=vi.spyOn(transport,'raw').mockImplementation(async (...args)=>{
      if (!args[2].startsWith('/history/sessions/')) return raw(...args);
      reads.push(args[0]);
      return {status,data:{code}};
    });
    await expect(call(path,query+'&after=0')).rejects.toMatchObject({code,httpStatus:status});
    expect(reads).toEqual(['link-1']);
    spy.mockRestore();
  }
  // The creator is still registered. The reader has not refreshed its list.
  renameSync(cwd,cwd+'-moved');
  const delta=await call(path,query+'&limit=20&after=0');
  expect(delta).toMatchObject({sessionId:sid,continuationUnavailable:'WORKSPACE_UNAVAILABLE'});
  expect(JSON.stringify(delta)).toContain(marker);
  expect(delta).not.toHaveProperty('nativeStore');
  expect(existsSync(trace)).toBe(false);
  renameSync(cwd+'-moved',cwd);
  expect(await call(path,query+'&after=0')).not.toHaveProperty('continuationUnavailable');
},15000);

it.skipIf(process.platform !== 'darwin' || !existsSync(pageAdapter)).each(['claude','codex'])(
  'keeps %s history after shortcut removal and reads a missing directory as an archive',async(engine)=>{
  const {renameSync,readFileSync}=await import('node:fs');
  const {call,first,second,query,sid,marker,cwd,trace,access,reader,sessions}=await macSharedSession(engine,true);
  const list=()=>call(first+'/history',query+'&limit=20&q='+marker);
  const path=first+'/history/sessions/'+sid;
  expect(await list()).toMatchObject({items:[{id:sid,memberHistory:true,cwd}]});
  expect(JSON.stringify(await call(path,query))).toContain(marker);
  expect(JSON.stringify(await call(path,query+'&after=0'))).toContain(marker);
  await expect(call(second+'/history','engine='+engine)).rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
  const answer='answer '.repeat(1000).trim();
  const file=join(sessions,(engine==='codex' ? 'rollout-' : '')+sid+'.jsonl');
  const reply=engine==='codex'
    ? {payload:{type:'message',role:'assistant',content:[{type:'output_text',text:answer}]}}
    : {type:'assistant',cwd,sessionId:sid,message:{role:'assistant',content:answer}};
  writeFileSync(file,readFileSync(file,'utf8').trimEnd()+'\n'+JSON.stringify(reply)+'\n');
  const readLong=async()=>{
    const page=await call(path,query);
    const ref=(page.items as Record<string,string>[]).at(-1)!.textRef!;
    expect(ref).toMatch(/^2\./);
    const chunk=await call(path,query+'&textRef='+ref+'&textIndex=0');
    expect(Buffer.from((chunk.textPart as {data:string}).data,'base64').toString()).toBe(answer);
  };
  await readLong();
  renameSync(cwd,cwd+'-moved');
  const archive=await call(first+'/history',query+'&limit=20');
  expect(archive).toMatchObject({items:[{id:sid,memberHistory:true}]});
  expect(JSON.stringify(archive)).not.toMatch(/nativeArchive|nativeStore|nativeReadable/);
  await readLong();
  const unavailable={continuationUnavailable:'WORKSPACE_UNAVAILABLE'};
  for (const suffix of ['', '&before=2','&after=0']) {
    const page=await call(path,query+suffix);
    expect(page).toMatchObject(unavailable);
    expect(page).not.toHaveProperty('sessionTurn');
    expect(page).not.toHaveProperty('live');
    expect(JSON.stringify(page.items)).toContain(marker);
  }
  await expect(access.remote(DEVICE_TOKEN,'GET',path,null,null,query,'different'))
    .rejects.toMatchObject({code:'SESSION_NOT_FOUND'});
  await expect(call(path,query+'&handoffCount=all&handoffFiles=1&handoffFormat=md'))
    .rejects.toMatchObject({code:'LOCAL_SOURCE_IDENTITY_CHANGED'});
  const text=await call(path,query+'&handoffCount=all&handoffFiles=0&handoffFormat=md');
  const handoff=text.handoff as {dataBase64:string};
  expect(Buffer.from(handoff.dataBase64,'base64').toString()).toContain(marker);
  const scope={engineId:engine,projectId:reader.launchScopes![0]!.projectId};
  const launch=async()=>{
    const {optionsRevision}=await call(first+'/task-preflights',null,scope);
    return call(first+'/tasks',null,{...scope,optionsRevision,requestKey:randomUUID(),instruction:'Continue',
      sharedSession:true,adoptSessionId:sid});
  };
  expect(await launch()).toMatchObject({state:'REJECTED',code:'WORKSPACE_UNAVAILABLE'});
  expect(existsSync(trace)).toBe(false);
  renameSync(cwd+'-moved',cwd);
  expect(await call(path,query)).not.toHaveProperty('continuationUnavailable');
  const resumed=await launch();
  expect(resumed).toMatchObject({state:'OBSERVED',taskId:expect.any(String)});
  await vi.waitFor(()=>expect(existsSync(trace)).toBe(true),{timeout:5000});
  const [directory,args]=JSON.parse(readFileSync(trace,'utf8'));
  expect(directory).toBe(cwd);
  expect(args).toContain(sid);
},15000);

it.skipIf(process.platform !== 'darwin' || !existsSync(pageAdapter)).each(['claude','codex'])(
  'resumes a peer %s session in its original directory and routes approvals and stop to the new turn',async(engine)=>{
  const {renameSync,readFileSync}=await import('node:fs');
  const {call,first,second,query,sid,marker,reader,creator,cwd,trace,stores,rows,transport,home,sessions}=await macSharedSession(engine);
  expect(await call(first+'/history',query+'&limit=20')).toMatchObject({items:[{id:sid,memberHistory:true}]});
  const transcript='/history/sessions/'+sid;
  expect(JSON.stringify(await call(first+transcript,query))).toContain(marker);
  const scope={engineId:engine,projectId:reader.launchScopes![0]!.projectId};
  const {optionsRevision}=await call(first+'/task-preflights',null,scope);
  const launch={...scope,optionsRevision,requestKey:randomUUID(),instruction:'Continue',sharedSession:true,adoptSessionId:sid};
  const result=await call(first+'/tasks',null,launch);
  expect(result).toMatchObject({state:'OBSERVED',taskId:expect.any(String)});
  const task=result.taskId as string;
  expect((await call(first+'/tasks',null,launch)).taskId).toBe(task);
  await vi.waitFor(()=>expect(existsSync(trace)).toBe(true),{timeout:5000});
  const [directory,args]=JSON.parse(readFileSync(trace,'utf8'));
  expect(directory).toBe(cwd);
  expect(args).toContain(sid);
  const peer=async(path:string,body:Record<string,unknown>|null=null)=>call(first+'/tasks/'+task+path,null,body,'second');
  const turn=await call(second+transcript,'engine='+engine+'&projectId='+creator.launchScopes![0]!.projectId,null,'second');
  expect(turn.sessionTurn).toEqual({peer:true,backendStoreId:stores[0],taskId:task});
  const target=(row:Record<string,unknown>)=>({generation:row.generation,nativeSessionId:sid,
    targetCommandId:row.currentCommandId,nativeTurnId:row.nativeTurnId});
  const live=await peer('');
  expect(live).toMatchObject({capabilities:{stop:true,pause:true}});
  const pause={...target(live),requestKey:randomUUID(),intent:'PAUSE'};
  const follow={...target(live),requestKey:randomUUID(),kind:'NATIVE_FOLLOW_UP',content:'Additional step'};
  await expect(peer('/messages',follow)).rejects.toMatchObject({code:'NATIVE_ACTION_UNSUPPORTED'});
  const applied=await peer('/commands',pause);
  expect(applied).toMatchObject({requestKey:pause.requestKey,state:'OBSERVED',sourceRequestKey:expect.any(String),
    source:{taskId:task,requestKey:applied.sourceRequestKey,kind:'PAUSE',state:'APPLIED'}});
  const paused=()=>vi.waitFor(async()=>expect(await peer('')).toMatchObject({
    state:'PAUSED',quiescent:true,capabilities:{resume:true,followUp:true}}),{timeout:5000});
  await paused();
  const resume={...pause,requestKey:randomUUID(),intent:'RESUME'};
  expect(await peer('/commands',resume)).toMatchObject({state:'OBSERVED',source:{kind:'RESUME',state:'APPLIED'}});
  expect(await peer('/commands',resume)).toMatchObject({state:'OBSERVED',operation:'RESUME'});
  const resumedFacts=await peer('');
  expect(resumedFacts).toMatchObject({state:'RUNNING',nativeSessionId:sid,taskId:task});
  expect(resumedFacts.nativeTurnId).not.toBe(live.nativeTurnId);
  await expect(peer('/commands',{...pause,requestKey:randomUUID()})).rejects.toMatchObject({code:'NATIVE_TARGET_CHANGED'});
  await expect(peer('/commands',{...pause,requestKey:randomUUID(),intent:'ACCESS_MODE',accessMode:'open'}))
    .rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
  expect(await peer('/commands',{...pause,...target(resumedFacts),requestKey:randomUUID()})).toMatchObject({state:'OBSERVED'});
  await paused();
  const message={...follow,...target(resumedFacts),requestKey:randomUUID()};
  await expect(peer('/messages',{...message,model:'other'})).rejects.toMatchObject({code:'INVALID_REQUEST'});
  const saved=creator.actions;
  creator.actions=creator.actions!.filter(a=>a!=='INTERACT');
  await expect(peer('/messages',message)).rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
  creator.actions=saved;
  writeFileSync(trace,'');
  expect(await peer('/messages',message)).toMatchObject({requestKey:message.requestKey,state:'OBSERVED',
    taskId:task,source:{kind:'NATIVE_FOLLOW_UP',taskId:task,state:'ACCEPTED'}});
  expect(await peer('/requests/'+message.requestKey)).toMatchObject({state:'OBSERVED',operation:'NATIVE_FOLLOW_UP'});
  await vi.waitFor(()=>expect(readFileSync(trace,'utf8')).toContain(message.content),{timeout:5000});
  const [followDir,followArgs]=JSON.parse(readFileSync(trace,'utf8'));
  expect(followDir).toBe(cwd);
  expect(followArgs).toContain(sid);
  expect((await peer('')).nativeTurnId).not.toBe(resumedFacts.nativeTurnId);
  const raise=await transport.raw('link-0','POST','/tasks/'+task+'/input-requests',
    {inputRequestId:'question',method:'item/requestApproval',title:'Allow?',options:['yes','no']},undefined,stores[0]);
  expect(raise.status).toBe(200);
  const facts=await peer('');
  expect(facts).toMatchObject({memberTurn:true,nativeSessionId:sid,memberInputs:[{inputRequestId:'question'}]});
  const pins={generation:facts.generation,nativeSessionId:sid,targetCommandId:facts.currentCommandId,
    ...(facts.nativeTurnId ? {nativeTurnId:facts.nativeTurnId} : {})};
  const respond='/input-requests/question/responses';
  const answer={...pins,requestKey:randomUUID(),response:{decision:'yes'}};
  expect(await peer(respond,answer)).toMatchObject({state:'OBSERVED',source:{state:'ACKNOWLEDGED',inputRequestId:'question'}});
  expect(await peer('')).not.toHaveProperty('memberInputs');
  await expect(peer(respond,{...answer,requestKey:randomUUID()})).rejects.toMatchObject({code:'NATIVE_INPUT_EXPIRED'});
  expect(await peer('/requests/'+answer.requestKey)).toMatchObject({state:'OBSERVED',source:{inputRequestId:'question'}});
  await expect(peer('/files')).rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
  const next=await transport.raw('link-0','POST','/tasks/'+task+'/input-requests',
    {inputRequestId:'text',method:'input',title:'Name?'},undefined,stores[0]);
  expect(next.status).toBe(200);
  const textAnswer={...pins,requestKey:randomUUID(),response:{text:'Example'}};
  expect(await peer('/input-requests/text/responses',textAnswer)).toMatchObject({
    state:'OBSERVED',source:{state:'ACKNOWLEDGED',inputRequestId:'text'}});
  await transport.raw('link-0','POST','/tasks/'+task+'/input-requests',
    {inputRequestId:'later',method:'confirm',title:'Proceed?'},undefined,stores[0]);
  expect(await peer('')).toMatchObject({memberInputs:[{inputRequestId:'later'}]});
  expect(await peer('/commands',{...pins,intent:'STOP',requestKey:randomUUID()})).toMatchObject({state:'OBSERVED'});
  await vi.waitFor(async()=>expect(await peer('')).toMatchObject({state:'CANCELLED'}));
  expect(await peer('')).not.toHaveProperty('memberInputs');
  await expect(peer('/input-requests/later/responses',{...pins,requestKey:randomUUID(),response:{confirmed:true}}))
    .rejects.toMatchObject({code:'NATIVE_INPUT_EXPIRED'});
  expect(creator.resources).toHaveLength(1);

  // Revoking the creator does not remove the other owner's session route.
  creator.state='REVOKED';
  await expect(peer('')).rejects.toMatchObject({code:'DEVICE_REVOKED'});
  await vi.waitFor(async()=>expect(await call(first+'/tasks/'+task)).toMatchObject({quiescent:true}));
  rows.pop();
  expect(JSON.stringify(await call(first+transcript,query))).toContain(marker);
  expect(JSON.stringify(await call(first+transcript,query+'&after=0'))).toContain(marker);
  // A replacement directory at the same path is a different native store.
  const root=engine==='claude' ? join(home,'.claude','projects') : sessions;
  renameSync(root,root+'-original');
  mkdirSync(root);
  await expect(call(first+transcript,query+'&after=0')).rejects.toMatchObject({code:'LOCAL_SOURCE_IDENTITY_CHANGED'});
  renameSync(root,root+'-replacement');
  renameSync(root+'-original',root);
  await expect(call(first+transcript,query+'&handoffCount=all&handoffFiles=1&handoffFormat=md'))
    .rejects.toMatchObject({code:'LOCAL_SOURCE_IDENTITY_CHANGED'});
  writeFileSync(trace,'');
  const resumed=await call(first+'/tasks',null,{...launch,requestKey:randomUUID(),instruction:'Next'});
  expect(resumed).toMatchObject({state:'OBSERVED',taskId:expect.any(String)});
  expect(resumed.taskId).not.toBe(task);
  await vi.waitFor(()=>expect(readFileSync(trace,'utf8')).not.toBe(''),{timeout:5000});
  const [nextCwd,nextArgs]=JSON.parse(readFileSync(trace,'utf8'));
  expect(nextCwd).toBe(cwd);
  expect(nextArgs).toContain(sid);
  const fresh=await call(first+transcript,query);
  expect(fresh.sessionTurn).toEqual({peer:false,backendStoreId:stores[0],taskId:resumed.taskId});
  const newer=await call(first+'/tasks/'+resumed.taskId);
  expect(await call(first+'/tasks/'+resumed.taskId+'/commands',null,{intent:'STOP',requestKey:randomUUID(),
    generation:newer.generation,nativeSessionId:sid,targetCommandId:newer.currentCommandId,
    ...(newer.nativeTurnId ? {nativeTurnId:newer.nativeTurnId} : {})})).toMatchObject({state:'OBSERVED'});
},15000);
