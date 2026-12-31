/**
 * Bounded pac-relay/1 transport to one certificate-pinned local PAC —
 * TypeScript port of daily_relay/pac_target.py.
 *
 * The relay never owns an ACS/Worker credential. The originating phone's
 * PAC bearer, body and original request key reach the existing
 * /personal/v1 authorization boundary unchanged. No caller may choose a
 * target origin, headers, redirects or an owner/API route.
 */
import { createHash } from 'node:crypto';
import * as https from 'node:https';
import { isRecord } from './protocol.js';
import { bridgeFiles } from './file-socket.js';

export const PAC_SCHEMA = 'pac-relay/1';
export const PAC_OPERATIONS = new Set(['pac.read', 'pac.write']);
export const MAX_ENVELOPE_BYTES = 20 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_JSON_RESPONSE_BYTES = 1024 * 1024;
// The legacy unpaged host view can exceed 1 MiB. Keep paged reads
// and all other JSON routes under the ordinary transport bound.
const responseLimit = (method: string, path: string, type: string): number =>
  type === 'image/png' || type === 'image/jpeg' ||
  (method === 'GET' && path === '/personal/v1/host' && type === 'application/json')
    ? MAX_RESPONSE_BYTES : MAX_JSON_RESPONSE_BYTES;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

/** Raised by execute() for envelope/parameter violations — the connector
 *  maps it to a VALIDATION error frame carrying the message verbatim. */
export class TargetValidationError extends Error {
  constructor(code: string) {
    super(code);
    this.name = 'TargetValidationError';
  }
}

export interface TargetResult {
  body: Buffer;
  chunked: boolean;
  status: string;
  receipt: { receiptId: string; requestKey: string; status: string; httpStatus?: number };
}

/** Duck-typed connector target — the interface relay-connector consumes;
 *  future targets (worker-local /local/v1 ops) implement the same shape. */
export interface ConnectorTarget {
  files?(node: string, ticket: string, done: () => void): () => void;
  readonly OPERATIONS: ReadonlySet<string>;
  readonly chunkSize: number;
  readonly chunkDelayMs: number;
  manifest(serviceId: string): Record<string, string[]>;
  execute(operation: string, requestKey: string, body: Buffer): Promise<TargetResult>;
}

export interface PacTrust {
  baseUrl: string;
  certificatePem: string;
  certificateSha256: string;
  personalHostId: string;
  storeId: string;
}

type Opener = (method: string, path: string, headers: Record<string, string>,
  payload: Buffer | undefined) => Promise<{ status: number; contentType: string; body: Buffer }>;

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

const derOfPem = (pem: string): Buffer => {
  const body = pem.replace(/-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----|\s+/g, '');
  return Buffer.from(body, 'base64');
};

/** urlsplit().path equivalent — strips ?query and #fragment without
 *  resolving anything (URL() would canonicalize dot segments). */
const splitPath = (path: string): { path: string; hasFragment: boolean; schemeNetloc: boolean } => {
  let rest = path;
  let hasFragment = false;
  const hash = rest.indexOf('#');
  if (hash >= 0) { hasFragment = true; rest = rest.slice(0, hash); }
  const query = rest.indexOf('?');
  if (query >= 0) rest = rest.slice(0, query);
  // RFC 3986 scheme = ALPHA *( ALPHA / DIGIT / "+" / "-" / "." ) ":";
  // "//x" carries an authority (netloc) — both mean this is not a pure path.
  const schemeNetloc = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(rest) || rest.startsWith('//');
  return { path: rest, hasFragment, schemeNetloc };
};

export class PacTarget implements ConnectorTarget {
  readonly OPERATIONS = PAC_OPERATIONS;
  readonly chunkSize = 16384;
  readonly chunkDelayMs = 0;

  private readonly pin: string;
  private readonly personalHostId: string;
  private readonly storeId: string;
  private readonly timeoutMs: number;
  private readonly origin: { hostname: string; port: number };
  private readonly certificatePem: string;
  private readonly agent: https.Agent;
  private readonly open: Opener;

  constructor(trust: PacTrust, opts: { timeoutMs?: number; opener?: Opener } = {}) {
    const origin = new URL(trust.baseUrl);
    if (origin.protocol !== 'https:' || !LOOPBACK.has(origin.hostname)
        || origin.username || origin.password || origin.search || origin.hash
        || (origin.pathname !== '' && origin.pathname !== '/')) {
      throw new Error('PAC requires a fixed HTTPS loopback origin');
    }
    if (!/^[0-9a-f]{64}$/.test(trust.certificateSha256)) {
      throw new Error('PAC certificate pin required');
    }
    const der = derOfPem(trust.certificatePem);
    if (createHash('sha256').update(der).digest('hex') !== trust.certificateSha256) {
      throw new Error('PAC certificate does not match pin');
    }
    if (!trust.personalHostId || !trust.storeId) {
      throw new Error('PAC host and store identity required');
    }
    this.pin = trust.certificateSha256;
    this.personalHostId = trust.personalHostId;
    this.storeId = trust.storeId;
    this.timeoutMs = opts.timeoutMs ?? 45_000;
    this.certificatePem = trust.certificatePem;
    this.origin = { hostname: origin.hostname, port: origin.port === '' ? 443 : Number(origin.port) };
    // Every request must see the leaf cert: a resumed TLS session skips the
    // certificate flight, getPeerCertificate() returns {} and the pin check
    // would fail closed. maxCachedSessions:0 forces a full handshake.
    this.agent = new https.Agent({ maxCachedSessions: 0 });
    this.open = opts.opener ?? ((method, path, headers, payload) => this.http(method, path, headers, payload));
  }

  files(node: string, ticket: string, done: () => void) {
    return bridgeFiles(node, ticket, this.origin, this.certificatePem, this.pin, done);
  }

  manifest(serviceId: string): Record<string, string[]> {
    return { [serviceId]: [...this.OPERATIONS].sort() };
  }

  private http(method: string, path: string, headers: Record<string, string>,
      payload: Buffer | undefined): Promise<{ status: number; contentType: string; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const request = https.request({
        hostname: this.origin.hostname, port: this.origin.port,
        method, path, headers,
        agent: this.agent,
        ca: this.certificatePem,
        // The fixed loopback socket differs from the invite's LAN hostname.
        // Exact DER pinning below is the identity check; chain validation
        // against the pinned certificate as CA stays on.
        checkServerIdentity: () => undefined,
        timeout: this.timeoutMs,
      });
      request.on('response', (response) => {
        const socket = response.socket as import('node:tls').TLSSocket;
        const peer = socket.getPeerCertificate(true);
        const der = peer && (peer.raw as Buffer | undefined);
        if (!der || createHash('sha256').update(der).digest('hex') !== this.pin) {
          console.log(JSON.stringify({
            listener: 'pac-target', event: 'pin_mismatch', method, path,
            presented: der ? createHash('sha256').update(der).digest('hex') : null,
            pin: this.pin, remote: `${socket.remoteAddress}:${socket.remotePort}`,
          }));
          request.destroy(new Error('TLS_TRUST_FAILED'));
          return;
        }
        const contentType = (response.headers['content-type'] ?? '').split(';')[0]!.toLowerCase();
        const limit = responseLimit(method, path, contentType);
        const chunks: Buffer[] = [];
        let size = 0;
        let over = false;
        response.on('data', (chunk: Buffer) => {
          if (over) return;
          size += chunk.length;
          if (size > limit) { over = true; chunks.length = 0; return; }
          chunks.push(chunk);
        });
        response.on('end', () => {
          if (over) {
            resolve({ status: 502, contentType: 'application/json',
              body: Buffer.from('{"code":"RESPONSE_TOO_LARGE"}', 'utf8') });
            return;
          }
          resolve({ status: response.statusCode ?? 0, contentType, body: Buffer.concat(chunks) });
        });
        response.on('error', () => request.destroy(new Error('CONNECTION_UNAVAILABLE')));
      });
      request.on('timeout', () => request.destroy(new Error('CONNECTION_UNAVAILABLE')));
      request.on('error', (error) => reject(error));
      if (payload !== undefined) request.write(payload);
      request.end();
    });
  }

  async execute(operation: string, requestKey: string, body: Buffer): Promise<TargetResult> {
    if (!this.OPERATIONS.has(operation) || body.length > MAX_ENVELOPE_BYTES) {
      throw new TargetValidationError('RELAY_OPERATION_FORBIDDEN');
    }
    if (typeof requestKey !== 'string' || !requestKey || requestKey.length > 8192) {
      throw new TargetValidationError('INVALID_REQUEST');
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(body.toString('utf8'));
    } catch {
      throw new TargetValidationError('INVALID_REQUEST');
    }
    if (!isRecord(envelope) || Object.keys(envelope).some(key => ![
        'schemaVersion', 'method', 'path', 'bearer', 'key', 'body',
        'certificateSha256', 'personalHostId', 'storeId'].includes(key))) {
      throw new TargetValidationError('INVALID_REQUEST');
    }
    if (envelope.schemaVersion !== PAC_SCHEMA
        || envelope.certificateSha256 !== this.pin
        || envelope.personalHostId !== this.personalHostId
        || envelope.storeId !== this.storeId) {
      throw new TargetValidationError('PAC_RELAY_BINDING_MISMATCH');
    }
    const method = envelope.method;
    if (method !== 'GET' && method !== 'POST' && method !== 'PUT' && method !== 'DELETE') {
      throw new TargetValidationError('OPERATION_NOT_ALLOWED');
    }
    // The only read-only POST on this transport has its own one-use proof.
    const query = method === 'POST' && envelope.path === '/personal/v1/link-query';
    if (operation !== (method === 'GET' || query ? 'pac.read' : 'pac.write')) {
      throw new TargetValidationError('RELAY_OPERATION_FORBIDDEN');
    }
    const path = envelope.path;
    if (typeof path !== 'string' || path.length > 16384 || /[\r\n\\]/.test(path)) {
      throw new TargetValidationError('INVALID_REQUEST');
    }
    const parsed = splitPath(path);
    let decodedPath: string;
    try {
      // unquote(strict): UTF-8 encode the raw path, decode %XX at byte
      // level, then strict-decode UTF-8 — bare surrogates and invalid
      // sequences raise, mapping to OPERATION_NOT_ALLOWED.
      const raw = Buffer.from(parsed.path, 'utf8');
      const bytes: number[] = [];
      for (let i = 0; i < raw.length; i++) {
        if (raw[i] === 0x25 && i + 2 < raw.length) {
          const hex = raw.toString('latin1', i + 1, i + 3);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) { bytes.push(parseInt(hex, 16)); i += 2; continue; }
        }
        bytes.push(raw[i]!);
      }
      decodedPath = strictUtf8.decode(Buffer.from(bytes));
    } catch {
      throw new TargetValidationError('OPERATION_NOT_ALLOWED');
    }
    if (parsed.schemeNetloc || parsed.hasFragment
        || !parsed.path.startsWith('/personal/v1/')
        || /%(?![0-9a-fA-F]{2})/.test(parsed.path)
        || ['%', '\\', '?', '#', '//'].some(x => decodedPath.includes(x))
        || count(decodedPath, '/') !== count(parsed.path, '/')
        || decodedPath.split('/').some(x => x === '.' || x === '..')
        || [...decodedPath].some(c => { const n = c.codePointAt(0)!; return n < 32 || n === 127; })) {
      throw new TargetValidationError('OPERATION_NOT_ALLOWED');
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    for (const [field, header] of [['bearer', 'Authorization'], ['key', 'Idempotency-Key']] as const) {
      const value = envelope[field];
      if (value !== undefined && value !== null) {
        if (typeof value !== 'string' || !value || value.length > 8192 || /[\r\n]/.test(value)) {
          throw new TargetValidationError('INVALID_REQUEST');
        }
        headers[header] = field === 'bearer' ? 'Bearer ' + value : value;
      }
    }
    if (envelope.key !== undefined && envelope.key !== null && envelope.key !== requestKey) {
      throw new TargetValidationError('IDEMPOTENCY_CONFLICT');
    }
    const value = envelope.body;
    if (value !== undefined && value !== null && !isRecord(value)) {
      throw new TargetValidationError('INVALID_REQUEST');
    }
    let payload: Buffer | undefined;
    if (value !== undefined && value !== null) {
      if (path === '/personal/v1/transcriptions' && method === 'POST') {
        const boundary = 'pac' + createHash('sha256').update(requestKey, 'utf8').digest('hex').slice(0, 32);
        let audio: Buffer, metadata: Buffer;
        try {
          audio = Buffer.from(String((value as Record<string, unknown>).audioBase64), 'base64');
          metadata = Buffer.from(JSON.stringify((value as Record<string, unknown>).metadata), 'utf8');
          if (audio.toString('base64') !== (value as Record<string, unknown>).audioBase64) throw Error();
        } catch {
          throw new TargetValidationError('INVALID_REQUEST');
        }
        headers['Content-Type'] = 'multipart/form-data; boundary=' + boundary;
        payload = Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n`, 'utf8'),
          metadata,
          Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`, 'utf8'),
          audio,
          Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
        ]);
      } else {
        payload = Buffer.from(JSON.stringify(value), 'utf8');
        headers['Content-Type'] = 'application/json';
      }
      // http.client sets this implicitly; without it Node falls back to
      // chunked transfer encoding the loopback need not accept.
      headers['Content-Length'] = String(payload.length);
    }
    let status: number, contentType: string, response: Buffer;
    try {
      const reply = await this.open(method, path, headers, payload);
      status = reply.status; contentType = reply.contentType; response = reply.body;
      const limit = responseLimit(method, path, contentType);
      if (response.length > limit) {
        status = 502; contentType = 'application/json';
        response = Buffer.from('{"code":"RESPONSE_TOO_LARGE"}', 'utf8');
      }
    } catch (error) {
      const tls = error instanceof Error && (error.message === 'TLS_TRUST_FAILED'
        || /^(UNABLE_TO_|CERT_|DEPTH_|SELF_SIGNED|ERR_TLS)/.test((error as NodeJS.ErrnoException).code ?? ''));
      if (tls || error instanceof Error) {
        console.log(JSON.stringify({
          listener: 'pac-target', event: 'open_error', method, path, tls,
          message: error instanceof Error ? error.message : String(error),
          code: (error as NodeJS.ErrnoException)?.code ?? null,
        }));
      }
      if (tls) {
        status = 502; contentType = 'application/json';
        response = Buffer.from('{"code":"TLS_TRUST_FAILED"}', 'utf8');
      } else {
        // A write may have reached PAC. Never retry here: the phone must
        // use its existing original-key recovery, including after
        // reconnect.
        status = 503; contentType = 'application/json';
        response = Buffer.from('{"code":"CONNECTION_UNAVAILABLE"}', 'utf8');
      }
    }
    const wire = Buffer.from(JSON.stringify({
      schemaVersion: PAC_SCHEMA, status,
      contentType, bodyBase64: response.toString('base64'),
    }), 'utf8');
    return { body: wire, chunked: false, status: 'completed',
      receipt: { receiptId: 'pac-' + requestKey, requestKey, status: 'completed' } };
  }
}

const count = (text: string, needle: string): number => text.split(needle).length - 1;
