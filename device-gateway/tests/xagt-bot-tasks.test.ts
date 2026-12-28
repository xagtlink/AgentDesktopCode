import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { GatewayStore } from '../src/store.js';
import { GatewayApprovals } from '../src/approvals.js';
import { BotTasks } from '../src/xagt/bot-tasks.js';
import { LocalSchedules } from '../src/local-schedules.js';
import { fail, type Device } from '../src/protocol.js';
import type { LocalTaskAccess } from '../src/local-tasks.js';

it('delivers a scheduled Bot message once to the verified original session after it becomes idle', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'xagt-bot-schedule-'));
  const store = new GatewayStore(directory);
  try {
    const target = { backendStoreId: 'codex-store', projectId: 'workspace', engineId: 'codex' };
    const owner = { id: 'phone', revision: 1, actions: ['OBSERVE', 'INTERACT', 'LAUNCH'],
      launchScopes: [target], localScheduleGrant: { deviceRevision: 1, revision: 1, launchScopes: [target] } } as Device;
    const token = 'xbot-' + 'a'.repeat(43);
    const botId = 'a'.repeat(64);
    const taskId = 'original-task';
    const threadId = 'original-thread';
    store.put('xagt-bot-tasks', botId, { id: botId, token, taskId, deviceId: owner.id, project: target, cwd: '/work' });
    let authorized = true;
    let busy = true;
    let now = Date.parse('2026-11-30T00:00:00Z');
    let sent = 0;
    let receipt: Record<string, unknown> | undefined;
    const unexpected = () => { throw new Error('Unexpected native operation'); };
    const port = {
      ownerCatalog: unexpected, linkTargets: unexpected, launchBot: unexpected, recoverBotLaunch: unexpected,
      nativeCall: (async (_backend, method, path, input, requestKey, _deadline, recheck) => {
        if (method === 'GET' && path === '/tasks/' + taskId) return { status: 200, body: { taskId,
          projectId: target.projectId, storeId: target.backendStoreId, engineId: target.engineId, cwd: '/work',
          generation: 'original-generation', nativeSessionId: threadId, quiescent: !busy, capabilities: { followUp: true } } };
        if (method === 'GET' && path.includes('/interaction-requests/')) {
          return { status: receipt ? 200 : 404, body: receipt ?? null };
        }
        expect(method).toBe('POST');
        expect(path).toBe('/tasks/' + taskId + '/messages');
        expect(input).toMatchObject({ nativeSessionId: threadId, content: expect.stringContaining('再查一下构建') });
        recheck?.();
        sent++;
        receipt = { taskId, requestKey, operation: 'NATIVE_FOLLOW_UP', result: { executionState: 'SUCCEEDED' } };
        throw new Error('Native accepted the message but the response was lost');
      }) satisfies LocalTaskAccess['nativeCall'],
    };
    const auth = {
      authenticate: unexpected, authorizeLocal: unexpected, authorizeLaunch: unexpected, updateScopeResources: unexpected,
      authorizedScope: unexpected, appendLaunchedTask: unexpected, activeDevice: () => owner,
      authorizeLocalDevice: () => { if (!authorized) fail('DEVICE_SCOPE_DENIED', 403); return owner; },
    };
    const approvals = new GatewayApprovals(store, { activeDevices: () => [owner] });
    const schedules = new LocalSchedules(store, 'host', port, undefined, () => now, auth);
    const bots = new BotTasks(store, port, auth, approvals, { origin: '', node: '', script: '' }, schedules);
    const args = { action: 'create', requestKey: 'wake-up', instruction: '再查一下构建', timezone: 'UTC',
      schedule: { kind: 'once', at: new Date(now + 30_000).toISOString() } };
    const rpc = (args: object, thread = threadId) => bots.rpc(token, { operation: 'schedule', arguments: args, threadId: thread });
    await expect(rpc(args, 'another-thread')).rejects.toMatchObject({ code: 'WORKGROUP_SESSION_UNVERIFIED' });
    const rule = await rpc(args);
    expect(schedules.list(owner.id).items).toMatchObject([{ ruleId: rule.ruleId, delivery: 'session' }]);
    await schedules.tick();
    expect(sent).toBe(0);

    now += 30_000;
    authorized = false;
    await schedules.tick();
    expect(schedules.occurrences(String(rule.ruleId)).items).toEqual([]);
    authorized = true;
    await schedules.tick();
    expect(sent).toBe(0);
    busy = false;
    await schedules.tick();
    await schedules.tick();
    await schedules.tick();
    expect(sent).toBe(1);
    expect((await rpc(args)).nextFireAt).toBeNull();
    expect(schedules.occurrences(String(rule.ruleId)).items).toMatchObject([{ state: 'succeeded', taskId }]);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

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
  let reviewInput: Record<string, unknown> | undefined;
  const decisions: Record<string, unknown>[] = [];
  const tokens: string[] = [];
  const launched: unknown[] = [];
  const instructions: string[] = [];
  const children: Record<string, unknown>[] = [];
  const bytes = Buffer.from('<svg><!--' + 'x'.repeat(4000) + '--></svg>');
  const digest = createHash('sha256').update(bytes).digest('hex');
  let count = 0;
  let nextNativeId = 0;
  let unblockLaunch: (() => void) | undefined;
  let wrongDirectory = false;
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
      instructions.push(String(runner.instructions));
      count++;
      if (pauseLaunch) await pauseLaunch;
      const taskId = 'native-main-' + count;
      facts.set(taskId, { ...fact(backend, (wire as {engineId:string}).engineId, taskId, 'codex-thread-' + count), cwd: (wire as {cwd: string}).cwd });
      allowed.add(backend + ':' + taskId);
      tokens.push(String(runner.token));
      return { status: 200, body: { state: 'OBSERVED', taskId } };
    },
    recoverBotLaunch: async () => { throw new Error('Unexpected recovery'); },
    nativeCall: async (backend, method, path, input, requestKey, _deadline, recheck) => {
      recheck?.();
      if (path === '/task-preflights' && backend === 'pi-store') return { status: 200, body: {
        projectId:'workspace', engineId:'pi', workspaceRoot:'/work', isolatedPhoneWorkspace:true, optionsRevision:'v1', botExecutionModes:['open'] } };
      if (path === '/task-preflights') return { status: 200, body: { projectId: 'workspace', engineId: backend === 'codex-store' ? 'codex' : 'claude', botMcp:true, workspaceRoot: '/work', botWorkspaces: ['/work','/work/selected'], optionsRevision: 'v1' } };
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
        facts.set(taskId, { ...fact(backend, body.engineId!, taskId, sid), cwd: backend === 'pi-store' ? body.cwd + '/' + (wrongDirectory ? 'native-other' : taskId) : body.cwd, accessMode: body.accessMode });
        const receipt = { taskId, operation: 'LAUNCH', requestKey, result: { round: {
          nativeSessionId: sid, nativeTurnId: 'turn-new', executionState: 'SUCCEEDED', summary: '试玩完成',
        } } };
        launchWork.set(requestKey!, reviewInput?.generation === taskId ? { ...receipt, result: {} } : receipt);
        return { status: 200, body: receipt };
      }
      const parts = path.split('/');
      if (parts[1] === 'task-requests') return { status: 200, body: launchWork.get(parts[2]!)! };
      const taskId = parts[2]!;
      if (parts[3] === 'input-requests') {
        if (method === 'GET') return { status: 200, body: { items: reviewInput?.generation === taskId ? [reviewInput] : [] } };
        const body = input as Record<string, unknown>;
        if (!reviewInput || reviewInput.state !== 'PENDING') return { status: 409, body: { code: 'NATIVE_INPUT_EXPIRED' } };
        decisions.push(body);
        Object.assign(reviewInput, { state: 'RESPONDED', answer: body.response });
        return { status: 200, body: { state: 'ACKNOWLEDGED', inputRequestId: parts[4] } };
      }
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
  const bots = new BotTasks(store, port, auth, approvals, { origin: 'http://127.0.0.1:1', node: '/node', script: '/xagt-collab-mcp.mjs' });
  const identity = { name: 'GrokBot', avatar: 'planet' };
  const first = { ...launchScopes[0], model: 'test-model', effort: 'high', botProfile: identity, childAccessPolicy: 'perTask', requestKey: 'request-a', instruction: '做成小游戏', optionsRevision: 'v1',
    targets: [{ ...launchScopes[1], sessionId: 'claude-original' }] };
  const rpc = (operation: string, args: object, bot = 1, threadId = 'codex-thread-' + bot) =>
    bots.rpc(tokens[bot - 1], { operation, arguments: args, threadId });
  try {
    pauseLaunch = new Promise(resolve => { unblockLaunch = resolve; });
    // A phone with an enabled Agent and a launch scope cannot substitute
    // that switch for the Bot's separate message permission.
    const saved = owner.actions;
    try {
      vi.stubEnv('DEVICE_GATEWAY_WINDOWS_LINK', '1');
      owner.actions = ['OBSERVE', 'LAUNCH'];
      await expect(bots.create('phone', first)).rejects.toMatchObject({code: 'DEVICE_SCOPE_DENIED'});
      await expect(bots.create({deviceId: owner.id}, first)).rejects.toMatchObject({code: 'DEVICE_SCOPE_DENIED'});
    } finally {
      owner.actions = saved;
      vi.unstubAllEnvs();
    }
    const creating = bots.create('phone', first);
    const duplicate = await bots.create('phone', { ...first });
    expect(duplicate.state).toBe('CREATING');
    expect((await bots.list('phone')).items).toEqual([duplicate]);
    try {
      owner.actions = ['OBSERVE', 'LAUNCH'];
      expect(() => bots.rename('phone', duplicate.botId, { title: 'changed' })).toThrow();
      await expect(bots.setReviewer('phone', duplicate.botId, {owner: 'controller', expectedRevision: 0}))
        .rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
      expect((await bots.list('phone')).items).toEqual([duplicate]);
    } finally { owner.actions = saved; }
    unblockLaunch!();
    pauseLaunch = undefined;
    const a = await creating;
    const b = await bots.create({deviceId:owner.id}, { ...first, botProfile: undefined, reuseBotId: a.botId, category: 'research', requestKey: 'request-b', instruction: '另做一件事', childAccessPolicy: 'inherit' });
    expect(a.taskId).not.toBe(b.taskId);
    expect(await bots.create('phone', { ...first, engineId: first.engineId })).toEqual(a);
    expect(await bots.create({deviceId:owner.id}, first)).toEqual(a);
    expect(bots.ownerDirectory().items).toEqual(expect.arrayContaining([expect.objectContaining({botId:b.botId,deviceId:owner.id})]));
    expect(JSON.stringify(bots.ownerDirectory())).not.toContain(tokens[0]);
    await expect(bots.create({deviceId:owner.id}, {...first, projectId:'ungranted'})).rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
    await expect(bots.create({deviceId:'revoked'}, first)).rejects.toMatchObject({code:'DEVICE_SCOPE_DENIED'});
    expect(count).toBe(2);
    expect((await bots.list('phone')).items).toHaveLength(2);
    expect((await bots.list('other')).items).toEqual([]);
    owner.engineControlBlocks = [{engineId: 'claude', backendStoreIds: ['claude-store']}];
    try {
      const visible = await bots.references('phone', a.botId);
      expect(visible.items).toEqual([]);
      expect(visible.agents.some(item => item.engineId === 'claude')).toBe(false);
      expect((await rpc('sessions', {})).items).toEqual([]);
    } finally { owner.engineControlBlocks = []; }
    const controller = () => bots.sessionInfo('phone', 'codex-store', a.taskId!, facts.get(a.taskId!)!);
    expect(controller()).toEqual({ name: identity.name, title: a.title, role: 'controller',
      controllerEngine: 'codex', reviewOwner: 'phone', referenceCount: 1, delegationCount: 0,
      delegate: true, spawn: true, childAccessPolicy: 'perTask', askFullAccess: true });
    expect(bots.sessionInfo('other', 'codex-store', a.taskId!, facts.get(a.taskId!)!)).toBeUndefined();
    expect(bots.sessionInfo('phone', 'other-store', a.taskId!, facts.get(a.taskId!)!)).toBeUndefined();
    expect(bots.sessionInfo('phone', 'codex-store', a.taskId!, { ...facts.get(a.taskId!), projectId: 'other' })).toBeUndefined();
    expect(bots.sessionInfo('phone', 'codex-store', b.taskId!, facts.get(b.taskId!)!)).toMatchObject({
      name: identity.name, title: b.title, referenceCount: 1, delegationCount: 0,
    });
    await expect(rpc('sessions', {}, 1, 'codex-thread-2')).rejects.toMatchObject({ code: 'WORKGROUP_SESSION_UNVERIFIED' });
    await expect(bots.create('phone', { ...first, requestKey: 'request-c', targets: [{ ...launchScopes[1], sessionId: 'elsewhere' }] }))
      .rejects.toMatchObject({ code: 'BOT_TARGET_OUT_OF_SCOPE' });

    expect(a.profileId).toBe(a.botId);
    expect(b.profileId).toBe(a.profileId);
    expect(launched[0]).toMatchObject({model:'test-model', effort:'high'});
    expect(instructions[0]).toContain('xagt_bot_classify');
    expect(instructions[1]).not.toContain('xagt_bot_classify');
    expect((await bots.list('phone')).profiles).toEqual({ [a.botId]: identity });
    expect((await bots.list('other')).profiles).toEqual({});
    await expect(rpc('classify', { category: 'writing' }, 1, 'wrong-thread')).rejects.toMatchObject({ code: 'WORKGROUP_SESSION_UNVERIFIED' });
    await expect(rpc('classify', { category: 'unknown' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(await rpc('classify', { category: 'development' })).toEqual({ category: 'development' });
    expect(await rpc('classify', { category: 'other' })).toEqual({ category: 'development' });
    expect(() => bots.setCategory('other', a.botId, { category: 'operations' })).toThrow();
    bots.setCategory('phone', a.botId, { category: 'operations' });
    expect(await rpc('classify', { category: 'writing' })).toEqual({ category: 'operations' });
    expect(await rpc('classify', { category: 'writing' }, 2)).toEqual({ category: 'research' });
    const listed = await bots.list('phone');
    expect(listed.items.find(item => item.botId === a.botId)?.category).toBe('operations');
    expect(listed.items.find(item => item.botId === b.botId)?.category).toBe('research');
    await expect(bots.create('phone', { ...first, requestKey: 'bad-avatar', botProfile: { avatar: 'photo', photo: 'garbage' } }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(bots.create('phone', { ...first, requestKey: 'ambiguous-profile', reuseBotId: a.botId }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(count).toBe(2);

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
    expect(controller()).toMatchObject({ referenceCount: 2, delegationCount: 1 });
    const child = facts.get('native-execution-1')!;
    const childInfo = (source = bots) => source.sessionInfo('phone', 'claude-store', 'native-execution-1', child);
    expect(childInfo()).toMatchObject({ role: 'executor', name: identity.name, delegationCount: 1 });
    expect(bots.sessionInfo('phone', 'claude-store', 'native-execution-1', { ...child, nativeSessionId: 'different' })).toBeUndefined();
    const restored = new BotTasks(store, port, auth, approvals, { origin: '', node: '', script: '' });
    expect(childInfo(restored)).toEqual(childInfo());
    allowed.delete('codex-store:' + a.taskId);
    expect(childInfo()).toBeUndefined();
    allowed.add('codex-store:' + a.taskId);
    expect(messages.get(String(sent.delegationId))?.result).toMatchObject({ nativeSessionId: 'claude-original' });
    const status = await rpc('status', { delegationId: sent.delegationId });
    expect(status.result).toMatchObject({ files: [{ name: 'walk.svg', sha256: digest }], nativeTurnId: 'turn-walk' });
    await expect(rpc('read', { delegationId: sent.delegationId, fileId: 'file-walk', sha256: digest }))
      .resolves.toMatchObject({ text: bytes.toString() });
    await expect(rpc('status', { delegationId: sent.delegationId }, 2)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const spawn = await rpc('spawn', { ...launchScopes[1], instruction: '独立试玩', requestKey: 'tester', accessMode: 'open' });
    await bots.tick();
    expect(nextNativeId).toBe(1);
    expect(approvals.lookup(owner, String(spawn.approvalId))).toMatchObject({ botProfile: identity, toolName: 'create_session' });
    expect((await approvals.list(other)).items).toEqual([]);
    await expect(approvals.decide(other, String(spawn.approvalId), { decision: 'APPROVED' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(approvals.decide(owner, String(spawn.approvalId), { decision: 'APPROVED_SESSION' }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await approvals.decide(owner, String(spawn.approvalId), { decision: 'APPROVED' });
    await bots.tick();
    await bots.tick();
    expect(nextNativeId).toBe(2);
    expect((await rpc('status', { delegationId: spawn.delegationId })).result).toMatchObject({ summary: '试玩完成', nativeTurnId: 'turn-new' });
    expect([...messages.values()].at(-1)?.taskId).toBe(a.taskId);

    expect(launched[0]).toMatchObject({ cwd: '/work', accessMode: 'workspace' });
    const request = { requestKey: 'one-tool-use', tool: 'exec_command', question: '允许写入指定文件？',
      details: { command: 'touch ../approved.txt' } };
    expect(await rpc('workspace_approval', request)).toMatchObject({state: 'PENDING'});
    const adjustable = { ...first, childAccessPolicy: 'inherit', targets: [], requestKey: 'request-adjustable', cwd: '/work/selected', accessMode: 'phone' };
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
    expect(card).toMatchObject({ botProfile: identity, projectDir: '/work/selected', options: ['允许本次','拒绝'] });
    await expect(approvals.decide(other, String(card.approvalId), { decision: 'APPROVED' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(approvals.decide(owner, String(card.approvalId), { decision: 'APPROVED_SESSION' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await approvals.decide(owner, String(card.approvalId), { decision: 'APPROVED' });
    expect(await ask()).toEqual({ state: 'APPROVED' });
    expect(await rpc('workspace_approval', { ...request, requestKey: 'another-tool-use' }, 3)).toEqual({ state: 'PENDING' });
    await expect(rpc('workspace_approval', request, 3, 'codex-thread-1')).rejects.toMatchObject({ code: 'WORKGROUP_SESSION_UNVERIFIED' });

    expect(children.find(child => child.adoptSessionId)).not.toHaveProperty('accessMode');
    expect(children.find(child => child.botExecution)).toMatchObject({ accessMode: 'open' });
    await bots.create('phone', { ...adjustable, requestKey: 'open-main', accessMode: 'open' });
    expect(launched.at(-1)).toMatchObject({ accessMode: 'open' });
    for (const [bot, accessMode] of [[3,'phone'], [4,'open']] as const) {
      const spawned = await rpc('spawn', { ...launchScopes[1], instruction: 'child', requestKey: 'new-child' }, bot);
      if (accessMode === 'open') {
        expect(spawned.approvalId).toBeUndefined();
        await bots.tick();
        expect(children.at(-1)).toMatchObject({ accessMode, botExecution: true });
        facts.get('native-main-' + bot)!.accessMode = 'workspace';
        continue;
      }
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

    const inherited = { ...launchScopes[1], instruction: 'follow current setting', requestKey: 'updated-parent' };
    await expect(rpc('spawn', { ...inherited, accessMode: 'open' }, 4)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    const changed = await rpc('spawn', { ...inherited, accessMode: 'workspace' }, 4);
    expect(changed.approvalId).toBeUndefined();
    await bots.tick();
    expect(children.at(-1)).toMatchObject({ accessMode: 'workspace', botExecution: true });

    const openMain = (await bots.list('phone')).items.find(item => item?.taskId === 'native-main-4')!;
    const handoff = await rpc('spawn', { ...launchScopes[1], instruction: '核对草稿', requestKey: 'handoff' }, 4);
    const childTask = 'native-execution-' + (nextNativeId + 1);
    reviewInput = { generation: childTask, inputRequestId: 'original-card', state: 'PENDING',
      nativeSessionId: 'new-native-session', nativeTurnId: 'turn-child', targetCommandId: 'cmd-child',
      toolReview: { tool: 'Write', target: '/outside/sample.txt', withinWorkspace: false, complete: true, expiresAt: Date.now() + 60_000 } };
    await bots.tick();
    const listCard = async () => {
      const item = (await bots.list('phone')).items.find(item => item?.botId === openMain.botId)!;
      if (!('toolReviews' in item)) throw new Error('Expected an available Bot');
      return (item.toolReviews as Record<string, unknown>[])[0]!;
    };
    const original = await listCard();
    expect(original).toMatchObject({ reviewer: 'phone', delegationId: handoff.delegationId, requestId: 'original-card' });
    await bots.setReviewer('phone', openMain.botId, { owner: 'controller', expectedRevision: 0 });
    // Workspace coordinators cannot decide about an outside write.
    expect((await listCard()).reviewer).toBe('phone');
    facts.get('native-main-4')!.accessMode = 'open';
    expect(await listCard()).toMatchObject({ ref: original.ref, reviewer: 'controller', revision: 1 });
    const verdict = { ref: original.ref, revision: 1, decision: 'allow', reason: '指定的文件' };
    await expect(bots.phoneReview('phone', openMain.botId, verdict)).rejects.toMatchObject({ code: 'REVIEW_OWNER_CHANGED' });
    await expect(rpc('answer_approval', verdict, 1)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(bots.setReviewer('other', openMain.botId, { owner: 'phone', expectedRevision: 1 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await bots.setReviewer('phone', openMain.botId, { owner: 'phone', expectedRevision: 1 });
    await expect(rpc('answer_approval', verdict, 4)).rejects.toMatchObject({ code: 'REVIEW_OWNER_CHANGED' });
    expect(decisions).toHaveLength(0);
    expect(await listCard()).toMatchObject({ ref: original.ref, reviewer: 'phone', revision: 2 });
    await bots.phoneReview('phone', openMain.botId, { ...verdict, revision: 2, decision: 'deny' });
    await bots.phoneReview('phone', openMain.botId, { ...verdict, revision: 2, decision: 'deny', reason: 'retry' });
    await expect(bots.phoneReview('phone', openMain.botId, { ...verdict, revision: 2 })).rejects.toMatchObject({ code: 'NATIVE_INPUT_EXPIRED' });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ nativeTurnId: 'turn-child', response: { decision: '拒绝' }, botReview: { actor: 'phone' } });
    expect(await listCard()).toMatchObject({ ref: original.ref, state: 'RESPONDED', reviewedBy: 'phone' });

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
    const pi = {backendStoreId:'pi-store', projectId:'workspace', engineId:'pi'};
    // Place a valid executor after the old first-20 cutoff.
    for (let index = 0; index < 20; index++) {
      launchScopes.push({backendStoreId:'other-' + index, projectId:'other', engineId:'unavailable'});
    }
    launchScopes.push(pi);
    const claude = await bots.create('phone', {...first, ...launchScopes[1], requestKey:'claude-main', targets:[]});
    expect(claude.engineId).toBe('claude');
    expect((await rpc('sessions', {}, count)).spawnTargets).toContainEqual({...pi, supported:['open'], accessModes:['open']});
    await expect(rpc('spawn', {...pi, requestKey:'restricted-pi', instruction:'work'}, count))
      .rejects.toMatchObject({code:'NATIVE_ACTION_UNSUPPORTED'});
    const openPi = await rpc('spawn', {...pi, requestKey:'approved-pi', instruction:'work', accessMode:'open'}, count);
    expect(approvals.lookup(owner, String(openPi.approvalId))).toMatchObject({agent:'claude', toolName:'create_session'});
    await approvals.decide(owner, String(openPi.approvalId), {decision:'APPROVED'});
    await bots.tick();
    await bots.tick();
    expect(children.at(-1)).toMatchObject({engineId:'pi', accessMode:'open', botExecution:true});
    expect((await rpc('status', {delegationId:openPi.delegationId}, count)).result).toMatchObject({summary:'试玩完成'});
    expect([...messages.values()].at(-1)?.taskId).toBe(claude.taskId);
    wrongDirectory = true;
    const swapped = await rpc('spawn', {...pi, requestKey:'other-folder', instruction:'work', accessMode:'open'}, count);
    await approvals.decide(owner, String(swapped.approvalId), {decision:'APPROVED'});
    await bots.tick();
    expect((await rpc('status', {delegationId:swapped.delegationId}, count)).result)
      .toMatchObject({reasonCode:'NATIVE_TARGET_CHANGED'});
    wrongDirectory = false;
    await expect(bots.create('phone', {...first, ...pi, requestKey:'unsupported-main'}))
      .rejects.toMatchObject({code:'BOT_COORDINATOR_UNSUPPORTED'});
    const restricted = await bots.create('phone', {...first, requestKey:'workspace-only', childAccessPolicy:'inherit', targets:[]});
    expect((await rpc('sessions', {}, count)).restrictedTargets).toContain('pi');
    expect((await bots.references('phone', restricted.botId)).agents).toContainEqual({...pi, supported:['open'], accessModes:[]});

  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
