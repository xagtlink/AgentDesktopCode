import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LocalSchedules } from '../src/local-schedules.js';
import { GatewayStore } from '../src/store.js';
import { Workgroups } from '../src/xagt/workgroup.js';
import type { GatewayContext, HttpRequest } from '../src/context.js';
import type { Device } from '../src/protocol.js';
import { fail } from '../src/protocol.js';
import type { LocalTaskAccess } from '../src/local-tasks.js';
import { handleOwnerRoute } from '../src/owner-api.js';
import { handlePhoneRoute } from '../src/phone-api.js';

it('runs a phone workgroup, returns the delegated turn, and fires a daily rule in the original session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xagt-workgroup-'));
  const store = new GatewayStore(root);
  const client = { id: 'phone', revision: 1 } as unknown as Device;
  const backend = 'worker';
  const records = new Map<string, Record<string, unknown>>();
  const submitted: { task: string; body: Record<string, unknown> }[] = [];
  const tasks = ['native-a', 'native-b', 'native-c'].map((taskId, i) => ({
    taskId, storeId: backend, projectId: 'project', engineId: 'codex',
    nativeSessionId: ['thread-a', 'thread-b', 'thread-c'][i], generation: taskId,
    currentCommandId: null, cwd: '/work/project', capabilities: { followUp: true }, quiescent: true,
  }));
  let now = Date.parse('2026-11-28T00:00:00Z');
  const port: Pick<LocalTaskAccess, 'nativeCall' | 'linkTargets' | 'ownerCatalog'> = {
    linkTargets: () => ({ targets: [] }), ownerCatalog: async () => ({}),
    nativeCall: async (_backend, method, path, input, key, _deadline, recheck) => {
      const [_, resource, task, verb, receiptKey] = path.split('/');
      if (path.startsWith('/history?')) return { status: 200, body: { items: tasks.map(row => ({
        id: row.nativeSessionId, title: row.taskId, engine: row.engineId, cwd: row.cwd,
      })) } };
      if (path === '/tasks' && method === 'GET') return { status: 200, body: { items: tasks } };
      if (resource !== 'tasks') throw Error(path);
      if (method === 'GET' && !verb) return { status: 200, body: tasks.find(item => item.taskId === task) };
      if (method === 'GET' && verb === 'interaction-requests') {
        const row = records.get(receiptKey!);
        return row ? { status: 200, body: row } : { status: 404, body: { code: 'REQUEST_NOT_FOUND' } };
      }
      if (method !== 'POST' || verb !== 'messages') throw Error(path);
      recheck?.();
      const body = input as Record<string, unknown>;
      submitted.push({ task: task!, body });
      const receipt = { requestKey: key, taskId: task, operation: 'NATIVE_FOLLOW_UP', state: 'ACCEPTED',
        result: { nativeTurnId: 'turn-' + submitted.length, nativeSessionId: body.nativeSessionId,
          executionState: 'SUCCEEDED', summary: task === 'native-b' ? 'B: test passed' : 'A: acknowledged' } };
      records.set(key!, receipt);
      return { status: 200, body: receipt };
    },
  };
  const auth = {
    authenticate: () => client,
    authorizeLocal: (token: string) => {
      if (token !== 'phone-token') fail('DEVICE_SCOPE_DENIED', 403);
      return client;
    },
    activeDevice: () => client, updateScopeResources: () => ({}),
  };
  const scheduler = new LocalSchedules(store, 'host', port, undefined, () => now);
  const groups = new Workgroups(store, port, auth, scheduler);
  const ctx = { workgroups: groups, auth, config: { localCliOnly: true } } as unknown as GatewayContext;
  const ownerToken = { ownerToken: 'owner-token', ownerClientToken: 'owner-client' };
  const request = (method: string, path: string, body?: unknown, accessToken = 'owner-token') =>
    ({ method, path, body, accessToken, clientIp: '127.0.0.1', authorization: 'Bearer ' + accessToken,
      clientSessionHeader: 'owner-client', rawQuery: null } as HttpRequest);
  const owner = (method: string, path: string, body?: unknown) => handleOwnerRoute(ctx, request(method, path, body), ownerToken);
  const phone = (method: string, path: string, body?: unknown, token = 'phone-token') =>
    handlePhoneRoute(ctx, request(method, path, body, token));

  try {
    const issue = await owner('POST', '/api/v2/personal-access/workgroup-installation', {});
    expect(issue.status).toBe(201);
    const bind = await owner('POST', '/api/v2/personal-access/workgroups', {
      backendStoreId: backend, title: 'Project', taskId: 'native-a',
    });
    expect(bind.status).toBe(201);
    const { workspaceId, bindingId } = bind.body as { workspaceId: string; bindingId: string };
    const phonePath = `/personal/v1/workgroups/${workspaceId}/messages`;
    const toolToken = (issue.body as { token: string }).token;
    const tool = (threadId: string, operation: string, args: Record<string, unknown>) =>
      handleOwnerRoute(ctx, request('POST', '/api/xagt/v1/workgroup', { threadId, operation, arguments: args }, toolToken), ownerToken);

    expect((await phone('GET', '/personal/v1/workgroups')).body).toMatchObject({ items: [{ bindingId }] });
    const first = { bindingId, requestKey: 'phone-1', content: 'Ask B to test this' };
    expect((await phone('POST', phonePath, first)).status).toBe(202);
    expect((await phone('POST', phonePath, first)).status).toBe(202);
    expect((await phone('POST', phonePath, { ...first, content: 'different' })).status).toBe(409);
    expect((await tool('thread-c', 'delegate', {})).status).toBe(403);
    expect((await tool('thread-a', 'sessions', {})).body).toMatchObject({ result: { items: [{ sessionId: 'thread-b' }, { sessionId: 'thread-c' }] } });
    expect((await tool('thread-a', 'delegate', { sessionId: 'thread-b', instruction: 'Run the check', requestKey: 'check-1' })).status).toBe(200);

    // A cannot accept the return while its original phone turn is running.
    tasks[0]!.quiescent = false;
    await groups.tick();
    expect(submitted.map(row => row.task)).toEqual(['native-a', 'native-b']);
    tasks[0]!.quiescent = true;
    await groups.tick();
    const restarted = new Workgroups(store, port, auth, scheduler);
    await restarted.tick();
    expect(submitted.map(row => row.task)).toEqual(['native-a', 'native-b', 'native-a']);
    expect(submitted[2]?.body.content).toContain('B: test passed');
    const tree = await owner('GET', '/api/v2/personal-access/workgroup-tree');
    expect(tree.body).toMatchObject({ items: [{ bindingId, lead: { nativeSessionId: 'thread-a' },
      children: [{ nativeSessionId: 'thread-b', state: 'RETURN_ACCEPTED' }] }] });
    expect(JSON.stringify(tree.body)).not.toContain('B: test passed');

    expect((await phone('POST', phonePath, { bindingId, requestKey: 'phone-2', content: '以后每天九点也这么查' })).status).toBe(202);
    const created = await tool('thread-a', 'schedule', { action: 'create', timeOfDay: '09:00',
      instruction: 'Ask B to run the same check and report', requestKey: 'daily-1' });
    expect(created.status).toBe(200);
    const next = Date.parse((created.body as { result: { nextFireAt: string } }).result.nextFireAt);
    now = next - 1;
    await scheduler.tick();
    expect(submitted).toHaveLength(4);
    now = next;
    await scheduler.tick();
    await scheduler.tick();
    expect(submitted).toHaveLength(5);
    expect(submitted.at(-1)?.body).toMatchObject({ nativeSessionId: 'thread-a',
      content: expect.stringContaining('Ask B to run the same check') });

    expect((await owner('POST', '/api/v2/personal-access/workgroups', {
      backendStoreId: backend, title: 'Project', taskId: 'native-c',
    })).status).toBe(201);
    now += 86_400_000;
    await scheduler.tick();
    expect(submitted).toHaveLength(5);
    expect((await phone('POST', phonePath, first)).status).toBe(409);
    expect((await owner('GET', '/api/v2/personal-access/workgroup-tree')).body)
      .toMatchObject({ items: [{ lead: { nativeSessionId: 'thread-c' }, children: [] }] });
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
