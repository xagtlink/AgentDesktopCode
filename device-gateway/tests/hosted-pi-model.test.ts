import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { hostedPiModel, localPiModel } from '../src/hosted-pi-model';
import type { MemberEnrollment } from '../src/member-enrollment';

it('pins local model spending to the approved member and device', async () => {
  const first = {origin:'https://member.test', memberId:'alice', workspaceId:'w', instanceId:'pc', bearer:'member-session'};
  let identity = first;
  const member = {refresh:async()=>{},current:()=>identity} as unknown as MemberEnrollment;
  const broker = localPiModel(member, 'owner-only-seed');
  const http = fetch;
  const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({memberId:'alice',models:['approved-model']}));
  vi.stubGlobal('fetch',upstream);
  const server = createServer(broker.handle);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const grant = await broker.catalog();
    expect(grant.models).toEqual(['approved-model']);
    expect(grant.key).not.toBe(first.bearer);
    identity = {...first,memberId:'bob',bearer:'other-session'};
    const response = await http('http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1/chat/completions',
      {method:'POST',headers:{authorization:'Bearer '+grant.key},body:'{}'});
    expect(response.status).toBe(401);
    await response.text();
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally { server.closeAllConnections();server.close();vi.unstubAllGlobals(); }
});

it('bridges a Pi completion with tools, usage and a known quota rejection', async () => {
  const identity = { origin: 'https://member.test', instanceId: 'pi-instance', bearer: 'member-token' };
  const member = { refresh: async () => {}, current: () => identity } as unknown as MemberEnrollment;
  const http = fetch;
  const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
    id: 'model-reply', created: 1, model: 'model',
    choices: [{ index: 0, finish_reason: 'tool_calls', message: {
      role: 'assistant',
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read', arguments: '{}' } }],
    } }],
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
  })).mockResolvedValueOnce(Response.json({ code: 'MODEL_POOL_EXHAUSTED' }, { status: 429 }));
  vi.stubGlobal('fetch', upstream);
  const server = hostedPiModel(member, 'private-model-key');
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
  const payload = { stream: true, model: 'model', messages: [{ role: 'user', content: 'test' }] };
  const send = (key: string) => http(url, {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(payload),
  });
  try {
    const denied = await send('wrong-key');
    expect(denied.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
    await denied.text();

    const reply = await send('private-model-key');
    expect(reply.status).toBe(200);
    expect(reply.headers.get('content-type')).toBe('text/event-stream');
    const stream = await reply.text();
    expect(stream).toContain('"tool_calls":[{"id":"call-1","type":"function","function":{"name":"read","arguments":"{}"},"index":0}]');
    expect(stream).toContain('"total_tokens":13');
    expect(stream).toContain('data: [DONE]');
    const [target, request] = upstream.mock.calls[0]!;
    expect(target).toBe(identity.origin + '/api/daily/v1/member/link/v2/cloud-model/completions');
    expect(new Headers(request?.headers).get('authorization')).toBe('Bearer member-token');
    expect(JSON.parse(String(request?.body))).toMatchObject({ requestId: expect.any(String), payload });

    const exhausted = await send('private-model-key');
    expect(exhausted.status).toBe(422);
    expect(await exhausted.json()).toMatchObject({ error: { code: 'MODEL_POOL_EXHAUSTED' } });
  } finally {
    vi.unstubAllGlobals();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
