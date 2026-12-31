/**
 * `service-relay-1` frame codec — TypeScript port of daily_relay/protocol.py
 * (design §12, contract `service-relay-1.frames.schema.json`).
 *
 * One JSON object per WS text message; `type` discriminates the frame.
 * Byte counts, sequence numbers and other integers are DECIMAL STRINGS on
 * the wire (§5.2); binary bodies ride base64 inside `DATA.bytes` — decoded
 * body ≤ 64 KiB per frame. This module performs no I/O.
 */
import { createHash } from 'node:crypto';

export const PROTOCOL = 'service-relay-1';

// Fixed upper bounds from the contract description.
export const FRAME_MAX = 65536;                 // decoded DATA body cap
export const AUTH_FRAME_MAX = 8192;
export const METADATA_MAX = 65536;
export const JSON_OP_BODY_MAX = 262144;
export const TEXT_RESULT_MAX = 1048576;
export const STREAM_BUFFER_MAX = 1048576;
export const SESSION_BUFFER_MAX = 2097152;
// Wire bound for a whole JSON frame: a 64 KiB body is ~87.4 KiB base64;
// anything beyond this can never be a legal frame.
export const FRAME_WIRE_MAX = Math.trunc(FRAME_MAX * 4 / 3) + 8192;

export const DIRECTIONS = ['PHONE_TO_PC', 'PC_TO_PHONE'] as const;
export const RECEIVE_STATUS = ['RECEIVED', 'DUPLICATE', 'REJECTED'] as const;
export const FRAME_TYPES = [
  'AUTH', 'AUTH_OK', 'OPEN', 'DATA', 'WINDOW', 'ACK', 'RESULT',
  'END', 'ERROR', 'CLOSE', 'PING', 'PONG', 'FILE_BIND',
] as const;

const REQUIRED: Record<string, readonly string[]> = {
  AUTH: ['ticket'],
  FILE_BIND: ['ticket'],
  AUTH_OK: ['sessionId', 'assignmentId', 'routeEpoch', 'expiresAt'],
  OPEN: ['streamId', 'serviceId', 'operation', 'requestKey'],
  DATA: ['streamId', 'direction', 'sequence', 'offset', 'bodyLength', 'bytes'],
  WINDOW: ['streamId', 'allowedReceiveBytes'],
  ACK: ['streamId', 'sequence', 'receiveStatus'],
  RESULT: ['streamId', 'requestKey', 'status'],
  END: ['streamId', 'status'],
  ERROR: ['code', 'retryable'],
  CLOSE: ['code', 'retryable'],
  PING: [],
  PONG: [],
};

/** Frame contract violation — the connection/stream must be closed rather
 *  than drained indefinitely (§9). Carries the wire error code. */
export class RelayProtocolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RelayProtocolError';
  }
}

export interface RelayFrame {
  [key: string]: unknown;
  _streamId?: number | string;
  _seq?: number;
  _sequence?: number;
  _offset?: number;
  _body?: Buffer;
  _allowed?: number;
  _declaredTotal?: number;
}

/** Parse a non-negative integer carried as decimal string (§5.2); plain
 *  numbers are accepted leniently on input. */
export function num(value: unknown, field: string): number {
  if (typeof value === 'boolean') {
    throw new RelayProtocolError('VALIDATION', `${field} 不是非负整数`);
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new RelayProtocolError('VALIDATION', `${field} 不是非负整数`);
}

/** Stream ids are decimal strings; phone clients allocate them from a random
 *  62-bit space which exceeds the JS safe-integer range (§5.2 allows it).
 *  They are identity tokens, never arithmetic operands — preserve the exact
 *  lexical form instead of forcing a lossy Number. */
export function streamIdNum(value: unknown): number | string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return value;
  }
  throw new RelayProtocolError('VALIDATION', `streamId 不是非负整数`);
}

export const dec = (n: number): string => String(Math.trunc(n));

export const b64enc = (body: Uint8Array): string => Buffer.from(body).toString('base64');

export function b64dec(text: unknown, field = 'bytes'): Buffer {
  if (typeof text !== 'string') {
    throw new RelayProtocolError('VALIDATION', `${field} 不是有效 base64`);
  }
  const body = Buffer.from(text, 'base64');
  // Round-trip check: Buffer.from silently ignores invalid characters,
  // unlike base64.b64decode(validate=True).
  if (body.toString('base64') !== text) {
    throw new RelayProtocolError('VALIDATION', `${field} 不是有效 base64`);
  }
  return body;
}

/** Deterministic sha256 over compact sorted-key JSON — used for body
 *  digests, report digests and dedupe keys. */
export function canonicalDigest(obj: unknown): string {
  const raw = JSON.stringify(sortKeys(obj));
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
};

/** Serialize a frame for the wire. `_`-prefixed keys are internal parse
 *  artifacts (`_body` bytes, `_seq` ints) — re-encoding a validated frame
 *  must drop them or JSON.stringify dies on the Buffer. */
export function encode(frame: RelayFrame): string {
  const wire: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(frame)) {
    if (!key.startsWith('_')) wire[key] = value;
  }
  return JSON.stringify(wire);
}

/** Decode one WS text message into a frame.
 *
 * Bounded BEFORE JSON parse: over-limit messages are protocol errors,
 * never silently drained (§7 单帧层). Binary frames are not part of this
 * contract.
 */
export function decode(raw: string | Buffer, maxBytes = FRAME_WIRE_MAX): RelayFrame {
  if (typeof raw !== 'string') {
    throw new RelayProtocolError('RELAY_FRAME_TOO_LARGE', '二进制帧不属于本合同');
  }
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    throw new RelayProtocolError('RELAY_FRAME_TOO_LARGE', '帧超过有界大小');
  }
  let frame: unknown;
  try {
    frame = JSON.parse(raw);
  } catch {
    throw new RelayProtocolError('VALIDATION', '帧不是合法 JSON');
  }
  if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
    throw new RelayProtocolError('VALIDATION', '帧必须是 JSON 对象');
  }
  return frame as RelayFrame;
}

const checkFields = (frame: RelayFrame, ftype: string): void => {
  for (const field of REQUIRED[ftype] ?? []) {
    if (frame[field] === undefined || frame[field] === null) {
      throw new RelayProtocolError('VALIDATION', `${ftype} 缺少字段 ${field}`);
    }
  }
};

/** Validate one decoded frame against the per-type rules.
 *
 * Unknown types are rejected outright; DATA additionally verifies the
 * base64 body decodes, that the decoded length matches `bodyLength` and
 * stays within the frame cap. Returns the frame for chaining.
 */
export function validateFrame(frame: RelayFrame, frameMax = FRAME_MAX): RelayFrame {
  const ftype = frame.type;
  if (typeof ftype !== 'string' || !(FRAME_TYPES as readonly string[]).includes(ftype)) {
    throw new RelayProtocolError('RELAY_PROTOCOL_UNSUPPORTED', `未知帧类型: ${String(ftype)}`);
  }
  checkFields(frame, ftype);
  if ('streamId' in frame) {
    // decimalString on every frame kind that carries it (§5.2) — a
    // malformed id is a protocol violation, not an unknown stream.
    frame._streamId = streamIdNum(frame.streamId);
  }
  if (ftype === 'DATA') {
    if (!((DIRECTIONS as readonly string[]).includes(frame.direction as string))) {
      throw new RelayProtocolError('VALIDATION', 'DATA direction 无效');
    }
    const seq = num(frame.sequence, 'sequence');
    const offset = num(frame.offset, 'offset');
    const declared = num(frame.bodyLength, 'bodyLength');
    if (declared > frameMax) {
      throw new RelayProtocolError('RELAY_FRAME_TOO_LARGE', 'DATA body 超过单帧上限');
    }
    const body = b64dec(frame.bytes);
    if (body.length !== declared) {
      throw new RelayProtocolError('VALIDATION', 'bodyLength 与实际解码长度不一致');
    }
    if (body.length > frameMax) {
      throw new RelayProtocolError('RELAY_FRAME_TOO_LARGE', 'DATA body 超过单帧上限');
    }
    frame._seq = seq;
    frame._offset = offset;
    frame._body = body;
  } else if (ftype === 'WINDOW') {
    frame._allowed = num(frame.allowedReceiveBytes, 'allowedReceiveBytes');
  } else if (ftype === 'OPEN' || ftype === 'ACK' || ftype === 'RESULT' || ftype === 'END') {
    if ('streamId' in frame) frame._streamId = streamIdNum(frame.streamId);
    if ('sequence' in frame) frame._sequence = num(frame.sequence, 'sequence');
    if (ftype === 'OPEN' && frame.declaredTotalLength !== undefined && frame.declaredTotalLength !== null) {
      frame._declaredTotal = num(frame.declaredTotalLength, 'declaredTotalLength');
    }
  } else if (ftype === 'AUTH') {
    if (typeof frame.ticket !== 'string' || frame.ticket.length === 0) {
      throw new RelayProtocolError('VALIDATION', 'AUTH 缺少 ticket');
    }
    // Reserved negotiation slot: only "none" exists in this version;
    // anything else means the peer speaks a different contract.
    if ((frame.encryption ?? 'none') !== 'none') {
      throw new RelayProtocolError('RELAY_PROTOCOL_UNSUPPORTED', '不支持的内容加密模式');
    }
  } else if (ftype === 'ERROR' || ftype === 'CLOSE') {
    if (typeof frame.retryable !== 'boolean') {
      throw new RelayProtocolError('VALIDATION', 'retryable 必须是布尔值');
    }
  }
  return frame;
}

export function errorFrame(code: string, message: string, opts: {
  retryable?: boolean;
  streamId?: number | string;
  retryAfter?: number;
} = {}): RelayFrame {
  const frame: RelayFrame = {
    type: 'ERROR', code, retryable: opts.retryable === true,
    reason: String(message).slice(0, 200),
  };
  if (opts.streamId !== undefined) {
    frame.streamId = typeof opts.streamId === 'number' ? dec(opts.streamId) : String(opts.streamId);
  }
  if (opts.retryAfter !== undefined) frame.retryAfterSeconds = dec(opts.retryAfter);
  return frame;
}

export function closeFrame(code: string, message: string, opts: { retryable?: boolean } = {}): RelayFrame {
  return {
    type: 'CLOSE', code, retryable: opts.retryable === true,
    reason: String(message).slice(0, 200),
  };
}
