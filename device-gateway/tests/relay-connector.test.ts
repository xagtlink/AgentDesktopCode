import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { maintainConnector, PacConnector, type RelaySocket } from '../src/relay-connector';
import type { ConnectorTarget, TargetResult } from '../src/pac-target';
import { TargetValidationError } from '../src/pac-target';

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

const authOk = { type: 'AUTH_OK', sessionId: 's-1', assignmentId: 'asg-1', routeEpoch: '1', expiresAt: '9' };

const stubTarget = (result: Partial<TargetResult>
    | ((op: string, key: string, body: Buffer) => Promise<TargetResult>)): ConnectorTarget => ({
  OPERATIONS: new Set(['pac.read', 'pac.write']),
  chunkSize: 16384,
  chunkDelayMs: 0,
  manifest: (serviceId) => ({ [serviceId]: ['pac.read', 'pac.write'] }),
  execute: typeof result === 'function' ? result : async () => ({
    body: Buffer.from('{"ok":true}'), chunked: false, status: 'completed',
    receipt: { receiptId: 'pac-x', requestKey: 'x', status: 'completed' }, ...result }),
});

const start = async (sock: FakeSocket, target: ConnectorTarget,
    over: Partial<ConstructorParameters<typeof PacConnector>[0]> = {}) => {
  const connector = new PacConnector({ nodeUrl: 'wss://node.test/relay/v1/connectors',
    ticket: 'ticket-1', serviceId: 'svc-1', target, connect: async () => sock, ...over });
  sock.feed(authOk);
  return { connector, running: connector.run() };
};

const until = async (fn: () => boolean, what: string) => {
  for (let i = 0; i < 2000; i++) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 1));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const open = (over: object = {}) => ({ type: 'OPEN', streamId: '1', serviceId: 'svc-1',
  operation: 'pac.read', requestKey: 'rk-1', ...over });
const data = (streamId: string, seq: number, body: Buffer, offset = 0) => ({
  type: 'DATA', streamId, direction: 'PHONE_TO_PC', sequence: String(seq), offset: String(offset),
  bodyLength: String(body.length), bytes: body.toString('base64') });
const grant = (streamId: string, bytes: number) => ({
  type: 'WINDOW', streamId, allowedReceiveBytes: String(bytes) });

it('runs the full OPEN→DATA→execute→DATA→RESULT→END exchange', async () => {
  const sock = new FakeSocket();
  const body = Buffer.from('envelope-body');
  const digest = createHash('sha256').update(body).digest('hex');
  const reply = Buffer.alloc(40000, 0x61); // exercises chunking at 16 KiB
  const { connector, running } = await start(sock, stubTarget({ body: reply }));
  sock.feed(open({ declaredTotalLength: String(body.length), bodyDigest: digest }));
  sock.feed(data('1', 1, body));
  sock.feed(grant('1', 1_000_000));
  sock.feed({ type: 'PING', pingId: 'p-1' });

  await until(() => sock.frames().some(f => f.type === 'END'), 'stream end');
  const frames = sock.frames();
  expect(frames[0]).toMatchObject({ type: 'AUTH', ticket: 'ticket-1',
    metadata: { servicesManifest: { 'svc-1': ['pac.read', 'pac.write'] } } });
  expect(frames.filter(f => f.type === 'WINDOW')[0])
    .toMatchObject({ streamId: '1', allowedReceiveBytes: '65536' });
  expect(frames.find(f => f.type === 'ACK')).toMatchObject({ receiveStatus: 'RECEIVED', sequence: '1' });
  const out = frames.filter(f => f.type === 'DATA');
  expect(out.length).toBe(3);
  expect(out.every(f => f.direction === 'PC_TO_PHONE' && f.streamId === '1')).toBe(true);
  const reassembled = Buffer.concat(out.map(f => Buffer.from(String(f.bytes), 'base64')));
  expect(reassembled).toEqual(reply);
  expect(frames.find(f => f.type === 'RESULT')).toMatchObject({ requestKey: 'rk-1', status: 'completed' });
  expect(frames.find(f => f.type === 'END')).toMatchObject({ streamId: '1', status: 'completed' });
  expect(frames.find(f => f.type === 'PONG')).toMatchObject({ pingId: 'p-1' });

  sock.feed({ type: 'CLOSE', code: 'RELAY_SESSION_EXPIRED', retryable: true });
  await running;
  expect(connector.authOk).toMatchObject({ sessionId: 's-1' });
});

it('ACKs a retransmitted seq DUPLICATE, fails a conflicting one', async () => {
  const sock = new FakeSocket();
  const { running } = await start(sock, stubTarget({}));
  sock.feed(open({ declaredTotalLength: '10' }));
  sock.feed(data('1', 1, Buffer.from('abcde')));
  await until(() => sock.frames().some(f => f.type === 'ACK'), 'first ack');
  sock.feed(data('1', 1, Buffer.from('abcde')));           // same seq+offset+digest
  await until(() => sock.frames().filter(f => f.type === 'ACK').length >= 2, 'dup ack');
  expect(sock.frames().filter(f => f.type === 'ACK')[1]).toMatchObject({ receiveStatus: 'DUPLICATE' });
  sock.feed(data('1', 1, Buffer.from('vwxyz')));           // same seq, different body
  await until(() => sock.frames().some(f => f.type === 'ERROR'), 'conflict error');
  expect(sock.frames().find(f => f.type === 'ERROR')).toMatchObject({ code: 'RELAY_PROTOCOL' });
  sock.close();
  await running;
});

it('fails digest mismatch, over-declared bodies, and unknown streams', async () => {
  const sock = new FakeSocket();
  const { running } = await start(sock, stubTarget({}));
  // bodyDigest declared but the bytes hash differently
  sock.feed(open({ declaredTotalLength: '3', bodyDigest: '0'.repeat(64) }));
  sock.feed(data('1', 1, Buffer.from('abc')));
  await until(() => sock.frames().some(f => f.type === 'ERROR'), 'digest error');
  expect(sock.frames().find(f => f.type === 'ERROR'))
    .toMatchObject({ code: 'RELAY_BODY_DIGEST_MISMATCH', streamId: '1' });

  sock.feed(open({ streamId: '2', declaredTotalLength: '2' }));
  sock.feed(data('2', 1, Buffer.from('xyz')));
  await until(() => sock.frames().filter(f => f.type === 'ERROR').length >= 2, 'over-declared error');
  expect(sock.frames().filter(f => f.type === 'ERROR')[1])
    .toMatchObject({ code: 'RELAY_FRAME_TOO_LARGE', streamId: '2' });

  sock.feed(data('99', 1, Buffer.from('x')));
  await until(() => sock.frames().some(f => f.type === 'ACK'
    && f.receiveStatus === 'REJECTED'), 'rejected ack');

  sock.close();
  await running;
});

it('allows two streams per phone for two phones and rejects a fifth until END', async () => {
  const sock = new FakeSocket();
  const { running } = await start(sock, stubTarget({}));
  try {
    for (let id = 1; id <= 5; id++) {
      sock.feed(open({ streamId: String(id), requestKey: 'phone-' + id, declaredTotalLength: '1' }));
    }
    await until(() => sock.frames().some(f => f.streamId === '5'), 'connector cap');
    expect(sock.frames().filter(f => f.type === 'WINDOW').map(f => f.streamId))
      .toEqual(['1', '2', '3', '4']);
    expect(sock.frames().find(f => f.streamId === '5'))
      .toMatchObject({ type: 'ERROR', code: 'RELAY_CAPACITY_EXHAUSTED' });
    sock.feed(grant('4', 1024));
    sock.feed(data('4', 1, Buffer.from('x')));
    await until(() => sock.frames().some(f => f.type === 'END' && f.streamId === '4'), 'fourth END');
    sock.feed(open({ streamId: '6', declaredTotalLength: '1' }));
    await until(() => sock.frames().some(f => f.streamId === '6'), 'released stream');
    expect(sock.frames().find(f => f.streamId === '6')).toMatchObject({ type: 'WINDOW' });
  } finally { sock.close(); await running; }
});

it('retains the two-envelope byte budget and releases it on peer loss', async () => {
  const sock = new FakeSocket();
  const { running } = await start(sock, stubTarget({}));
  try {
    for (const id of ['1', '2']) {
      sock.feed(open({ streamId: id, declaredTotalLength: String(20 * 1024 * 1024) }));
    }
    sock.feed(open({ streamId: '3', declaredTotalLength: '1' }));
    sock.feed({ type: 'ERROR', streamId: '1', code: 'RELAY_PEER_GONE', retryable: true });
    sock.feed(open({ streamId: '4', declaredTotalLength: '1' }));
    await until(() => sock.frames().some(f => f.streamId === '4'), 'released byte budget');
    expect(sock.frames().find(f => f.streamId === '3'))
      .toMatchObject({ type: 'ERROR', code: 'RELAY_CAPACITY_EXHAUSTED' });
    expect(sock.frames().find(f => f.streamId === '4')).toMatchObject({ type: 'WINDOW' });
  } finally { sock.close(); await running; }
});

it('admits 20 MiB envelopes but rejects an extra byte before opening a stream', async () => {
  const sock = new FakeSocket();
  const { running } = await start(sock, stubTarget({}));
  const limit = 20 * 1024 * 1024;
  try {
    sock.feed(open({ streamId: '1', operation: 'pac.write', declaredTotalLength: String(limit) }));
    sock.feed(open({ streamId: '2', operation: 'pac.write', declaredTotalLength: String(limit + 1) }));
    await until(() => sock.frames().some(frame => frame.streamId === '2'), 'over-limit response');
    expect(sock.frames().find(frame => frame.streamId === '1'))
      .toMatchObject({ type: 'WINDOW', allowedReceiveBytes: '393216' });
    expect(sock.frames().find(frame => frame.streamId === '2'))
      .toMatchObject({ type: 'ERROR', code: 'RELAY_FRAME_TOO_LARGE' });
  } finally {
    sock.close();
    await running;
  }
});

it('maps a target validation failure to an ERROR frame carrying the wire code', async () => {
  const sock = new FakeSocket();
  const target = stubTarget(async () => { throw new TargetValidationError('PAC_RELAY_BINDING_MISMATCH'); });
  const { running } = await start(sock, target);
  sock.feed(open({ declaredTotalLength: '3' }));
  sock.feed(data('1', 1, Buffer.from('abc')));
  await until(() => sock.frames().some(f => f.type === 'ERROR'), 'target error');
  expect(sock.frames().find(f => f.type === 'ERROR'))
    .toMatchObject({ code: 'VALIDATION', reason: 'PAC_RELAY_BINDING_MISMATCH', streamId: '1' });
  sock.close();
  await running;
});

it('blocks response DATA until the phone grants WINDOW credit', async () => {
  const sock = new FakeSocket();
  const { running } = await start(sock, stubTarget({ body: Buffer.from('reply') }));
  sock.feed(open({ declaredTotalLength: '0' })); // zero-length body executes immediately
  await until(() => sock.frames().some(f => f.type === 'WINDOW'), 'receive grant');
  await new Promise(r => setTimeout(r, 25));
  expect(sock.frames().some(f => f.type === 'DATA')).toBe(false); // parked on credit
  sock.feed(grant('1', 5));
  await until(() => sock.frames().some(f => f.type === 'DATA'), 'first chunk');
  sock.feed(grant('1', 100));
  await until(() => sock.frames().some(f => f.type === 'END'), 'end');
  sock.close();
  await running;
});

it('fails a non-whitelisted operation before touching the target', async () => {
  const sock = new FakeSocket();
  let executed = 0;
  const { running } = await start(sock, stubTarget(async () => {
    executed++;
    throw new Error('target must not run');
  }));
  sock.feed(open({ operation: 'relay.manage', declaredTotalLength: '0' }));
  await until(() => sock.frames().some(f => f.type === 'ERROR'), 'forbidden');
  expect(sock.frames().find(f => f.type === 'ERROR'))
    .toMatchObject({ code: 'RELAY_OPERATION_FORBIDDEN', streamId: '1' });
  expect(executed).toBe(0);
  sock.close();
  await running;
});

it('throws when the relay rejects AUTH', async () => {
  const sock = new FakeSocket();
  const connector = new PacConnector({ nodeUrl: 'wss://node.test/relay/v1/connectors',
    ticket: 'bad', serviceId: 'svc-1', target: stubTarget({}), connect: async () => sock });
  sock.feed({ type: 'ERROR', code: 'RELAY_AUTH_FAILED', retryable: false });
  await expect(connector.run()).rejects.toThrow('connector auth failed');
});

it('bounds the AUTH_OK wait — a silent socket cannot park the session', async () => {
  const sock = new FakeSocket(); // never answers AUTH
  const connector = new PacConnector({ nodeUrl: 'wss://node.test/relay/v1/connectors',
    ticket: 't', serviceId: 'svc-1', target: stubTarget({}),
    connect: async () => sock, authTimeoutMs: 20 });
  await expect(connector.run()).rejects.toThrow('AUTH_OK wait expired');
});

it('maintainConnector validates the endpoint, retries with the §5.3 ladder and stops cleanly', async () => {
  const abort = new AbortController();
  const sockets: FakeSocket[] = [];
  const slept: number[] = [];
  const tickets: string[] = [];
  let calls = 0;
  const connect = async (url: string) => {
    calls++;
    expect(url).toBe('wss://node.test/relay/v1/connectors');
    const sock = new FakeSocket();
    sockets.push(sock);
    if (calls === 1) sock.feed({ type: 'ERROR', code: 'X', retryable: true }); // auth reject → run throws
    else { sock.feed(authOk); setTimeout(() => sock.close(), 2); }
    return sock;
  };
  await maintainConnector({
    target: stubTarget({}),
    serviceId: () => 'svc-1',
    ticketProvider: async () => {
      const ticket = 'ticket-' + (tickets.length + 1);
      tickets.push(ticket);
      return { ticket, endpoint: 'https://node.test' };
    },
    stop: abort.signal,
    connect,
    sleep: async (ms) => { slept.push(ms); if (slept.length === 2) abort.abort(); },
  });
  expect(calls).toBe(2);
  expect(tickets).toEqual(['ticket-1', 'ticket-2']); // fresh ticket per connection
  expect(slept[0]).toBeGreaterThanOrEqual(750);
  expect(slept[0]).toBeLessThanOrEqual(1250);
  expect(slept[1]).toBeGreaterThanOrEqual(1500);
  expect(slept[1]).toBeLessThanOrEqual(2500);

  const errors: unknown[] = [];
  const badAbort = new AbortController();
  await maintainConnector({
    target: stubTarget({}), serviceId: () => 'svc-1',
    ticketProvider: async () => ({ ticket: 't', endpoint: 'http://node.test' }),
    stop: badAbort.signal,
    connect: async () => { throw new Error('must not connect'); },
    sleep: async () => { badAbort.abort(); },
    onError: (error) => { errors.push(error); },
  });
  expect(errors).toHaveLength(1);
  expect(errors[0]).toBeInstanceOf(Error);
  expect((errors[0] as Error).message).toBe('HTTPS_ORIGIN_REQUIRED');
});

it('maintainConnector surfaces stale-route ticket failures for re-bind', async () => {
  const { GatewayError } = await import('../src/protocol');
  const abort = new AbortController();
  let calls = 0;
  await expect(maintainConnector({
    target: stubTarget({}), serviceId: () => 'svc-1',
    ticketProvider: async () => { calls++; throw new GatewayError('NOT_FOUND', 404); },
    stop: abort.signal,
    connect: async () => { throw new Error('must not connect'); },
  })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(calls).toBe(1); // no retry against a dead assignment

  const retryAbort = new AbortController();
  let retries = 0;
  await maintainConnector({
    target: stubTarget({}), serviceId: () => 'svc-1',
    ticketProvider: async () => { retries++; throw new GatewayError('MEMBER_CLUSTER_UNAVAILABLE', 503); },
    stop: retryAbort.signal,
    connect: async () => { throw new Error('must not connect'); },
    sleep: async () => { if (retries >= 3) retryAbort.abort(); },
  });
  expect(retries).toBe(3); // transient failures still retry
});

it('measures an authenticated lane, ignores other pongs and retires pending probes', async () => {
  const sock = new FakeSocket();
  let measure: (() => Promise<number | null>) | undefined;
  const { running } = await start(sock, stubTarget({}), { onAuthenticated: ping => { measure = ping; } });
  await until(() => !!measure, 'authenticated');
  const result = measure!();
  expect(measure!()).toBe(result);
  const ping = sock.frames().find(frame => frame.type === 'PING')!;
  expect(ping.pingId).toBeTruthy();
  sock.feed({ type: 'PONG', pingId: 'unrelated' });
  await new Promise(r => setTimeout(r, 5));
  expect(measure!()).toBe(result);
  sock.feed({ type: 'PONG', pingId: ping.pingId });
  expect(await result).toBeGreaterThanOrEqual(0);
  const pending = measure!();
  sock.close();
  expect(await pending).toBeNull();
  await running;
  expect(await measure!()).toBeNull();
});

it.each([
  ['pac.write', 1024, 65536],
  ['pac.read', 350000, 65536],
  ['pac.write', 350000, 350000],
  ['pac.write', 400000, 393216],
] as const)('bounds %s credit for a %i byte request', async (operation, size, initial) => {
  const sock = new FakeSocket();
  const body = Buffer.alloc(size, 42);
  const { running } = await start(sock, stubTarget({}));
  try {
    sock.feed(open({ operation, declaredTotalLength: String(size),
      bodyDigest: createHash('sha256').update(body).digest('hex') }));
    sock.feed(grant('1', 65536));
    let offset = 0, sequence = 0;
    const grants = () => sock.frames().filter(f => f.type === 'WINDOW').map(f => Number(f.allowedReceiveBytes));
    while (offset < size) {
      const end = Math.min(size, offset + 16384);
      await until(() => grants().reduce((sum, n) => sum + n, 0) >= end, 'request credit');
      sock.feed(data('1', ++sequence, body.subarray(offset, end), offset));
      offset = end;
    }
    await until(() => sock.frames().some(f => f.type === 'END'), 'completion');
    expect(grants()[0]).toBe(initial);
    const total = operation === 'pac.write' && size > 65536 ? size : initial + size;
    expect(grants().reduce((sum, n) => sum + n, 0)).toBe(total);
    expect(sock.frames().filter(f => f.type === 'ACK')).toHaveLength(sequence);
  } finally {
    sock.close();
    await running;
  }
});
