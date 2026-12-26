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
      expect(args).toEqual(['phone','POST',path,body,'reply-1',null,undefined]);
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

it('only scoped local PTY writes use device grants instead of desktop billing', () => {
  const root = '/personal/v1/local-tasks/worker-1/terminals';
  const rawQuery = 'engineId=codex-desktop&projectId=project-1';
  for (const suffix of ['', '/t1/input', '/t1/resize', '/t1/close']) {
    const req = {method:'POST', path:root + suffix, rawQuery};
    expect(requiresCommercialAccess(req, true)).toBe(false);
    expect(requiresCommercialAccess(req, false)).toBe(true);
    for (const q of [null, '', 'projectId=a', 'engineId=a', rawQuery+'&engineId=b', 'projectId=&engineId=b']) {
      expect(requiresCommercialAccess({...req, rawQuery:q}, true)).toBe(true);
    }
    expect(requiresCommercialAccess({...req, method:'PUT'}, true)).toBe(true);
  }
  expect(requiresCommercialAccess({method:'POST', path:root+'/t1/exec', rawQuery}, true)).toBe(true);
});

it('forwards the original PTY scope over relay and respects the local authorization decision', async () => {
  const path = '/personal/v1/local-tasks/worker-1/terminals';
  const rawQuery = 'projectId=workspace&engineId=codex-desktop';
  const body = {requestKey:'terminal-1', mode:'pty', cols:80, rows:24};
  let calls = 0;
  const ctx = {
    config:{localCliOnly:true},
    auth:{authenticate:async () => ({id:'phone', actions:['LAUNCH']})},
    commercial:{authorize:async () => fail('CONTROL_AUTHORIZATION_REQUIRED',403)},
    localTasks:{remote:async (...args:unknown[]) => {
      expect(args).toEqual(['phone','POST',path,body,body.requestKey,rawQuery,undefined]);
      if (++calls === 1) fail('DEVICE_SCOPE_DENIED',403);
      return {status:200, body:{terminalId:'pty-1'}};
    }},
  } as unknown as GatewayContext;
  const req = {
    method:'POST', path, relayIngress:true, accessToken:'phone', authorizationCount:1,
    authorization:'Bearer phone', idempotencyKeyCount:1, idempotencyKey:body.requestKey,
    clientIp:'127.0.0.1', query:new URLSearchParams(rawQuery), rawQuery, body,
    rawBody:Buffer.from(JSON.stringify(body)),
  };
  expect(await handlePhoneRoute(ctx, req)).toMatchObject({status:403, body:{code:'DEVICE_SCOPE_DENIED'}});
  expect(await handlePhoneRoute(ctx, req)).toMatchObject({status:200, body:{terminalId:'pty-1'}});
  expect(calls).toBe(2);
});

it('keeps relay schedule writes scoped to local mode and the paired scheduler', async () => {
  const root = '/personal/v1/local-schedules';
  const rule = root + '/local-sched-' + 'a'.repeat(64);
  for (const [method, path] of [['POST',root], ['PUT',rule], ['POST',rule+'/remove']] as const) {
    expect(requiresCommercialAccess({method,path},true)).toBe(false);
    expect(requiresCommercialAccess({method,path},false)).toBe(true);
  }
  for (const path of [root+'/', rule, rule+'/other', rule+'/remove/extra', root+'/invalid/remove']) {
    expect(requiresCommercialAccess({method:'POST',path},true)).toBe(true);
  }
  let checked = false;
  const ctx = {
    config:{localCliOnly:true},
    auth:{authenticate:async()=>({id:'phone',actions:['OBSERVE']})},
    commercial:{authorize:async()=>fail('CONTROL_AUTHORIZATION_REQUIRED',403)},
    localSchedules:{create:async (_body:unknown,device:string)=>{
      checked = device === 'phone';
      fail('SCHEDULE_GRANT_REQUIRED',403);
    }},
  } as unknown as GatewayContext;
  const result = await handlePhoneRoute(ctx, {
    method:'POST', path:root, relayIngress:true, accessToken:'phone', authorizationCount:1,
    authorization:'Bearer phone', idempotencyKeyCount:1, idempotencyKey:'request-1',
    clientIp:'127.0.0.1', query:new URLSearchParams(), rawQuery:null, body:{}, rawBody:Buffer.from('{}'),
  });
  expect(result).toMatchObject({status:403, body:{code:'SCHEDULE_GRANT_REQUIRED'}});
  expect(checked).toBe(true);
});
