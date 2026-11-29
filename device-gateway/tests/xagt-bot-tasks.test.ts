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
    authorizedScope: (d: Device) => ({ resources: d.resources ?? [] }),
    updateScopeResources: (_deviceId: string, _requestId: string, _revision: string, _resources: unknown[],
      scopes: typeof launchScopes, actions: string[]) => {
      other.launchScopes = scopes; other.actions = actions;
      return {};
    },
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
    activeDevice: (id: string) => id === 'other' ? other : owner,
    appendLaunchedTask: (_device: string, _revision: number, backend: string, _project: string, _engine: string, task: string) => {
      allowed.add(backend + ':' + task);
    },
  };
  const facts = new Map<string, Record<string, unknown>>();
  const launchWork = new Map<string, Record<string, unknown>>();
  const messages = new Map<string, Record<string, unknown>>();
  const tokens: string[] = [];
  const launched: unknown[] = [];
  const children: Record<string, unknown>[] = [];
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
  const port: Pick<LocalTaskAccess, 'launchBot' | 'recoverBotLaunch' | 'nativeCall' | 'ownerCatalog'> = {
    ownerCatalog: async () => ({ backendStoreId: 'codex-store', projects: [{projectId:'workspace'}], engines: [{engineId:'codex'}] }),
    launchBot: async (_token, backend, wire, _key, runner) => {
      launched.push(wire);
      count++;
      if (pauseLaunch) await pauseLaunch;
      const taskId = 'native-main-' + count;
      facts.set(taskId, { ...fact(backend, 'codex', taskId, 'codex-thread-' + count), cwd: (wire as {cwd: string}).cwd });
      allowed.add(backend + ':' + taskId);
      tokens.push(String(runner.token));
      return { status: 200, body: { state: 'OBSERVED', taskId } };
    },
    recoverBotLaunch: async () => { throw new Error('Unexpected recovery'); },
    nativeCall: async (backend, method, path, input, requestKey, _deadline, recheck) => {
      recheck?.();
      if (path === '/task-preflights') return { status: 200, body: { projectId: 'workspace', engineId: backend === 'codex-store' ? 'codex' : 'claude', workspaceRoot: '/work', botWorkspaces: ['/work','/work/selected'], optionsRevision: 'v1' } };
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
        children.push(body);
        const taskId = 'native-execution-' + (++nextNativeId);
        const sid = body.adoptSessionId ?? 'new-native-session';
        facts.set(taskId, { ...fact(backend, body.engineId!, taskId, sid), cwd: body.cwd, accessMode: body.accessMode });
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

    expect(launched[0]).toMatchObject({ cwd: '/work', accessMode: 'workspace' });
    const request = { requestKey: 'one-tool-use', tool: 'exec_command', question: '允许写入指定文件？',
      details: { command: 'touch ../approved.txt' } };
    await expect(rpc('workspace_approval', request)).rejects.toMatchObject({ code: 'DEVICE_SCOPE_DENIED' });
    const adjustable = { ...first, targets: [], requestKey: 'request-adjustable', cwd: '/work/selected', accessMode: 'phone' };
    await expect(bots.create('phone', { ...adjustable, cwd: '/unlisted' })).rejects.toMatchObject({ code: 'BOT_TARGET_OUT_OF_SCOPE' });
    await expect(bots.create('phone', { ...adjustable, accessMode: 'unknown' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await bots.create('phone', adjustable);
    expect(launched.at(-1)).toMatchObject({ cwd: '/work/selected', accessMode: 'phone' });
    const ask = () => rpc('workspace_approval', request, 3);
    expect(await ask()).toEqual({ state: 'PENDING' });
    expect(await ask()).toEqual({ state: 'PENDING' });
    const cards = ((await approvals.list(owner)).items as Record<string, unknown>[]).filter(item => item.sessionRef === 'codex-thread-3');
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card).toMatchObject({ projectDir: '/work/selected', options: ['允许本次','拒绝'] });
    await expect(approvals.decide(other, String(card.approvalId), { decision: 'APPROVED' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(approvals.decide(owner, String(card.approvalId), { decision: 'APPROVED_SESSION' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await approvals.decide(owner, String(card.approvalId), { decision: 'APPROVED' });
    expect(await ask()).toEqual({ state: 'APPROVED' });
    expect(await rpc('workspace_approval', { ...request, requestKey: 'another-tool-use' }, 3)).toEqual({ state: 'PENDING' });
    await expect(rpc('workspace_approval', request, 3, 'codex-thread-1')).rejects.toMatchObject({ code: 'WORKGROUP_SESSION_UNVERIFIED' });

    expect(children.find(child => child.adoptSessionId)).not.toHaveProperty('accessMode');
    expect(children.find(child => child.botExecution)).toMatchObject({ accessMode: 'workspace' });
    await bots.create('phone', { ...adjustable, requestKey: 'open-main', accessMode: 'open' });
    expect(launched.at(-1)).toMatchObject({ accessMode: 'open' });
    for (const [bot, accessMode] of [[3,'phone'], [4,'open']] as const) {
      const spawned = await rpc('spawn', { ...launchScopes[1], instruction: 'child', requestKey: 'new-child' }, bot);
      const approval = approvals.lookup(owner, String(spawned.approvalId));
      expect(approval.toolInput).toMatchObject({ accessMode });
      const previous = children.length;
      // What the phone is reviewing stays pinned if the coordinator is edited meanwhile.
      facts.get('native-main-' + bot)!.accessMode = 'workspace';
      await bots.tick();
      expect(children).toHaveLength(previous);
      await approvals.decide(owner, String(spawned.approvalId), { decision: 'APPROVED' });
      await bots.tick();
      expect(children.at(-1)).toMatchObject({ accessMode, botExecution: true });
      expect(children).toHaveLength(previous + 1);
    }

    const changed = await rpc('spawn', { ...launchScopes[1], instruction: 'follow current setting', requestKey: 'updated-parent' }, 4);
    expect(approvals.lookup(owner, String(changed.approvalId)).toolInput).toMatchObject({ accessMode: 'workspace' });
    await approvals.decide(owner, String(changed.approvalId), { decision: 'DENIED' });

    other.launchScopes = []; other.actions = ['OBSERVE','INTERACT','APPROVE'];
    expect(bots.workspaceRequest('other')).toEqual({ state: 'NONE' });
    expect(bots.workspaceRequest('other', { requestKey: 'ask-project' })).toEqual({ state: 'PENDING' });
    expect(bots.workspaceRequest('other', { requestKey: 'retry' })).toEqual({ state: 'PENDING' });
    const review = await bots.pendingWorkspaces();
    expect(review.requests).toHaveLength(1);
    expect(review.projects).toEqual([{ ...launchScopes[0], path: '/work' }]);
    expect(other.launchScopes).toEqual([]);
    const requestId = review.requests[0]!.requestId;
    await expect(bots.decideWorkspace(other.id, { requestId, project: launchScopes[1] })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(bots.decideWorkspace(other.id, { requestId, project: null })).resolves.toEqual({state: 'DENIED'});
    expect(other.launchScopes).toEqual([]);
    bots.workspaceRequest('other', { requestKey: 'ask-again' });
    const second = (await bots.pendingWorkspaces()).requests[0]!;
    await expect(bots.decideWorkspace(other.id, { requestId, project: review.projects[0] })).rejects.toMatchObject({code:'NOT_FOUND'});
    await expect(bots.decideWorkspace(other.id, { requestId: second.requestId, project: { ...launchScopes[0], path: '/other' } }))
      .rejects.toMatchObject({ code: 'BOT_TARGET_OUT_OF_SCOPE' });
    await bots.decideWorkspace(other.id, { requestId: second.requestId, project: review.projects[0] });
    expect(other.launchScopes).toEqual([launchScopes[0]]);
    expect(() => bots.checkWorkspaceSync(other.id, launchScopes)).toThrow();
    expect(() => bots.checkWorkspaceSync(other.id, [launchScopes[0]!])).not.toThrow();
    expect(() => bots.checkWorkspaceSync(other.id, [])).not.toThrow();
    expect(bots.workspaceRequest('other')).toEqual({state: 'APPROVED'});
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
