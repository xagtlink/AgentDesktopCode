import { createHash, createPublicKey, verify } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DeviceKeys, FileDeviceKeyStore } from '../src/device-keys';
import { MemberEnrollment } from '../src/member-enrollment';
import { connectFailure, MemberRelay } from '../src/member-relay';
import type { RelaySocket } from '../src/relay-connector';

const origin = 'https://member.test';
const der = Buffer.from('fixture-der-body');
const pem = '-----BEGIN CERTIFICATE-----\n' + der.toString('base64') + '\n-----END CERTIFICATE-----\n';
const pin = createHash('sha256').update(der).digest('hex');
const pacRelay = { personalHostId: 'host-1', storeId: 'store-1', certificateSha256: pin };

class FakeSocket implements RelaySocket {
  readonly sent: string[] = [];
  private inbox: (string | undefined)[] = [];
  private waiters: ((value: string | undefined) => void)[] = [];
  closed = false;
  send(text: string) { this.sent.push(text); }
  feed(frame: unknown) { this.push(JSON.stringify(frame)); }
  close() { if (!this.closed) { this.closed = true; this.push(undefined); } }
  private push(value: string | undefined) {
    const waiter = this.waiters.shift();
    if (waiter) waiter(value); else this.inbox.push(value);
  }
  next(): Promise<string | undefined> {
    const value = this.inbox.shift();
    if (value !== undefined || this.closed) return Promise.resolve(value);
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  frames() { return this.sent.map(s => JSON.parse(s) as Record<string, unknown>); }
}

const until = async (fn: () => boolean, what: string) => {
  for (let i = 0; i < 2000; i++) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 1));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const sessionFile = (dir: string) => {
  const file = join(dir, 'member-session.json');
  writeFileSync(file, JSON.stringify({
    origin, installationId: 'install-1', sessionId: 'sess-1',
    memberId: 'member-1', workspaceId: 'ws-1', instanceId: 'inst-1',
    bearer: 'bearer-fixture-1234567890', refresh: 'refresh-fixture-1234567890',
    expiresAt: Date.now() + 3_600_000, refreshAt: Date.now() + 3_000_000,
  }));
  chmodSync(file, 0o600);
  return file;
};

it('enrolls, proves, registers and holds the relay lane; logout tears it down', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'member-relay-'));
  try {
    const deviceKeys = new DeviceKeys(new FileDeviceKeyStore(join(dir, 'pac-device-key.json')));
    const sockets: FakeSocket[] = [];
    const memberCalls: { path: string; body: Record<string, unknown> }[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      memberCalls.push({ path: url.pathname, body });
      if (url.pathname === '/api/daily/v1/member/relay/devices/challenges') {
        expect(body.instanceId).toBe('inst-1');
        expect(Buffer.from(String(body.publicKey), 'base64')).toHaveLength(32);
        return Response.json({ challengeId: 'ch-1', nonce: 'nonce-1', expiresAt: 1735689600 });
      }
      if (url.pathname === '/api/daily/v1/member/relay/devices/proofs') {
        // Verify the exact canonical bytes Center verifies.
        const device = deviceKeys.identity();
        const payload = Buffer.from(JSON.stringify({
          audience: 'relay-device-proof', expiresAt: 1735689600,
          instanceId: 'inst-1', memberId: 'member-1', nonce: 'nonce-1',
          publicKey: device.publicKey, workspaceId: 'ws-1',
        }));
        const pub = createPublicKey({ key: Buffer.concat([
          Buffer.from('302a300506032b6570032100', 'hex'),
          Buffer.from(device.publicKey, 'base64')]), format: 'der', type: 'spki' });
        expect(verify(null, payload, pub,
          Buffer.from(String(body.signature), 'base64'))).toBe(true);
        return Response.json({ relayServiceId: 'svc-1', relayTarget: { ...pacRelay } });
      }
      if (url.pathname === '/api/daily/v1/member/relay/assignments') {
        expect(body).toEqual({ connectorInstanceId: 'inst-1' });
        return Response.json({ assignmentId: 'asg-1' });
      }
      if (url.pathname === '/api/daily/v1/member/relay/tickets') {
        expect(body).toMatchObject({ assignmentId: 'asg-1', role: 'connector',
          operations: ['pac.read', 'pac.write'] });
        return Response.json({ ticket: 'ticket-1', endpoint: 'https://node.test', nodeId: 'node-1' });
      }
      if (url.pathname === '/api/daily/v1/member/relay/nodes') {
        expect(url.searchParams.get('assignmentId')).toBe('asg-1');
        return Response.json({ nodes: [{ nodeId: 'node-1', code: 't-hk-01' }] });
      }
      if (url.pathname === '/api/daily/v1/member/agent/self') {
        return Response.json({ agentInstanceId: 'inst-1', bindingRevision: 1 });
      }
      if (url.pathname === '/api/daily/v1/member/agent/self/revoke') {
        return Response.json({ changed: true });
      }
      throw new Error('unexpected member call ' + url.pathname);
    };

    const member = new MemberEnrollment(sessionFile(dir), 'install-1', () => {}, fetcher);
    expect(member.current()).toMatchObject({ memberId: 'member-1', instanceId: 'inst-1' });
    const relay = new MemberRelay({
      member, deviceKeys, relayOrigin: 'https://127.0.0.1:9',
      trust: { ...pacRelay, certificatePem: pem },
      fetcher,
      connect: async (url) => {
        expect(url).toBe('wss://node.test/relay/v1/connectors');
        const sock = new FakeSocket();
        sockets.push(sock);
        return sock;
      },
      sleep: async () => { /* reconnect backoff collapses; sockets park */ },
    });
    relay.start();

    await until(() => sockets.length >= 1 && sockets[0]!.frames().some(f => f.type === 'AUTH'), 'AUTH');
    expect(relay.status().state).toBe('CONNECTING');
    expect((await relay.catalog()).connectedNodeId).toBeNull();
    sockets[0]!.feed({ type: 'AUTH_OK', sessionId: 's-1', assignmentId: 'asg-1',
      routeEpoch: '1', expiresAt: '9' });
    await until(() => relay.status().state === 'LINKED', 'link');
    expect((await relay.catalog()).connectedNodeId).toBe('node-1');
    const auth = sockets[0]!.frames()[0]!;
    expect(auth).toMatchObject({ type: 'AUTH', ticket: 'ticket-1',
      metadata: { servicesManifest: { 'svc-1': ['pac.read', 'pac.write'] } } });
    expect(relay.status().route).toEqual({
      serviceId: 'svc-1', assignmentId: 'asg-1', memberOrigin: origin,
      personalHostId: 'host-1', storeId: 'store-1', certificateSha256: pin,
    });
    const paths = memberCalls.map(c => c.path);
    expect(paths).toEqual([
      '/api/daily/v1/member/relay/devices/challenges',
      '/api/daily/v1/member/relay/devices/proofs',
      '/api/daily/v1/member/relay/assignments',
      '/api/daily/v1/member/relay/tickets',
      '/api/daily/v1/member/relay/nodes',
      '/api/daily/v1/member/relay/nodes',
      '/api/daily/v1/member/relay/nodes',
    ]);

    // Logout revokes the session → the lane aborts and the socket closes.
    await member.logout();
    await until(() => sockets[0]!.closed, 'socket close on logout');
    relay.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('free member holds the directory row — RELAY_NOT_ENTITLED polls, origins flow, upgrade links', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'member-relay-free-'));
  try {
    const deviceKeys = new DeviceKeys(new FileDeviceKeyStore(join(dir, 'pac-device-key.json')));
    const sockets: FakeSocket[] = [];
    const memberCalls: { method: string; path: string; body: Record<string, unknown> }[] = [];
    let paid = false;
    let origins = ['https://lan.test:60899', 'https://tail.test:60899'];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      memberCalls.push({ method: String(init?.method ?? 'GET'), path: url.pathname, body });
      if (url.pathname === '/api/daily/v1/member/relay/devices/challenges') {
        return Response.json({ challengeId: 'ch-1', nonce: 'nonce-1', expiresAt: 1735689600 });
      }
      if (url.pathname === '/api/daily/v1/member/relay/devices/proofs') {
        return Response.json({ relayServiceId: 'svc-1', relayTarget: { ...pacRelay } });
      }
      if (url.pathname === '/api/daily/v1/member/relay/services/svc-1/origins') {
        expect(init?.method).toBe('PUT');
        return Response.json({ serviceId: 'svc-1', origins: body.origins });
      }
      if (url.pathname === '/api/daily/v1/member/relay/assignments') {
        if (!paid) return Response.json({ code: 'RELAY_NOT_ENTITLED' }, { status: 403 });
        return Response.json({ assignmentId: 'asg-1' });
      }
      if (url.pathname === '/api/daily/v1/member/relay/tickets') {
        return Response.json({ ticket: 'ticket-1', endpoint: 'https://node.test' });
      }
      throw new Error('unexpected member call ' + init?.method + ' ' + url.pathname);
    };

    const member = new MemberEnrollment(sessionFile(dir), 'install-1', () => {}, fetcher);
    const sleeps: number[] = [];
    const relay = new MemberRelay({
      member, deviceKeys, relayOrigin: 'https://127.0.0.1:9',
      trust: { ...pacRelay, certificatePem: pem },
      dialOrigins: () => origins, directoryPollMs: 5_000,
      fetcher,
      connect: async () => {
        const sock = new FakeSocket();
        sockets.push(sock);
        setTimeout(() => sock.feed({ type: 'AUTH_OK', sessionId: 's-1', assignmentId: 'asg-1',
          routeEpoch: '1', expiresAt: '9' }), 1);
        return sock;
      },
      // Instant resolve would starve the event loop's timer phase — the
      // directory poll must still yield once per iteration.
      sleep: async (ms) => { sleeps.push(ms); await new Promise((r) => setTimeout(r, 0)); },
    });
    relay.start();

    // The data plane refuses but the consent-registered directory row
    // stands — the lane reports DIRECTORY, not ERROR, and no route leaks.
    await until(() => relay.status().state === 'DIRECTORY', 'directory phase');
    expect(relay.status()).toMatchObject({ detail: 'RELAY_NOT_ENTITLED' });
    expect(relay.status().route).toBeUndefined();
    await until(() => memberCalls.some(
      (c) => c.method === 'PUT' && c.path.endsWith('/services/svc-1/origins')), 'origins push');
    const push = memberCalls.find((c) => c.method === 'PUT')!;
    expect(push.body).toEqual({ origins: ['https://lan.test:60899', 'https://tail.test:60899'] });
    expect(sleeps).toContain(5_000);

    // Repeated directory polls dedupe the same address set — one PUT only.
    await until(() => memberCalls.filter(
      (c) => c.path.endsWith('/assignments')).length >= 3, 'directory polls');
    expect(memberCalls.filter((c) => c.method === 'PUT')).toHaveLength(1);

    // Entitlement upgrade: the next poll links without a restart.
    paid = true;
    await until(() => relay.status().state === 'LINKED', 'link after upgrade');
    await until(() => sockets[0]?.frames().some((f) => f.type === 'AUTH') === true, 'AUTH');
    relay.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('pushes changed origins while the lane is linked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'member-relay-origins-'));
  try {
    const deviceKeys = new DeviceKeys(new FileDeviceKeyStore(join(dir, 'pac-device-key.json')));
    const memberCalls: { method: string; path: string; body: Record<string, unknown> }[] = [];
    let origins = ['https://lan.test:60899'];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      memberCalls.push({ method: String(init?.method ?? 'GET'), path: url.pathname, body });
      if (url.pathname === '/api/daily/v1/member/relay/devices/challenges') {
        return Response.json({ challengeId: 'ch-1', nonce: 'nonce-1', expiresAt: 1735689600 });
      }
      if (url.pathname === '/api/daily/v1/member/relay/devices/proofs') {
        return Response.json({ relayServiceId: 'svc-1', relayTarget: { ...pacRelay } });
      }
      if (url.pathname === '/api/daily/v1/member/relay/services/svc-1/origins') {
        return Response.json({ serviceId: 'svc-1', origins: body.origins });
      }
      if (url.pathname === '/api/daily/v1/member/relay/assignments') {
        return Response.json({ assignmentId: 'asg-1' });
      }
      if (url.pathname === '/api/daily/v1/member/relay/tickets') {
        return Response.json({ ticket: 'ticket-1', endpoint: 'https://node.test' });
      }
      throw new Error('unexpected member call ' + url.pathname);
    };
    const member = new MemberEnrollment(sessionFile(dir), 'install-1', () => {}, fetcher);
    const relay = new MemberRelay({
      member, deviceKeys, relayOrigin: 'https://127.0.0.1:9',
      trust: { ...pacRelay, certificatePem: pem },
      dialOrigins: () => origins,
      fetcher,
      connect: async () => {
        const sock = new FakeSocket();
        setTimeout(() => sock.feed({ type: 'AUTH_OK', sessionId: 's-1', assignmentId: 'asg-1',
          routeEpoch: '1', expiresAt: '9' }), 1);
        return sock;
      },
      sleep: async () => {},
    });
    relay.start();
    await until(() => relay.status().state === 'LINKED', 'link');
    await until(() => memberCalls.some((c) => c.method === 'PUT'), 'initial origins push');
    expect(memberCalls.filter((c) => c.method === 'PUT')).toHaveLength(1);

    // Devices.setAlternateOrigins fires originsChanged() on a DHCP/tailnet
    // change — the directory row refreshes eagerly, still deduped.
    origins = ['https://lan.test:60899', 'https://newtail.test:60899'];
    relay.originsChanged();
    await until(() => memberCalls.filter((c) => c.method === 'PUT').length === 2, 'origins refresh');
    const push = memberCalls.filter((c) => c.method === 'PUT')[1]!;
    expect(push.body).toEqual({ origins: ['https://lan.test:60899', 'https://newtail.test:60899'] });
    relay.originsChanged();
    await new Promise((r) => setTimeout(r, 20));
    expect(memberCalls.filter((c) => c.method === 'PUT')).toHaveLength(2);
    relay.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('retries connection-admission failures only — certificate and read errors stay terminal', () => {
  const fetchFailed = (cause: unknown) => {
    const error = new TypeError('fetch failed');
    (error as { cause?: unknown }).cause = cause;
    return error;
  };
  const coded = (code: string) => Object.assign(new Error(code), { code });

  expect(connectFailure(fetchFailed(coded('ECONNREFUSED')))).toBe(true);
  expect(connectFailure(fetchFailed(new AggregateError([coded('ETIMEDOUT')])))).toBe(true);
  expect(connectFailure(fetchFailed(coded('CERT_HAS_EXPIRED')))).toBe(false);
  expect(connectFailure(fetchFailed(coded('UND_ERR_SOCKET')))).toBe(false);
  expect(connectFailure(fetchFailed(undefined))).toBe(false);
  expect(connectFailure(new TypeError('fetch failed'))).toBe(false);
  expect(connectFailure(new Error('boom'))).toBe(false);
});

it.each([[undefined,4], [6,6], [99,6]] as const)('bounds independent connectors with advertised limit %s and revokes all on logout', async (limit, count) => {
  const ids = Array.from('abcdefg').slice(0, count);
  const dir = mkdtempSync(join(tmpdir(), 'member-parallel-relay-'));
  try {
    const deviceKeys = new DeviceKeys(new FileDeviceKeyStore(join(dir,'pac-device-key.json')));
    const sockets = new Map<string, FakeSocket[]>();
    const assignments: string[] = [];
    let proofs = 0;
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const data = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname.endsWith('/devices/challenges')) return Response.json({challengeId:'ch',nonce:'nonce',expiresAt:1735689600});
      if (url.pathname.endsWith('/devices/proofs')) {proofs++;return Response.json({relayServiceId:'svc',relayTarget:{...pacRelay}});}
      if (url.pathname.endsWith('/assignments')) {
        const node = data.parallelNodeId;
        assignments.push(node ?? 'primary');
        return Response.json({assignmentId:node?'asg-'+node:'primary',...(node?{parallelNodeId:node}:{})});
      }
      if (url.pathname.endsWith('/tickets')) {
        const node = data.assignmentId === 'primary' ? 'a' : String(data.assignmentId).slice(4);
        return Response.json({ticket:data.assignmentId,endpoint:`https://${node}.test`,nodeId:node});
      }
      if (url.pathname.endsWith('/assignments/asg-b')) return Response.json({assignmentId:'asg-b',state:'CLOSED'});
      if (url.pathname.endsWith('/nodes')) return Response.json({parallelRouting:true,parallelRoutes:[],parallelRouteLimit:limit,nodes:Array.from('aabcdefg',nodeId=>({nodeId,selectable:true}))});
      if (url.pathname.endsWith('/agent/self/revoke')) return Response.json({changed:true});
      if (url.pathname.endsWith('/agent/self')) return Response.json({agentInstanceId:'inst-1',bindingRevision:1});
      throw new Error('unexpected member call '+url.pathname);
    };
    const member = new MemberEnrollment(sessionFile(dir),'install-1',()=>{},fetcher);
    const relay = new MemberRelay({member,deviceKeys,relayOrigin:'https://127.0.0.1:9',trust:{...pacRelay,certificatePem:pem},fetcher,
      connect:async url => {
        const node = new URL(url).hostname;
        const socket = new FakeSocket();
        const list=sockets.get(node)??[];list.push(socket);sockets.set(node,list);
        setTimeout(()=>socket.feed({type:'AUTH_OK',sessionId:'s-'+node,assignmentId:'asg-'+node,routeEpoch:'1',expiresAt:'9'}),1);
        return socket;
      }});
    relay.start();
    await until(()=>sockets.get('a.test')?.length===2 && sockets.get('b.test')?.length===1,'three independent lanes');
    await until(()=>relay.endpoints().length===count,'independent endpoints');
    await until(()=>sockets.get('b.test')?.[0]?.frames().some(f=>f.type==='AUTH')===true,'second AUTH');
    expect(assignments).toEqual(['primary',...ids]);expect(proofs).toBe(1);
    const b=sockets.get('b.test')![0]!;sockets.get('a.test')![1]!.close();
    expect(b.closed).toBe(false);
    const current = relay['active']!;
    await until(()=>!current.syncingParallel,'catalog ready');
    current.nextParallelCheckAt = 0;
    await relay['syncParallel'](current);
    await until(()=>sockets.get('b.test')?.length===2,'closed assignment recreated');
    expect(b.closed).toBe(true);
    expect(sockets.get('a.test')![0]!.closed).toBe(false);
    await member.logout();
    await until(()=>[...sockets.values()].flat().every(socket=>socket.closed),'all lanes closed');
    relay.stop();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
