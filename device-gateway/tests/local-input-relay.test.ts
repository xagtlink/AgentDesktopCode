import { expect, it } from 'vitest';
import { requiresCommercialAccess } from '../src/commercial.js';
import { handlePhoneRoute } from '../src/phone-api.js';
import { fail } from '../src/protocol.js';
import type { GatewayContext } from '../src/context.js';

const path = '/personal/v1/local-tasks/backend-1/tasks/task_2/input-requests/ir.3/responses';

it('classifies only exact local CLI input responses alongside local approvals', () => {
  expect(requiresCommercialAccess({method:'POST', path}, true)).toBe(false);
  expect(requiresCommercialAccess({method:'POST', path}, false)).toBe(true);
  for (const method of ['PUT','DELETE','PATCH']) {
    expect(requiresCommercialAccess({method, path}, true)).toBe(true);
  }
  for (const bad of [path + '/extra', path + '/', path.replace('ir.3',''), path.replace('ir.3','..'),
    path.replace('backend-1','x'.repeat(129)), path.replace('task_2','x/y'), path.replace('responses','other')]) {
    expect(requiresCommercialAccess({method:'POST', path:bad}, true)).toBe(true);
  }
});

it('routes a relayed answer through task authorization and preserves scope rejection', async () => {
  const body = {requestKey:'reply-1', response:{confirmed:true}};
  let calls = 0;
  const ctx = {
    config:{localCliOnly:true},
    auth:{ authenticate: async () => ({id:'phone', actions:['OBSERVE']}) },
    commercial:{authorize: async () => fail('CONTROL_AUTHORIZATION_REQUIRED',403)},
    localTasks:{remote: async (...args:unknown[]) => {
      calls++;
      expect(args).toEqual(['phone','POST',path,body,'reply-1',null]);
      fail('DEVICE_SCOPE_DENIED',403);
    }},
  } as unknown as GatewayContext;
  const result = await handlePhoneRoute(ctx, {
    method:'POST', path, relayIngress:true, accessToken:'phone', authorizationCount:1,
    authorization:'Bearer phone', idempotencyKeyCount:1, idempotencyKey:'reply-1', clientIp:'127.0.0.1', query:new URLSearchParams(),
    rawQuery:null, body, rawBody:Buffer.from(JSON.stringify(body)),
  });
  expect(result).toMatchObject({status:403, body:{code:'DEVICE_SCOPE_DENIED'}});
  expect(calls).toBe(1);
});
