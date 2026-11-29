import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { GatewayStore } from '../src/store.js';
import { GatewayApprovals } from '../src/approvals.js';
import { BotTasks } from '../src/xagt/bot-tasks.js';
import { fail, type Device } from '../src/protocol.js';
import type { LocalTaskAccess } from '../src/local-tasks.js';

it('keeps two Bot tasks separate, delegates to the selected Claude round, and gates spawning on the original phone', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'xagt-bot-'));
  const store = new GatewayStore(directory);
  const launchScopes = [
    { backendStoreId: 'codex-store', projectId: 'workspace', engineId: 'codex' },
    { backendStoreId: 'claude-store', projectId: 'workspace', engineId: 'claude' },
  ];
  const owner = { id: 'phone', revision: 1, actions: ['OBSERVE','INTERACT','LAUNCH','APPROVE'], launchScopes } as unknown as Device;
  const other = { ...owner, id: 'other' };
  const allowed = new Set<string>();
  const auth = {
    authenticate: (token: string) => token === 'phone' ? owner : other,
    authorizeLocal: (token: string, backend: string, task: string) => {
      if (token !== 'phone' || !allowed.has(backend + ':' + task)) fail('DEVICE_SCOPE_DENIED', 403);
      return owner;
    },
    authorizeLocalDevice: (id: string, backend: string, task: string) => auth.authorizeLocal(id, backend, task),
    authorizeLaunch: (token: string, backend: string, project: string, engine: string) => {
      if (token !== 'phone' || !launchScopes.some(p => p.backendStoreId === backend && p.projectId === project && p.engineId === engine)) {
        fail('DEVICE_SCOPE_DENIED', 403);
      }
      return owner;
    },
    activeDevice: () => owner,
    appendLaunchedTask: (_device: string, _revision: number, backend: string, _project: string, _engine: string, task: string) => {
      allowed.add(backend + ':' + task);
    },
  };
  const facts = new Map<string, Record<string, unknown>>();
  const launchWork = new Map<string, Record<string, unknown>>();
  const messages = new Map<string, Record<string, unknown>>();
  const tokens: string[] = [];
  const bytes = Buffer.from('<svg><!--' + 'x'.repeat(4000) + '--></svg>');
  const digest = createHash('sha256').update(bytes).digest('hex');
  let count = 0;
  let nextNativeId = 0;
  let unblockLaunch: (() => void) | undefined;
  let pauseLaunch: Promise<void> | undefined;
  const fact = (backend: string, engine: string, taskId: string, nativeSessionId: string) => ({
    taskId, storeId: backend, projectId: 'workspace', engineId: engine, generation: taskId,
    nativeSessionId, cwd: '/work', quiescent: true, capabilities: { followUp: true }, state: 'SUCCEEDED',
    nativeTurnId: 'turn-0', currentCommandId: null, output: 'Bot progress',
  });
  const port: Pick<LocalTaskAccess, 'launchBot' | 'recoverBotLaunch' | 'nativeCall'> = {
    launchBot: async (_token, backend, _wire, _key, runner) => {
      count++;
      if (pauseLaunch) await pauseLaunch;
      const taskId = 'native-main-' + count;
      facts.set(taskId, fact(backend, 'codex', taskId, 'codex-thread-' + count));
      allowed.add(backend + ':' + taskId);
      tokens.push(String(runner.token));
      return { status: 200, body: { state: 'OBSERVED', taskId } };
    },
    recoverBotLaunch: async () => { throw new Error('Unexpected recovery'); },
    nativeCall: async (backend, method, path, input, requestKey, _deadline, recheck) => {
      recheck?.();
      if (path === '/task-preflights') return { status: 200, body: { workspaceRoot: '/work', optionsRevision: 'v1', botMcp: true } };
      if (path.startsWith('/history?')) return { status: 200, body: { items: [
        { id: 'claude-original', engine: 'claude', cwd: '/work', title: '怪兽画稿' },
        { id: 'claude-ideas', engine: 'claude', cwd: '/work', title: '关卡构思' },
        { id: 'elsewhere', engine: 'claude', cwd: '/different', title: '私人笔记' },
      ] } };
      if (path === '/tasks' && method === 'GET') return { status: 200, body: { items: [...facts.values()] } };
      if (path === '/tasks' && method === 'POST') {
        const body = input as Record<string, string>;
        const prior = launchWork.get(requestKey!);
        if (prior) return { status: 200, body: prior };
        const taskId = 'native-execution-' + (++nextNativeId);
        const sid = body.adoptSessionId ?? 'new-native-session';
        facts.set(taskId, fact(backend, body.engineId!, taskId, sid));
        const receipt = { taskId, operation: 'LAUNCH', requestKey, result: { round: {
          nativeSessionId: sid, nativeTurnId: 'turn-new', executionState: 'SUCCEEDED', summary: '试玩完成',
        } } };
        launchWork.set(requestKey!, receipt);
        return { status: 200, body: receipt };
      }
      const parts = path.split('/');
      if (parts[1] === 'task-requests') return { status: 200, body: launchWork.get(parts[2]!)! };
      const taskId = parts[2]!;
      if (parts[3] === 'interaction-requests') {
        const receipt = messages.get(parts[4]!);
        return { status: receipt ? 200 : 404, body: receipt ?? { code: 'REQUEST_NOT_FOUND' } };
      }
      if (parts[3] === 'messages' && method === 'POST') {
        const body = input as Record<string, string>;
        const receipt = { taskId, requestKey, operation: 'NATIVE_FOLLOW_UP', content: body.content,
          result: { nativeTurnId: 'turn-walk', nativeSessionId: body.nativeSessionId, executionState: 'SUCCEEDED', summary: '两帧已交' } };
        messages.set(requestKey!, receipt);
        return { status: 200, body: receipt };
      }
      if (parts[3] === 'files') return { status: 200, body: parts[4] ? { bytes: bytes.toString('base64') } : { items: [
        { fileId: 'file-walk', taskId, nativeTurnId: 'turn-walk', state: 'staged', name: 'walk.svg', size: bytes.length, sha256: digest },
        { fileId: 'file-old', taskId, nativeTurnId: 'turn-old', state: 'staged', name: 'old.svg', size: bytes.length, sha256: digest },
      ] } };
      return { status: 200, body: facts.get(taskId)! };
    },
  };
  const approvals = new GatewayApprovals(store, { activeDevices: () => [owner, other] });
  const bots = new BotTasks(store, port, auth, approvals, { origin: 'http://127.0.0.1:1', node: '/node', script: '/xagt-mcp.mjs' });
  const first = { ...launchScopes[0], requestKey: 'request-a', instruction: '做成小游戏', optionsRevision: 'v1',
    targets: [{ ...launchScopes[1], sessionId: 'claude-original' }] };
  const rpc = (operation: string, args: object, bot = 1, threadId = 'codex-thread-' + bot) =>
    bots.rpc(tokens[bot - 1], { operation, arguments: args, threadId });
  try {
    pauseLaunch = new Promise(resolve => { unblockLaunch = resolve; });
    const creating = bots.create('phone', first);
    const duplicate = await bots.create('phone', { ...first });
    expect(duplicate.state).toBe('CREATING');
    expect((await bots.list('phone')).items).toEqual([duplicate]);
    unblockLaunch!();
    pauseLaunch = undefined;
    const a = await creating;
    const b = await bots.create('phone', { ...first, requestKey: 'request-b', instruction: '另做一件事' });
    expect(a.taskId).not.toBe(b.taskId);
    expect(await bots.create('phone', { ...first, engineId: first.engineId })).toEqual(a);
    expect(count).toBe(2);
    expect((await bots.list('phone')).items).toHaveLength(2);
    expect((await bots.list('other')).items).toEqual([]);
    await expect(rpc('sessions', {}, 1, 'codex-thread-2')).rejects.toMatchObject({ code: 'WORKGROUP_SESSION_UNVERIFIED' });
    await expect(bots.create('phone', { ...first, requestKey: 'request-c', targets: [{ ...launchScopes[1], sessionId: 'elsewhere' }] }))
      .rejects.toMatchObject({ code: 'BOT_TARGET_OUT_OF_SCOPE' });

    const candidates = await bots.references('phone', String(a.botId));
    expect(candidates.items.map(item => item.sessionId)).toEqual(['claude-ideas']);
    await expect(bots.addReference('other', String(a.botId), { ...launchScopes[1], sessionId: 'claude-ideas' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await bots.addReference('phone', String(a.botId), { ...launchScopes[1], sessionId: 'claude-ideas' });
    expect((await bots.references('phone', String(a.botId))).items).toEqual([]);
    expect((await rpc('sessions', {}, 2)).items).toHaveLength(1);
    const sessions = await rpc('sessions', {});
    expect(sessions.items).toHaveLength(2);
    const [selected] = sessions.items as { targetRef: string }[];
    const sent = await rpc('delegate', { targetRef: selected!.targetRef, instruction: '画两帧', requestKey: 'walk' });
    await bots.tick();
    await bots.tick();
    await bots.tick();
    expect([...messages.values()].map(m => m.taskId)).toEqual(['native-execution-1', a.taskId]);
    expect(messages.get(String(sent.delegationId))?.result).toMatchObject({ nativeSessionId: 'claude-original' });
    const status = await rpc('status', { delegationId: sent.delegationId });
    expect(status.result).toMatchObject({ files: [{ name: 'walk.svg', sha256: digest }], nativeTurnId: 'turn-walk' });
    await expect(rpc('read', { delegationId: sent.delegationId, fileId: 'file-walk', sha256: digest }))
      .resolves.toMatchObject({ text: bytes.toString() });
    await expect(rpc('status', { delegationId: sent.delegationId }, 2)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const spawn = await rpc('spawn', { ...launchScopes[1], instruction: '独立试玩', requestKey: 'tester' });
    await bots.tick();
    expect(nextNativeId).toBe(1);
    expect((await approvals.list(other)).items).toEqual([]);
    await expect(approvals.decide(other, String(spawn.approvalId), { decision: 'APPROVED' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await approvals.decide(owner, String(spawn.approvalId), { decision: 'APPROVED' });
    await bots.tick();
    await bots.tick();
    expect(nextNativeId).toBe(2);
    expect((await rpc('status', { delegationId: spawn.delegationId })).result).toMatchObject({ summary: '试玩完成', nativeTurnId: 'turn-new' });
    expect([...messages.values()].at(-1)?.taskId).toBe(a.taskId);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
