import { expect, it } from 'vitest';
import * as protocol from '../src/relay-protocol';

const frame = (obj: object) => protocol.validateFrame(protocol.decode(JSON.stringify(obj)));

it('decodes + validates each frame kind and parses decimal-string fields', () => {
  const auth = frame({ type: 'AUTH', ticket: 't' });
  expect(auth.type).toBe('AUTH');
  const open = frame({ type: 'OPEN', streamId: '7', serviceId: 'svc', operation: 'pac.read',
    requestKey: 'k', declaredTotalLength: '42' });
  // 62-bit ids arrive as decimal strings and must not collapse to a
  // lossy number (accept-62-bit-streamIds change).
  expect(open._streamId).toBe('7');
  expect(open._declaredTotal).toBe(42);
  const data = frame({ type: 'DATA', streamId: '7', direction: 'PHONE_TO_PC',
    sequence: '1', offset: '0', bodyLength: '3', bytes: Buffer.from('abc').toString('base64') });
  expect(data._seq).toBe(1);
  expect(data._body!.toString()).toBe('abc');
  const win = frame({ type: 'WINDOW', streamId: '7', allowedReceiveBytes: '65536' });
  expect(win._allowed).toBe(65536);
  for (const extra of [
    { type: 'ACK', streamId: '7', sequence: '1', receiveStatus: 'RECEIVED' },
    { type: 'RESULT', streamId: '7', requestKey: 'k', status: 'completed' },
    { type: 'END', streamId: '7', status: 'completed' },
    { type: 'ERROR', code: 'X', retryable: false },
    { type: 'CLOSE', code: 'X', retryable: true },
    { type: 'PING' }, { type: 'PONG' },
    { type: 'AUTH_OK', sessionId: 's', assignmentId: 'a', routeEpoch: '1', expiresAt: '9' },
  ]) {
    expect(frame(extra).type).toBe(extra.type);
  }
});

it('rejects non-integer numeric fields, bool and negatives', () => {
  for (const value of ['4.5', '-1', 'x', 4.5, -1, true]) {
    expect(() => protocol.num(value, 'f')).toThrowError(protocol.RelayProtocolError);
  }
  expect(protocol.num('0', 'f')).toBe(0);
  expect(protocol.num('9007199254740991', 'f')).toBe(9007199254740991);
  // Beyond double precision a decimal string can't be represented exactly —
  // reject rather than silently round (Python int() never hits this).
  expect(() => protocol.num('1844674407370955161', 'f')).toThrowError(protocol.RelayProtocolError);
  expect(() => protocol.num('99999999999999999999', 'f')).toThrowError(protocol.RelayProtocolError);
});

it('rejects malformed frames with wire error codes', () => {
  const cases: [unknown, string][] = [
    [Buffer.from([1, 2]), 'RELAY_FRAME_TOO_LARGE'],
    ['not json', 'VALIDATION'],
    ['[1]', 'VALIDATION'],
    ['null', 'VALIDATION'],
    [{ type: 'WAT' }, 'RELAY_PROTOCOL_UNSUPPORTED'],
    [{ nope: 1 }, 'RELAY_PROTOCOL_UNSUPPORTED'],
    [{ type: 'OPEN', streamId: '1' }, 'VALIDATION'],
    [{ type: 'DATA', streamId: '1', direction: 'X', sequence: '1', offset: '0', bodyLength: '0', bytes: '' }, 'VALIDATION'],
    [{ type: 'DATA', streamId: '1', direction: 'PHONE_TO_PC', sequence: '1', offset: '0',
      bodyLength: '5', bytes: Buffer.from('abc').toString('base64') }, 'VALIDATION'],
    [{ type: 'DATA', streamId: '1', direction: 'PHONE_TO_PC', sequence: '1', offset: '0',
      bodyLength: String(protocol.FRAME_MAX + 1), bytes: 'AAAA' }, 'RELAY_FRAME_TOO_LARGE'],
    [{ type: 'DATA', streamId: '1', direction: 'PHONE_TO_PC', sequence: '1', offset: '0',
      bodyLength: '3', bytes: '!!!' }, 'VALIDATION'],
    [{ type: 'AUTH', ticket: 't', encryption: 'aes' }, 'RELAY_PROTOCOL_UNSUPPORTED'],
    [{ type: 'ERROR', code: 'X', retryable: 'yes' }, 'VALIDATION'],
    [{ type: 'WINDOW', streamId: '1', allowedReceiveBytes: 'x' }, 'VALIDATION'],
  ];
  for (const [input, code] of cases) {
    const raw = typeof input === 'string' || input instanceof Buffer ? input : JSON.stringify(input);
    try {
      protocol.validateFrame(protocol.decode(raw as string));
      expect.unreachable(`expected ${code}`);
    } catch (error) {
      expect(error).toBeInstanceOf(protocol.RelayProtocolError);
      expect((error as protocol.RelayProtocolError).code).toBe(code);
    }
  }
});

it('rejects a wire message beyond the frame bound before parsing', () => {
  const big = JSON.stringify({ type: 'PING', pad: 'x'.repeat(protocol.FRAME_WIRE_MAX) });
  expect(() => protocol.decode(big)).toThrowError(
    expect.objectContaining({ code: 'RELAY_FRAME_TOO_LARGE' }) as Error);
});

it('encode drops underscore-prefixed parse artifacts', () => {
  const parsed = frame({ type: 'DATA', streamId: '1', direction: 'PHONE_TO_PC',
    sequence: '1', offset: '0', bodyLength: '3', bytes: Buffer.from('abc').toString('base64') });
  const wire = JSON.parse(protocol.encode(parsed));
  expect(Object.keys(wire).some(k => k.startsWith('_'))).toBe(false);
  expect(wire.bytes).toBe(Buffer.from('abc').toString('base64'));
});

it('canonicalDigest is deterministic across key order', () => {
  const a = protocol.canonicalDigest({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } });
  const b = protocol.canonicalDigest({ a: { c: null, d: [3, { x: 2, y: 1 }] }, b: 1 });
  expect(a).toBe(b);
  expect(a).toMatch(/^[0-9a-f]{64}$/);
});

it('errorFrame and closeFrame carry code, bounded reason and retryability', () => {
  const err = protocol.errorFrame('X', 'r'.repeat(500), { retryable: true, streamId: 3, retryAfter: 5 });
  expect(err).toMatchObject({ type: 'ERROR', code: 'X', retryable: true, streamId: '3', retryAfterSeconds: '5' });
  expect(String(err.reason).length).toBe(200);
  const close = protocol.closeFrame('Y', 'bye', { retryable: true });
  expect(close).toMatchObject({ type: 'CLOSE', code: 'Y', retryable: true });
  expect(() => frame(err).type).not.toThrow();
});

it('dec emits decimal strings for wire integers', () => {
  expect(protocol.dec(65536)).toBe('65536');
  expect(protocol.dec(0)).toBe('0');
});
