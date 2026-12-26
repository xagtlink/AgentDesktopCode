import { expect, it } from 'vitest';
import { requiresCommercialAccess } from '../src/commercial.js';
import { handlePhoneRoute } from '../src/phone-api.js';
import { fail } from '../src/protocol.js';
import type { GatewayContext } from '../src/context.js';

const path = '/personal/v1/local-tasks/backend-1/history/sessions/session_2/commands';
const body = {intent:'COMPACT', engine:'codex-desktop', projectId:'project', requestKey:'compact-1'};
const request = {method:'POST', path, body};

it('classifies local Codex compaction for parsed and raw relay requests', () => {
  for (const engine of ['codex', 'codex-desktop']) {
    const command = {...body, engine};
    expect(requiresCommercialAccess({...request, body:command}, true)).toBe(false);
    expect(requiresCommercialAccess({method:'POST', path, rawBody:Buffer.from(JSON.stringify(command))}, true)).toBe(false);
    expect(requiresCommercialAccess({...request, body:command}, false)).toBe(true);
  }
});

it('keeps other commands, engines and malformed session paths protected', () => {
  for (const bad of [path+'/', path+'/other', path.replace('session_2','..'), path.replace('backend-1','x'.repeat(129))]) {
    expect(requiresCommercialAccess({...request, path:bad}, true)).toBe(true);
  }
  expect(requiresCommercialAccess({...request, method:'PUT'}, true)).toBe(true);
  expect(requiresCommercialAccess({...request, body:{...body, intent:'OTHER'}}, true)).toBe(true);
  expect(requiresCommercialAccess({...request, body:{...body, engine:'other'}}, true)).toBe(true);
  expect(requiresCommercialAccess({method:'POST', path, rawBody:Buffer.from('{')}, true)).toBe(true);
});

it('preserves the local device scope rejection on relay ingress', async () => {
  let calls = 0;
  const ctx = {
    config:{localCliOnly:true},
    auth:{ authenticate: async () => ({id:'phone', actions:['OBSERVE']}) },
    commercial:{authorize: async () => fail('CONTROL_AUTHORIZATION_REQUIRED',403)},
    localTasks:{remote: async (...args:unknown[]) => {
      calls++;
      expect(args).toEqual(['phone','POST',path,body,body.requestKey,null,undefined]);
      fail('DEVICE_SCOPE_DENIED',403);
    }},
  } as unknown as GatewayContext;
  const result = await handlePhoneRoute(ctx, {
    ...request, relayIngress:true, accessToken:'phone', authorizationCount:1,
    authorization:'Bearer phone', idempotencyKeyCount:1, idempotencyKey:body.requestKey,
    clientIp:'127.0.0.1', query:new URLSearchParams(), rawQuery:null, rawBody:Buffer.from(JSON.stringify(body)),
  });
  expect(result).toMatchObject({status:403, body:{code:'DEVICE_SCOPE_DENIED'}});
  expect(calls).toBe(1);
});
