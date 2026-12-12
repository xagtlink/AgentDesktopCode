import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { GatewayApprovals } from '../src/approvals.js';
import { CommercialAccess, requiresCommercialAccess } from '../src/commercial.js';
import type { GatewayConfig, GatewayContext } from '../src/context.js';
import { handlePhoneRoute } from '../src/phone-api.js';
import { fail, type Device } from '../src/protocol.js';
import { GatewayStore } from '../src/store.js';
import { BotTasks } from '../src/xagt/bot-tasks.js';

const root = '/personal/v1/bot-tasks';
const bot = root + '/' + 'a'.repeat(64);

it('only treats the supported local Bot writes as device actions', () => {
  for (const [method, path] of [
    ['POST', '/personal/v1/bot-workspace-request'], ['POST', root], ['PUT', bot],
    ['PUT', bot + '/category'], ['POST', bot + '/references'],
    ['PUT', bot + '/review-owner'], ['POST', bot + '/review-answer'],
  ]) {
    expect(requiresCommercialAccess({ method, path }, true), path).toBe(false);
    expect(requiresCommercialAccess({ method, path }, false), path).toBe(true);
  }
  for (const [method, path] of [
    ['POST', '/personal/v1/transcriptions'], ['POST', root + '/unknown'], ['DELETE', bot],
    ['POST', bot + '/category'], ['PUT', bot + '/review-answer'], ['PUT', root + '/invalid'],
    ['POST', bot + '/references/extra'], ['POST', '/personal/v1/bot-workspace-request/decision'],
  ]) expect(requiresCommercialAccess({ method, path }, true), path).toBe(true);
});

it('accepts a local Bot over relay without a second subscription and rechecks scope on retries', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'xagt-bot-relay-'));
  const store = new GatewayStore(directory);
  try {
    const scope = { backendStoreId: 'backend', projectId: 'project', engineId: 'codex' };
    const device = { id: 'phone', revision: 1, actions: ['OBSERVE', 'INTERACT', 'LAUNCH'], launchScopes: [scope] } as Device;
    const unexpected = () => { throw new Error('Unexpected operation'); };
    const auth = {
      authenticate: (token: string) => token === 'phone' ? device : fail('UNAUTHORIZED', 401),
      authorizeLaunch: (_token: string, backend: string, project: string, engine: string) => {
        if (!device.actions?.includes('LAUNCH') || backend !== scope.backendStoreId ||
            project !== scope.projectId || engine !== scope.engineId) fail('DEVICE_SCOPE_DENIED', 403);
        return device;
      },
      authorizeLocal: () => device, activeDevice: () => device, authorizeLocalDevice: unexpected,
      appendLaunchedTask: unexpected, updateScopeResources: unexpected, authorizedScope: unexpected,
    };
    let launches = 0;
    const tasks = new BotTasks(store, {
      ownerCatalog: unexpected, recoverBotLaunch: unexpected,
      nativeCall: async () => ({ status: 200, body: { ...scope, workspaceRoot: '/work', optionsRevision: 'v1' } }),
      launchBot: async () => ({ status: 200, body: { state: 'OBSERVED', taskId: 'task-' + (++launches) } }),
    }, auth, new GatewayApprovals(store, { activeDevices: () => [device] }), { origin: '', node: '', script: '' });
    const config = { localCliOnly: true, storeId: 'local' } as GatewayConfig;
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const commercial = new CommercialAccess(config, Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })));
    const ctx = { config, commercial, auth, botTasks: tasks } as unknown as GatewayContext;
    const payload = { ...scope, cwd: '/work', optionsRevision: 'v1', requestKey: 'original',
      instruction: 'test', accessMode: 'open', spawn: true, childAccessPolicy: 'inherit' };
    const post = (body = payload, relayIngress = true, token = 'phone', path = root) => handlePhoneRoute(ctx, {
      method: 'POST', path, relayIngress, accessToken: token, authorizationCount: 1, authorization: 'Bearer ' + token,
      clientIp: '127.0.0.1', query: new URLSearchParams(), rawQuery: null, body, rawBody: Buffer.from(JSON.stringify(body)),
    });
    await expect(post(payload, true, 'invalid')).resolves.toMatchObject({ status: 401 });
    await expect(post({ ...payload, projectId: 'outside' })).resolves.toMatchObject({ status: 403, body: { code: 'DEVICE_SCOPE_DENIED' } });
    await expect(post({ ...payload, cwd: '/other' })).resolves.toMatchObject({ status: 403, body: { code: 'BOT_TARGET_OUT_OF_SCOPE' } });
    expect(launches).toBe(0);
    const created = await post();
    expect(created).toMatchObject({ status: 202, body: { state: 'READY', taskId: 'task-1' } });
    expect(tasks.sessionInfo('phone', 'backend', 'task-1', scope)).toMatchObject({
      role: 'controller', name: 'Bot', referenceCount: 0, delegationCount: 0,
    });
    expect(await post()).toEqual(created);
    expect(await post(payload, false)).toEqual(created);
    await expect(post({ ...payload, instruction: 'changed' })).resolves.toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' } });
    await expect(post(payload, true, 'phone', bot + '/review-answer')).resolves.toMatchObject({ status: 403, body: { code: 'DEVICE_SCOPE_DENIED' } });
    device.actions = ['OBSERVE', 'INTERACT'];
    await expect(post()).resolves.toMatchObject({ status: 403, body: { code: 'DEVICE_SCOPE_DENIED' } });
    expect(launches).toBe(1);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
