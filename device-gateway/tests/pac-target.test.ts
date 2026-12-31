import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { PacTarget, TargetValidationError } from '../src/pac-target';

// The trust seam pins an exact DER sha256; a fabricated PEM body is enough
// to exercise the pin math — the TLS handshake is covered separately.
const der = Buffer.from('fixture-der-body');
const pem = '-----BEGIN CERTIFICATE-----\n' + der.toString('base64') + '\n-----END CERTIFICATE-----\n';
const pin = createHash('sha256').update(der).digest('hex');
const trust = {
  baseUrl: 'https://127.0.0.1:9443', certificatePem: pem, certificateSha256: pin,
  personalHostId: 'host-1', storeId: 'store-1',
};

type OpenCall = { method: string; path: string; headers: Record<string, string>; payload?: Buffer };
const targetWith = (reply: { status: number; contentType: string; body: Buffer }
    | ((call: OpenCall) => { status: number; contentType: string; body: Buffer })) => {
  const calls: OpenCall[] = [];
  const target = new PacTarget(trust, {
    opener: async (method, path, headers, payload) => {
      const call = { method, path, headers, payload };
      calls.push(call);
      return typeof reply === 'function' ? reply(call) : reply;
    },
  });
  return { calls, target };
};

const envelope = (over: object = {}) => Buffer.from(JSON.stringify({
  schemaVersion: 'pac-relay/1', method: 'GET', path: '/personal/v1/devices',
  bearer: 'phone-bearer', key: 'req-1',
  certificateSha256: pin, personalHostId: 'host-1', storeId: 'store-1', ...over,
}));

const wireBody = (body: Buffer) => JSON.parse(body.toString('utf8')) as {
  status: number; contentType: string; bodyBase64: string };

it('bounds legacy host views separately from paged reads and ordinary JSON', async () => {
  for (const size of [1024 * 1024 + 1, 4 * 1024 * 1024, 4 * 1024 * 1024 + 1]) {
    const { target } = targetWith({ status: 200, contentType: 'application/json', body: Buffer.alloc(size, 32) });
    for (const path of ['/personal/v1/host', '/personal/v1/host?scopePage=0', '/personal/v1/inbox']) {
      const reply = wireBody((await target.execute('pac.read', 'req-1', envelope({ path }))).body);
      expect(reply.status).toBe(path === '/personal/v1/host' && size <= 4 * 1024 * 1024 ? 200 : 502);
    }
  }
});

it('dispatches a validated envelope to loopback PAC with bearer/key passthrough', async () => {
  const { calls, target } = targetWith({ status: 200, contentType: 'application/json',
    body: Buffer.from('{"ok":true}') });
  const result = await target.execute('pac.read', 'req-1', envelope());
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ method: 'GET', path: '/personal/v1/devices' });
  expect(calls[0]!.headers.Authorization).toBe('Bearer phone-bearer');
  expect(calls[0]!.headers['Idempotency-Key']).toBe('req-1');
  expect(result.status).toBe('completed');
  expect(result.receipt).toMatchObject({ receiptId: 'pac-req-1', requestKey: 'req-1', status: 'completed' });
  const wire = wireBody(result.body);
  expect(wire).toMatchObject({ status: 200, contentType: 'application/json' });
  expect(Buffer.from(wire.bodyBase64, 'base64').toString()).toBe('{"ok":true}');
});

it('sends no Content-Length when the envelope carries no body', async () => {
  const { calls, target } = targetWith({ status: 200, contentType: 'application/json',
    body: Buffer.from('{}') });
  await target.execute('pac.read', 'req-1', envelope());
  expect(calls[0]!.headers['Content-Length']).toBeUndefined();
});

it('forwards a 20 MiB request envelope to the pinned PAC and rejects larger envelopes', async () => {
  const { calls, target } = targetWith({ status: 200, contentType: 'application/json',
    body: Buffer.from('{}') });
  const limit = 20 * 1024 * 1024;
  const makeEnvelope = (padding: string) => envelope({
    method: 'POST', path: '/personal/v1/local-tasks', body: { padding },
  });
  const padding = 'a'.repeat(limit - makeEnvelope('').length);
  const request = makeEnvelope(padding);
  expect(request.length).toBe(limit);
  await target.execute('pac.write', 'req-1', request);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.payload?.length).toBe(Buffer.byteLength(JSON.stringify({ padding })));
  await expect(target.execute('pac.write', 'req-1', makeEnvelope(padding + 'a')))
    .rejects.toThrow('RELAY_OPERATION_FORBIDDEN');
  expect(calls).toHaveLength(1);
});

it('maps envelope violations to the wire codes the phone expects', async () => {
  const { target } = targetWith({ status: 200, contentType: 'application/json', body: Buffer.from('{}') });
  // envelope() carries key 'req-1'; matching requestKey exercises the later checks.
  const cases: [string, string, Buffer, string][] = [
    ['pac.write', 'req-1', envelope(), 'RELAY_OPERATION_FORBIDDEN'],          // GET under write op
    ['pac.read', 'req-1', envelope({ method: 'PATCH' }), 'OPERATION_NOT_ALLOWED'],
    ['pac.read', 'req-1', envelope({ schemaVersion: 'other' }), 'PAC_RELAY_BINDING_MISMATCH'],
    ['pac.read', 'req-1', envelope({ storeId: 'other' }), 'PAC_RELAY_BINDING_MISMATCH'],
    ['pac.read', 'req-1', envelope({ personalHostId: 'other' }), 'PAC_RELAY_BINDING_MISMATCH'],
    ['pac.read', 'req-1', envelope({ certificateSha256: 'b'.repeat(64) }), 'PAC_RELAY_BINDING_MISMATCH'],
    ['pac.read', 'req-1', envelope({ path: '/owner/v1/x' }), 'OPERATION_NOT_ALLOWED'],
    ['pac.read', 'req-1', envelope({ path: '/personal/v1' }), 'OPERATION_NOT_ALLOWED'],
    ['pac.read', 'req-1', envelope({ path: '/personal/v1/a/../b' }), 'OPERATION_NOT_ALLOWED'],
    ['pac.read', 'req-1', envelope({ path: '/personal/v1/%2e%2e/x' }), 'OPERATION_NOT_ALLOWED'],
    ['pac.read', 'req-1', envelope({ path: '/personal/v1/a//b' }), 'OPERATION_NOT_ALLOWED'],
    ['pac.read', 'req-1', envelope({ path: '/personal/v1/a%3Fb' }), 'OPERATION_NOT_ALLOWED'],
    ['pac.read', 'req-1', envelope({ path: '/personal/v1/a%2Fb' }), 'OPERATION_NOT_ALLOWED'],
    ['pac.read', 'req-1', envelope({ path: '/personal/v1/%zz' }), 'OPERATION_NOT_ALLOWED'],
    ['pac.read', 'req-1', envelope({ path: 'https://evil/personal/v1/x' }), 'OPERATION_NOT_ALLOWED'],
    ['pac.read', 'req-1', envelope({ key: 'other' }), 'IDEMPOTENCY_CONFLICT'],
    ['pac.read', 'req-1', envelope({ bearer: 'x\ny' }), 'INVALID_REQUEST'],
    ['pac.read', 'req-1', envelope({ extra: 1 }), 'INVALID_REQUEST'],
    ['pac.read', 'req-1', envelope({ body: 'not-an-object' }), 'INVALID_REQUEST'],
    ['pac.read', '', envelope(), 'INVALID_REQUEST'],
    ['relay.manage', 'req-1', envelope(), 'RELAY_OPERATION_FORBIDDEN'],
  ];
  for (const [operation, key, body, code] of cases) {
    try {
      await target.execute(operation, key, body);
      expect.unreachable(`expected ${code}`);
    } catch (error) {
      expect(error).toBeInstanceOf(TargetValidationError);
      expect((error as Error).message).toBe(code);
    }
  }
});

it('POST bodies ride as JSON; transcriptions becomes multipart with a key-derived boundary', async () => {
  const { calls, target } = targetWith({ status: 201, contentType: 'application/json', body: Buffer.from('{}') });
  await target.execute('pac.write', 'req-2', envelope({ method: 'POST', key: 'req-2',
    path: '/personal/v1/tasks', body: { title: 'x' } }));
  expect(calls[0]!.headers['Content-Type']).toBe('application/json');
  expect(JSON.parse(calls[0]!.payload!.toString())).toEqual({ title: 'x' });

  const audio = Buffer.from('RIFFfake-wave');
  await target.execute('pac.write', 'req-3', envelope({ method: 'POST', key: 'req-3',
    path: '/personal/v1/transcriptions',
    body: { audioBase64: audio.toString('base64'), metadata: { language: 'zh' } } }));
  const post = calls[1]!;
  const boundary = 'pac' + createHash('sha256').update('req-3', 'utf8').digest('hex').slice(0, 32);
  expect(post.headers['Content-Type']).toBe(`multipart/form-data; boundary=${boundary}`);
  // Bodies carry an explicit length (http.client parity); GET stays header-free.
  expect(calls[0]!.headers['Content-Length']).toBe(String(calls[0]!.payload!.length));
  expect(post.headers['Content-Length']).toBe(String(post.payload!.length));
  const payload = post.payload!.toString('latin1');
  expect(payload).toContain('name="metadata"');
  expect(payload).toContain('{"language":"zh"}');
  expect(payload).toContain('name="audio"; filename="recording.wav"');
  expect(payload).toContain(audio.toString('latin1'));

  await expect(target.execute('pac.write', 'req-4', envelope({ method: 'POST', key: 'req-4',
    path: '/personal/v1/transcriptions',
    body: { audioBase64: '!!!', metadata: {} } }))).rejects.toMatchObject({ message: 'INVALID_REQUEST' });
});

it('maps transport failures: TLS → 502 pin error, other → 503 without retry', async () => {
  const { target: tls } = targetWith(() => { throw new Error('TLS_TRUST_FAILED'); });
  let out = wireBody((await tls.execute('pac.read', 'req-1', envelope())).body);
  expect(out.status).toBe(502);
  expect(Buffer.from(out.bodyBase64, 'base64').toString()).toContain('TLS_TRUST_FAILED');

  const { target: down } = targetWith(() => { throw new Error('ECONNREFUSED'); });
  out = wireBody((await down.execute('pac.read', 'req-1', envelope())).body);
  expect(out.status).toBe(503);
  expect(Buffer.from(out.bodyBase64, 'base64').toString()).toContain('CONNECTION_UNAVAILABLE');

  const { target: big } = targetWith({ status: 200, contentType: 'application/json',
    body: Buffer.alloc(1024 * 1024 + 1) });
  out = wireBody((await big.execute('pac.read', 'req-1', envelope())).body);
  expect(out.status).toBe(502);
  expect(Buffer.from(out.bodyBase64, 'base64').toString()).toContain('RESPONSE_TOO_LARGE');
});

it('enforces the fixed-origin and pin contracts at construction', () => {
  const bad = (over: object) => () => new PacTarget({ ...trust, ...over });
  expect(bad({ baseUrl: 'http://127.0.0.1:9' })).toThrow('HTTPS loopback');
  expect(bad({ baseUrl: 'https://192.168.1.5:9' })).toThrow('HTTPS loopback');
  expect(bad({ baseUrl: 'https://127.0.0.1:9/path' })).toThrow('HTTPS loopback');
  expect(bad({ certificateSha256: 'zz' })).toThrow('pin');
  const otherPem = '-----BEGIN CERTIFICATE-----\n'
    + Buffer.from('other-der-body').toString('base64') + '\n-----END CERTIFICATE-----\n';
  expect(bad({ certificatePem: otherPem })).toThrow('does not match pin');
  expect(bad({ personalHostId: '' })).toThrow('identity');
  expect(new PacTarget(trust).manifest('svc-1')).toEqual({ 'svc-1': ['pac.read', 'pac.write'] });
});
