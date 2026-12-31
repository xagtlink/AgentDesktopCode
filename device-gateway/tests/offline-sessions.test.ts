// Exercise the real HTTPS phone contract and four real cli-bridge processes.
// Only vendor CLI output and the desktop process inventory are synthetic.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:https';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildContext, type BuiltGateway } from '../src/gateway-main.js';
import { build } from 'esbuild';
import { GatewayApprovals } from '../src/approvals.js';
import { BotTasks } from '../src/xagt/bot-tasks.js';
import { LocalSchedules } from '../src/local-schedules.js';
import type { LocalTaskAccess } from '../src/local-tasks.js';
import { createGatewayListener } from '../src/http.js';
import { hash, secret, type LaunchScope } from '../src/protocol.js';
import { provisionTlsMaterial } from '../src/tls.js';

const host = resolve(
  process.env.WORKERS_ROOT ?? join(import.meta.dirname, '../../../AgentWorkersCode'),
  'cli-bridge/host.mjs',
);
const engines = ['codex', 'claude', 'codex-desktop', 'claude-desktop'];
const selection = (engine: string) =>
  engine.startsWith('codex') ? { model: 'gpt-5.6-luna', effort: 'medium' } : { model: 'deepseek-v4.1-flash' };
type Json = Record<string, any>;
const key = () => randomUUID();
const projectId = 'workspace';
const children: ChildProcess[] = [];
let root: string, built: BuiltGateway, phone: Server, token: string, ca: string | Buffer;
const scopes: LaunchScope[] = [];
let restartGateway: () => Promise<void>;
let now = Date.now();
const pins = (r: Json) => ({
  generation: r.generation,
  ...(r.nativeSessionId ? { nativeSessionId: r.nativeSessionId } : {}),
  nativeTurnId: r.nativeTurnId,
  targetCommandId: r.currentCommandId,
});

async function worker(engineId: string) {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = (socket.address() as AddressInfo).port;
  await new Promise<void>((done) => socket.close(() => done()));
  const token = secret();
  const url = 'http://127.0.0.1:' + port;
  const child = spawn(
    process.execPath,
    [
      '--import',
      new URL('./fixtures/offline-session/isolate.mjs', import.meta.url).href,
      host,
      'serve',
      '--engine',
      engineId,
      '--state',
      join(root, engineId),
      '--port',
      String(port),
      '--project',
      join(root, 'work'),
      '--executable',
      process.execPath,
      '--model',
      selection(engineId).model,
    ],
    {
      cwd: root,
      env: {
        HOME: root,
        USERPROFILE: root,
        PATH: root,
        QA_ENGINE: engineId,
        WORKER_LOCAL_TOKEN: token,
        CODEX_HOME: join(root, '.codex'),
        CLAUDE_CONFIG_DIR: join(root, '.claude'),
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  children.push(child);
  for (let n = 0; n < 100 && child.exitCode === null; n++) {
    const r = await fetch(url + '/local/v1/identity', {
      headers: { authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(1000),
    }).catch(() => null);
    if (r?.ok) {
      const { storeId } = (await r.json()) as Json;
      scopes.push({ backendStoreId: storeId, engineId, projectId });
      return { connectionId: 'qa-' + engineId, token, url };
    }
    await delay(50);
  }
  throw Error('Offline bridge unavailable: ' + engineId);
}

function pair() {
  const id = key(),
    poll = secret(),
    devices = built.devices;
  const invite = devices.invitationResources(
    key(),
    [],
    scopes,
    ['OBSERVE', 'LAUNCH', 'CONTROL', 'INTERACT'],
    'qa-pin',
  );
  devices.request({
    pairingRequestId: id,
    inviteId: invite.inviteId,
    inviteSecret: invite.inviteSecret,
    pollingSecretHash: hash(poll),
    installationId: key(),
    label: 'QA',
  });
  devices.decide(id, true);
  return String(devices.redeem(id, poll, key()).accessToken);
}

function call(path: string, body?: Json, auth = token) {
  return new Promise<{ status: number; body: Json }>((done, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port: (phone.address() as AddressInfo).port,
        path: '/personal/v1' + path,
        method: body ? 'POST' : 'GET',
        ca,
        signal: AbortSignal.timeout(8000),
        headers: {
          authorization: 'Bearer ' + auth,
          'content-type': 'application/json',
          ...(body?.requestKey ? { 'Idempotency-Key': body.requestKey } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          try {
            done({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}
async function ok(path: string, body?: Json) {
  const r = await call(path, body);
  expect(r.status, path + ' ' + r.body.code).toBeGreaterThanOrEqual(200);
  expect(r.status, path + ' ' + r.body.code).toBeLessThan(300);
  return r.body;
}
async function finished(path: string) {
  for (let i = 0; i < 100; i++) {
    const r = await ok(path);
    if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(r.state)) {
      expect(r.state, String(r.reasonCode || r.failureCode)).toBe('SUCCEEDED');
      return r;
    }
    await delay(40);
  }
  throw Error('No terminal state: ' + path);
}
const base = (engine: string) => '/local-tasks/' + scopes.find((s) => s.engineId === engine)!.backendStoreId;
const calls = () =>
  readFileSync(join(root, 'calls.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Json);
async function create(engineId: string, instruction: string, extra: Json = {}) {
  const path = base(engineId);
  const pre = await ok(path + '/task-preflights', { projectId, engineId });
  const body = {
    projectId,
    engineId,
    requestKey: key(),
    optionsRevision: pre.optionsRevision,
    instruction,
    ...selection(engineId),
    ...extra,
  };
  const receipt = await ok(path + '/tasks', body);
  expect(receipt.taskId).toBeTruthy();
  return finished(path + '/tasks/' + receipt.taskId);
}

describe.skipIf(!existsSync(host) && !process.env.WORKERS_ROOT)('offline phone → Link → Worker', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'session-offline-'));
    mkdirSync(join(root, 'work'));
    mkdirSync(join(root, 'host-only'));
    writeFileSync(join(root, 'calls.jsonl'), '');
    const profiles = join(root, 'Library/Application Support/Claude/claude-code-sessions/test');
    mkdirSync(join(profiles, 'offline'), { recursive: true });
    writeFileSync(join(profiles, 'offline.profile-origin.json'), '{"mode":"local"}');
    const extraWorkerLocals = await Promise.all(engines.map(worker));
    const tls = provisionTlsMaterial(join(root, 'tls'), { commonName: 'localhost' });
    ca = tls.cert;
    // Source-mode Vitest has no packaged sibling script. Stage the real MCP
    // bundle and hook in the scratch directory, without running an MCP server.
    const script = join(root, 'xagt-collab-mcp.mjs');
    await build({
      entryPoints: [join(import.meta.dirname, '../src/xagt-mcp-main.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: script,
    });
    cpSync(join(import.meta.dirname, '../hooks'), join(root, 'hooks'), { recursive: true });
    const storeKey = randomBytes(32);
    restartGateway = async () => {
      if (phone?.listening) await new Promise<void>((done) => phone.close(() => done()));
      built?.store.close();
      built = buildContext({
        dataDir: join(root, 'gateway'),
        storeKey,
        tls,
        bind: '127.0.0.1',
        port: 9443,
        ownerBind: '127.0.0.1',
        ownerPort: 0,
        ownerToken: secret(),
        ownerClientToken: secret(),
        localCliOnly: true,
        extraWorkerLocals,
      });
      built.ctx.localSchedules = new LocalSchedules(
        built.store,
        String(built.devices.ownerStatus().personalHostId),
        built.ctx.localTasks as LocalTaskAccess,
        built.ctx.updatePreparation,
        () => now,
        built.devices,
      );
      if (!(built.ctx.approvals instanceof GatewayApprovals)) throw Error('Local approvals unavailable');
      built.ctx.botTasks = new BotTasks(
        built.store,
        built.ctx.localTasks as LocalTaskAccess,
        built.devices,
        built.ctx.approvals!,
        { node: process.execPath, script, origin: 'http://127.0.0.1:0' },
        built.ctx.localSchedules,
      );
      phone = createGatewayListener({ ctx: built.ctx, tls, bind: '127.0.0.1', port: 0 });
      phone.listen(0, '127.0.0.1');
      await once(phone, 'listening');
    };
    await restartGateway();
    token = pair();
  }, 30000);
  afterAll(async () => {
    if (phone?.listening) await new Promise<void>((done) => phone.close(() => done()));
    built?.store.close();
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) {
        const exit = once(child, 'exit');
        child.kill('SIGKILL');
        await exit;
      }
    if (root) rmSync(root, { recursive: true, force: true });
  });
  it.each(engines)(
    '%s continues a host-only transcript twice without creating a phone workspace',
    async (engineId) => {
      // Write a native transcript outside Link. No launch record or phone task exists.
      const marker = key(),
        path = base(engineId);
      const flag = engineId === 'codex' ? 'exec' : engineId === 'codex-desktop' ? '--prompt' : '-p';
      execFileSync(
        process.execPath,
        [join(import.meta.dirname, 'fixtures/offline-session/vendor.mjs'), flag, 'QA_NEW ANCHOR-' + marker],
        { cwd: join(root, 'host-only'), env: { HOME: root, PATH: root, QA_ENGINE: engineId } },
      );
      const sessionId = calls().at(-1)!.sessionId;
      if (engineId === 'claude-desktop') {
        // Claude.app registers an otherwise indistinguishable CLI transcript.
        const directory = join(root, 'Library/Application Support/Claude/claude-code-sessions/test/offline');
        writeFileSync(
          join(directory, 'local_' + sessionId + '.json'),
          JSON.stringify({ cliSessionId: sessionId, cwd: join(root, 'host-only'), lastActivityAt: Date.now() }),
        );
      }
      const longReply = 'abc中🙂\n'.repeat(12000) + 'END-REPLY';
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQMHAAAAEEAJGibWOuAAAAAElFTkSuQmCC';
      if (engineId === 'claude-desktop') {
        appendFileSync(join(root, '.claude', 'projects', 'qa', sessionId + '.jsonl'),
          JSON.stringify({type: 'assistant', message: {content: longReply}}) + '\n');
      } else if (engineId === 'codex-desktop') {
        const changes = Object.fromEntries(['a', 'b', 'c'].map(name => [
          join(root, 'host-only', name), {type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new'},
        ]));
        appendFileSync(join(root, '.codex', 'sessions', 'rollout-' + sessionId + '.jsonl'), [
          {type: 'event_msg', payload: {type: 'task_started', turn_id: 'review-1'}},
          {type: 'response_item', payload: {type: 'message', role: 'user', content:
            Array.from({length: 4}, () => ({type: 'input_image', image_url: 'data:image/png;base64,' + png}))}},
          {type: 'event_msg', payload: {type: 'item_completed', turn_id: 'review-1',
            item: {type: 'FileChange', status: 'completed', id: 'change-1', changes}}},
          {type: 'event_msg', payload: {type: 'task_complete', turn_id: 'review-1'}},
        ].map(row => JSON.stringify(row)).join('\n') + '\n');
      }
      const page = await ok(
        path + '/history/sessions/' + sessionId + '?engine=' + engineId + '&limit=20&continuation=1',
      );
      expect(page.continuation?.route).toBeTruthy();
      const poll = await ok(path + '/history/sessions/' + sessionId + '?engine=' + engineId +
        '&projectId=' + page.continuation.projectId + '&after=0&sessionRoute=' + page.continuation.route);
      expect(poll.sessionId).toBe(sessionId);
      const scoped = path + '/history/sessions/' + sessionId + '?engine=' + engineId +
        '&projectId=' + page.continuation.projectId;
      expect((await call(scoped)).status).toBe(404);
      expect((await call(scoped + '&hostSession=1')).status).toBe(400);
      expect((await call(scoped + '&sessionRoute=' + '0'.repeat(64))).status).toBe(403);
      const auth = '&sessionRoute=' + page.continuation.route;
      if (engineId === 'claude-desktop') {
        const ref = page.items.at(-1).textRef;
        const text = scoped + '&textRef=' + ref + '&textIndex=';
        expect((await call(text + 0)).status).toBe(404);
        const bytes = [];
        for (const i of [0, 1]) {
          const {textPart} = await ok(text + i + auth);
          expect(textPart.ref).toBe(ref);
          bytes.push(Buffer.from(textPart.data, 'base64'));
        }
        expect(Buffer.concat(bytes).toString()).toBe(longReply);
      } else if (engineId === 'codex-desktop') {
        const detail = scoped + '&display=control';
        const review = detail + '&reviewTurn=review-1';
        expect((await call(review)).status).toBe(404);
        expect((await ok(review + auth)).review.changes).toHaveLength(3);
        const refs = page.items.find((row: Json) => row.userImages)?.userImages;
        expect(new Set(refs).size).toBe(4);
        for (const ref of refs) {
          const image = detail + '&imageRef=' + ref + '&imageIndex=0';
          expect((await call(image)).status).toBe(404);
          expect((await ok(image + auth)).image).toMatchObject({ref, index: 0, data: png});
          const source = page.items.find((row: Json) => row.userImages)?.imageVersions?.[ref];
          if (source) {
            const small = image + '&imageVariant=thumbnail';
            expect((await call(small)).status).toBe(404);
            expect((await ok(small + auth)).image).toMatchObject({
              ref, sourceSHA256: source.sha256, hasMore: false, variant: 'original', data: png,
            });
          }
        }
      }
      writeFileSync(join(root, 'host-only', 'route-mention.txt'), 'fixture');
      const fileSearch = path + '/projects/' + page.continuation.projectId + '/file-search?engine=' + engineId
        + '&q=route-mention&sessionId=' + sessionId;
      expect((await ok(fileSearch + '&sessionRoute=' + page.continuation.route)).paths).toContain('route-mention.txt');
      expect((await call(fileSearch)).status).toBe(409);
      expect((await call(fileSearch + '&sessionRoute=' + '0'.repeat(64))).status).toBe(403);
      expect((await call(fileSearch + '&hostSession=1')).status).toBe(400);
      const context = await ok(scoped + '&contextOnly=1&sessionRoute=' + page.continuation.route);
      expect(context.contextOnly).toBe(true);
      const extensions = await ok(scoped + '&extensionsOnly=1&sessionRoute=' + page.continuation.route);
      expect(extensions.extensionsOnly).toBe(true);
      const before = calls().length;
      for (let turn = 1; turn <= 2; turn++) {
        const receipt = await ok(path + '/tasks', {
          requestKey: key(),
          engineId,
          continueSessionId: sessionId,
          sessionRoute: page.continuation.route,
          optionsRevision: page.continuation.optionsRevision,
          instruction: 'QA_RESUME ' + turn,
          ...selection(engineId),
        });
        const reply = await finished(path + '/tasks/' + receipt.taskId);
        expect(calls().at(-1)).toMatchObject({cwd: realpathSync(join(root, 'host-only'))});
        expect(reply.nativeSessionId).toBe(sessionId);
        expect(reply.output).toContain(engineId + '/RESUME/' + marker);
      }
      expect(
        calls()
          .slice(before)
          .map((call) => call.resume),
      ).toEqual([sessionId, sessionId]);
    },
  );

  it.each(engines)('%s creates, continues once, and keeps side answers separate', async (engineId) => {
    const marker = key(),
      path = base(engineId);
    const first = await create(engineId, 'QA_NEW ANCHOR-' + marker, { sharedSession: true });
    expect(first.output).toContain(marker);
    const sessionId = first.nativeSessionId;
    const history = path + '/history/sessions/' + sessionId + '?engine=' + engineId;
    const page = await ok(history + '&continuation=1');
    expect(page.continuation?.route).toBeTruthy();
    const body = {
      requestKey: key(),
      continueSessionId: sessionId,
      sessionRoute: page.continuation.route,
      engineId,
      optionsRevision: page.continuation.optionsRevision,
      instruction: 'QA_RESUME',
      ...selection(engineId),
    };
    const before = calls().length;
    const receipt = await ok(path + '/tasks', body);
    const second = await finished(path + '/tasks/' + receipt.taskId);
    expect(second.nativeSessionId).toBe(sessionId);
    expect(second.output).toContain(engineId + '/RESUME/' + marker);
    expect((await ok(path + '/tasks', body)).taskId).toBe(receipt.taskId);
    expect(calls().slice(before)).toMatchObject([{ engine: engineId, resume: sessionId, ...selection(engineId) }]);
    const prior = (await ok(history)).items;
    const question = await ok(path + '/history/questions', {
      requestKey: key(),
      sessionId,
      question: 'QA_SIDE',
      questionTarget: scopes.find(s=>s.engineId===engineId),
      engine: engineId,
      ...selection(engineId),
    });
    const questionId = question.result.questionId;
    await expect
      .poll(
        async () => {
          const page = await ok(path + '/history/questions?sessionId=' + sessionId);
          return page.items.find((q: Json) => q.questionId === questionId);
        },
        { timeout: 3000, interval: 40 },
      )
      .toMatchObject({ state: 'RUNNING', progress: engineId + '/SIDE/' });
    writeFileSync(join(root, 'finish-' + engineId), '');
    const answer = await finished(path + '/history/questions/' + questionId);
    expect(answer.progress).toBeUndefined();
    expect(answer.answer).toBe(engineId + '/SIDE/' + marker);
    expect((await ok(history)).items).toEqual(prior);
  });
  it.each(engines.flatMap((from) => engines.filter((to) => to !== from).map((to) => [from, to])))(
    'hands off %s → %s with source context, preserving the original',
    async (from, to) => {
      const marker = key();
      const source = await create(from, 'QA_NEW ANCHOR-' + marker, { sharedSession: true });
      const path = base(from) + '/history/sessions/' + source.nativeSessionId + '?engine=' + from;
      const prior = (await ok(path)).items;
      const target = await create(to, 'QA_HANDOFF', { adoptEngine: from, adoptSessionId: source.nativeSessionId });
      expect(target.nativeSessionId).not.toBe(source.nativeSessionId);
      expect(target.output).toContain(to + '/HANDOFF/' + marker);
      expect((await ok(path)).items).toEqual(prior);
      expect(calls().at(-1)).toMatchObject({ engine: to, ...selection(to) });
    },
  );

  it('fails closed on stale routes, forged workspace, different phone, revoked token and changed request', async () => {
    const engineId = 'codex',
      path = base(engineId);
    const first = await create(engineId, 'QA_NEW ANCHOR-' + key(), { sharedSession: true });
    const sessionId = first.nativeSessionId;
    const page = await ok(path + '/history/sessions/' + sessionId + '?engine=codex&continuation=1');
    const body = {
      requestKey: key(),
      continueSessionId: sessionId,
      sessionRoute: page.continuation.route,
      engineId,
      optionsRevision: page.continuation.optionsRevision,
      instruction: 'QA_RESUME',
      ...selection(engineId),
    };
    const before = calls().length;
    for (const [change, code] of [
      [{ model: 'removed-model' }, 'MODEL_REF_UNKNOWN'],
      [{ effort: 'unsupported' }, 'MODEL_EFFORT_UNSUPPORTED'],
    ] as const) {
      const rejected = await call(path + '/tasks', { ...body, ...change, requestKey: key() });
      expect(rejected).toMatchObject({ status: 200, body: { state: 'REJECTED', code } });
    }
    const scope=scopes.find(s=>s.engineId===engineId)!;
    const question={sessionId,engine:engineId,question:'QA_SIDE',requestKey:key()};
    for(const [fields,status] of [
      [{questionTarget:{...scope,root}},400],
      [{resolvedQuestionWorkspace:{...scope,root}},400],
      [{questionTarget:{...scope,projectId:'ungranted'}},403],
      [{questionTarget:{...scope,engineId:'claude'}},409],
    ] as const) {
      expect((await call(path+'/history/questions',{...question,...fields})).status).toBe(status);
    }
    const other = pair();
    expect((await call(path + '/tasks', body, other)).status).toBe(403);
    built.devices.revoke(built.devices.authenticate(other).id);
    expect((await call(path + '/tasks', body, other)).status).toBe(401);
    for (const field of [{ projectId: 'other' }, { accessMode: 'open' }, { cwd: root }]) {
      expect((await call(path + '/tasks', { ...body, ...field })).status).toBe(400);
    }
    expect((await call(path + '/tasks', { ...body, continueSessionId: key() })).status).toBe(403);
    expect(calls()).toHaveLength(before);
    const receipt = await ok(path + '/tasks', body);
    await finished(path + '/tasks/' + receipt.taskId);
    expect((await ok(path + '/task-requests/' + body.requestKey)).taskId).toBe(receipt.taskId);
    expect((await call(path + '/tasks', { ...body, instruction: 'changed' })).status).toBe(409);
    expect(calls()).toHaveLength(before + 1);
  });

  it.each(engines)('%s reports a crashed provider once and accepts the next request', async (engineId) => {
    const path = base(engineId),
      before = calls().length;
    const pre = await ok(path + '/task-preflights', { projectId, engineId });
    const body = {
      requestKey: key(),
      engineId,
      projectId,
      optionsRevision: pre.optionsRevision,
      instruction: 'QA_FAIL',
      ...selection(engineId),
    };
    const receipt = await ok(path + '/tasks', body);
    const task = path + '/tasks/' + receipt.taskId;
    await expect.poll(async () => (await ok(task)).state, { timeout: 4000 }).toBe('FAILED');
    expect((await ok(path + '/tasks', body)).taskId).toBe(receipt.taskId);
    const marker = key();
    expect((await create(engineId, 'QA_NEW ANCHOR-' + marker)).output).toContain(marker);
    expect(
      calls()
        .slice(before)
        .map((c) => c.action),
    ).toEqual(['FAIL', 'NEW']);
  });

  it('recovers the send receipt across a gateway restart without a second dispatch', async () => {
    const engineId = 'codex',
      path = base(engineId),
      marker = key();
    const pre = await ok(path + '/task-preflights', { projectId, engineId });
    const body = {
      requestKey: key(),
      projectId,
      engineId,
      optionsRevision: pre.optionsRevision,
      instruction: 'QA_NEW ANCHOR-' + marker,
      ...selection(engineId),
    };
    const before = calls().length;
    await ok(path + '/tasks', body);
    await restartGateway();
    const recovered = await ok(path + '/task-requests/' + body.requestKey);
    expect(recovered.taskId).toBeTruthy();
    expect((await ok(path + '/tasks', body)).taskId).toBe(recovered.taskId);
    const result = await finished(path + '/tasks/' + recovered.taskId);
    expect(result.output).toContain(marker);
    expect(calls()).toHaveLength(before + 1);
  });

  it.each(['codex', 'claude'])('creates a %s Bot once and follows up on its original thread', async (engineId) => {
    const marker = key(),
      path = base(engineId);
    const pre = await ok(path + '/task-preflights', { projectId, engineId });
    const body = {
      ...scopes.find((s) => s.engineId === engineId),
      requestKey: key(),
      optionsRevision: pre.optionsRevision,
      instruction: 'QA_BOT ANCHOR-' + marker,
      targets: [],
      delegate: false,
      spawn: false,
    };
    const receipt = await ok('/bot-tasks', body);
    expect(receipt.taskId, receipt.code).toBeTruthy();
    const task = path + '/tasks/' + receipt.taskId;
    const first = await finished(task);
    expect(first.output).toContain(marker);
    expect((await ok('/bot-tasks', body)).taskId).toBe(first.taskId);
    expect((await ok('/bot-tasks')).items).toContainEqual(expect.objectContaining({ taskId: first.taskId }));
    const follow = {
      requestKey: key(),
      ...pins(first),
      kind: 'NATIVE_FOLLOW_UP',
      content: 'QA_FOLLOW',
      ...selection(engineId),
    };
    const before = calls().length;
    await ok(task + '/messages', follow);
    const reply = await finished(task);
    expect(reply.nativeSessionId).toBe(first.nativeSessionId);
    expect(reply.output).toContain(engineId + '/FOLLOW/' + marker);
    await ok(task + '/messages', follow);
    expect(calls()).toHaveLength(before + 1);
  });

  it.each(engines)('%s saves and executes one phone schedule exactly once', async (engineId) => {
    const target = scopes.find((s) => s.engineId === engineId)!;
    const device = built.devices.authenticate(token);
    const grants = built.devices.localScheduleGrant(device.id);
    const marker = key(),
      schedule = { kind: 'once', at: new Date(now + 60000).toISOString() };
    const body = {
      requestKey: key(),
      target,
      instruction: 'QA_SCHEDULE ANCHOR-' + marker,
      timezone: 'Asia/Shanghai',
      schedule,
      launch: selection(engineId),
    };
    expect((await call('/local-schedules', body)).status).toBe(403);
    built.devices.setLocalScheduleGrant(device.id, { expectedRevision: grants.revision, launchScopes: [target] });
    const rule = await ok('/local-schedules', body);
    expect((await ok('/local-schedules', body)).ruleId).toBe(rule.ruleId);
    const before = calls().length,
      scheduler = built.ctx.localSchedules!;
    await scheduler.tick();
    expect(calls()).toHaveLength(before);
    now += 60000;
    await scheduler.tick();
    const occurrence = scheduler.occurrences(rule.ruleId).items as Json[];
    expect(occurrence).toHaveLength(1);
    expect(occurrence[0].taskId, occurrence[0].code).toBeTruthy();
    const task = await finished(base(engineId) + '/tasks/' + occurrence[0].taskId);
    expect(task.output).toContain(engineId + '/SCHEDULE/' + marker);
    await scheduler.tick();
    await scheduler.tick();
    expect(scheduler.occurrences(rule.ruleId).items).toMatchObject([{ state: 'succeeded' }]);
    expect(calls().slice(before)).toMatchObject([{ engine: engineId, ...selection(engineId) }]);
  });

  it.each(engines)('%s rejects a stale stop and cancels only the selected running turn', async (engineId) => {
    const path = base(engineId),
      before = calls().length;
    const pre = await ok(path + '/task-preflights', { projectId, engineId });
    const receipt = await ok(path + '/tasks', {
      requestKey: key(),
      engineId,
      projectId,
      optionsRevision: pre.optionsRevision,
      instruction: 'QA_STOP',
      ...selection(engineId),
    });
    const task = path + '/tasks/' + receipt.taskId;
    await expect.poll(() => calls().length, { timeout: 5000, interval: 30 }).toBe(before + 1);
    const active = await ok(task);
    expect(active.state).toBe('RUNNING');
    const command = { requestKey: key(), ...pins(active), intent: 'STOP' };
    expect((await call(task + '/commands', { ...command, requestKey: key(), generation: 'stale' })).status).toBe(
      409,
    );
    expect((await ok(task)).state).toBe('RUNNING');
    expect((await ok(task + '/commands', command)).state).toBe('OBSERVED');
    expect((await ok(task + '/commands', command)).state).toBe('OBSERVED');
    await expect.poll(async () => (await ok(task)).state, { timeout: 5000 }).toBe('CANCELLED');
    expect(calls()).toHaveLength(before + 1);
  });
});
