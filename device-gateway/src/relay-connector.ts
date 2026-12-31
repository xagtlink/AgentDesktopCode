/**
 * PAC connector over the existing authenticated, metered relay protocol —
 * TypeScript port of daily_relay/fixture_connector.py (stream loop),
 * pac_connector.py (bounds, watchdog, execution detachment) and
 * wsclient.py (`service-relay-1` subprotocol).
 *
 * The caller supplies a fresh short-ticket provider backed by its member
 * device session. Credentials/configuration are never persisted here.
 * Reconnection renews transport authorization; it never replays an
 * OPEN/body.
 */
import { createHash, randomBytes } from 'node:crypto';
import { GatewayError } from './protocol.js';
import { FILE_PROTOCOL } from './file-session.js';
import * as protocol from './relay-protocol.js';
import type { RelayFrame } from './relay-protocol.js';
import { MAX_ENVELOPE_BYTES, type ConnectorTarget } from './pac-target.js';

// The relay can expire a session without closing the socket; TCP-level
// keepalive then leaves a zombie that blackholes every OPEN frame while
// the phone's exchanges hang until their own deadline. Any inbound frame
// proves liveness, so idle beyond this window gets one PING probe before
// we treat the session as dead and let maintainConnector rebuild it.
const WATCHDOG_IDLE_MS = 90_000;
const WATCHDOG_PROBE_MS = 15_000;
const WATCHDOG_PROBE_ATTEMPTS = 3;
const KEEPALIVE_MS = 25_000;

const WINDOW_GRANT = 65536;
// A 256 KiB material chunk plus base64 and its PAC envelope fits in one
// grant. DATA frame limits, admission and aggregate reservations stay fixed.
const WRITE_WINDOW = 384 * 1024;
const STREAM_CREDIT_MAX = 1_048_576;
// A Mac shares one connector between phones. Each phone has two lanes
// (e.g. transcript refresh and approval). Keep the original aggregate
// request budget even when both phones are active.
const MAX_STREAMS = 4;
const MAX_PENDING_BODY_BYTES = 2 * MAX_ENVELOPE_BYTES;
const CREDIT_WAIT_MS = 60_000;

/** Minimal ws seam — the connected socket; `next()` yields each inbound
 *  text message and resolves undefined once the channel is closed. The
 *  default implementation wraps the built-in undici WebSocket. */
export interface RelaySocket {
  send(text: string): void;
  close(): void;
  next(): Promise<string | undefined>;
}

export type RelaySocketFactory = (url: string) => Promise<RelaySocket>;

/** Default `service-relay-1` wss connect over Node's built-in WebSocket. */
export const webSocketFactory: RelaySocketFactory = (url) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url, protocol.PROTOCOL);
  const pending: string[] = [];
  const waiters: ((value: string | undefined) => void)[] = [];
  let opened = false;
  let closed = false;
  const handshake = setTimeout(() => {
    if (!opened) {
      closed = true;
      try { ws.close(); } catch { /* pending upgrade */ }
      reject(new Error('relay handshake timeout'));
    }
  }, 10_000);
  const deliver = (value: string | undefined) => {
    const waiter = waiters.shift();
    if (waiter) waiter(value);
    else if (value !== undefined) pending.push(value);
  };
  ws.onopen = () => {
    clearTimeout(handshake);
    if (closed) { try { ws.close(); } catch { /* timed out */ } return; }
    opened = true;
    resolve({
      send: (text) => ws.send(text),
      // The close handshake can linger forever on a dead peer — mark the
      // channel ended and wake a parked next() so the loop unwinds; the
      // underlying socket finishes on its own clock.
      close: () => {
        closed = true;
        try { ws.close(); } catch { /* already closing */ }
        deliver(undefined);
      },
      next: () => new Promise<string | undefined>((resolveNext) => {
        const queued = pending.shift();
        if (queued !== undefined) { resolveNext(queued); return; }
        if (closed) { resolveNext(undefined); return; }
        waiters.push(resolveNext);
      }),
    });
  };
  ws.onmessage = (event) => {
    if (typeof event.data === 'string') {
      deliver(event.data);
    } else {
      // Binary frames violate the contract — the connection is closed
      // rather than drained (§7).
      try { ws.close(); } catch { /* already closing */ }
      deliver(undefined);
    }
  };
  ws.onerror = () => { /* close follows; errors carry no detail anyway */ };
  ws.onclose = () => {
    clearTimeout(handshake);
    closed = true;
    if (!opened) reject(new Error('relay connection failed'));
    deliver(undefined);
  };
});

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class ConnectorStream {
  readonly streamId: string;
  readonly serviceId: string;
  readonly operation: string;
  readonly requestKey: string;
  readonly bodyDigest?: string;
  readonly declared: number;
  granted = 0;
  seen = 0;
  readonly hasher = createHash('sha256');
  bodyParts: Buffer[] = [];
  expectedSeq = 1;
  readonly dedupe = new Map<number, [number, string]>();
  sendSeq = 0;
  sendOffset = 0;
  closed = false;
  executing = false;
  credit = 0;
  creditWaiters: (() => void)[] = [];

  constructor(frame: RelayFrame) {
    this.streamId = String(frame.streamId);
    this.serviceId = String(frame.serviceId);
    this.operation = String(frame.operation);
    this.requestKey = String(frame.requestKey);
    const digest = frame.bodyDigest;
    this.bodyDigest = typeof digest === 'string' ? digest : undefined;
    this.declared = protocol.num(frame.declaredTotalLength ?? '0', 'declaredTotalLength');
  }

  grantCredit(allowed: number): void {
    this.credit = Math.min(this.credit + allowed, STREAM_CREDIT_MAX);
    this.wake();
  }

  wake(): void {
    const waiters = this.creditWaiters.splice(0);
    for (const wake of waiters) wake();
  }

  waitCredit(): Promise<void> {
    return new Promise((resolve) => this.creditWaiters.push(resolve));
  }
}

export async function measureRelayLatency(endpoint: string): Promise<number | null> {
  let socket: WebSocket | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) return null;
    socket = new WebSocket(`wss://${url.host}/relay/v1/sessions`, protocol.PROTOCOL);
    const relay = socket;
    return await new Promise<number | null>((resolve) => {
      const samples: number[] = [];
      let began = 0;
      const ping = () => {
        began = performance.now();
        relay.send(protocol.encode({ type: 'PING', pingId: String(samples.length) }));
      };
      timeout = setTimeout(() => resolve(null), 5_000);
      relay.addEventListener('open', ping, { once: true });
      relay.addEventListener('error', () => resolve(null), { once: true });
      relay.addEventListener('close', () => resolve(null), { once: true });
      relay.addEventListener('message', (event) => {
        try {
          if (typeof event.data !== 'string') { resolve(null); return; }
          const frame = protocol.validateFrame(protocol.decode(event.data));
          if (frame.type !== 'PONG' || frame.pingId !== String(samples.length)) { resolve(null); return; }
          samples.push(performance.now() - began);
          if (samples.length === 3) resolve(Math.round(samples.sort((a, b) => a - b)[1]));
          else ping();
        } catch {
          resolve(null);
        }
      });
    });
  } catch {
    return null;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    socket?.close();
  }
}

export interface PacConnectorConfig {
  nodeUrl: string;
  ticket: string;
  serviceId: string;
  target: ConnectorTarget;
  /** Test seam — defaults to the built-in wss client. */
  connect?: RelaySocketFactory;
  /** AUTH_OK wait bound — the python side relied on the websockets
   *  library's keepalive pings, which Node's undici socket lacks. */
  authTimeoutMs?: number;
  onAuthenticated?: (probe: () => Promise<number | null>) => void;
}

export class PacConnector {
  readonly errors: RelayFrame[] = [];
  authOk?: RelayFrame;
  private readonly streams = new Map<string, ConnectorStream>();
  private readonly files = new Set<() => void>();
  private readonly executions = new Set<Promise<void>>();
  private ws?: RelaySocket;
  private inbound = false;
  private inboundWaiters: (() => void)[] = [];
  private readonly watchdogStop = { stopped: false };

  constructor(private readonly cfg: PacConnectorConfig) {}

  private pendingProbe?: { pingId: string; finish: (ok: boolean) => void };
  private measurement?: Promise<number | null>;

  /** Only probe this authenticated socket. Concurrent phone reads share the
   * same operation, unrelated heartbeat replies must never satisfy it. */
  private measure(ws: RelaySocket): Promise<number | null> {
    if (this.measurement) return this.measurement;
    if (this.watchdogStop.stopped || !this.authOk) return Promise.resolve(null);
    this.measurement = new Promise<number | null>((resolve) => {
      const pingId = randomBytes(12).toString('hex');
      const finish = (rtt: number | null) => {
        clearTimeout(timer);
        this.pendingProbe = undefined;
        resolve(rtt);
      };
      const timer = setTimeout(() => finish(null), 4000);
      const start = performance.now();
      this.pendingProbe = { pingId, finish: ok => finish(ok ? Math.round(performance.now() - start) : null) };
      try { ws.send(protocol.encode({ type: 'PING', pingId })); }
      catch { finish(null); }
    }).finally(() => { this.measurement = undefined; });
    return this.measurement;
  }

  private markInbound(): void {
    this.inbound = true;
    const waiters = this.inboundWaiters.splice(0);
    for (const wake of waiters) wake();
  }

  private waitInbound(ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    });
    const heard = new Promise<true>((resolve) => {
      if (this.inbound) { resolve(true); return; }
      this.inboundWaiters.push(() => resolve(true));
    });
    return Promise.race([heard, timeout]).then((value) => {
      if (timer !== undefined) clearTimeout(timer);
      return value;
    });
  }

  async run(): Promise<void> {
    const connect = this.cfg.connect ?? webSocketFactory;
    const manifest = this.cfg.target.manifest(this.cfg.serviceId);
    try {
      this.ws = await connect(this.cfg.nodeUrl);
      const ws = this.ws;
      ws.send(protocol.encode({
        type: 'AUTH', ticket: this.cfg.ticket,
        metadata: { servicesManifest: manifest, ...(this.cfg.target.files ? {fileProtocol: FILE_PROTOCOL} : {}) },
      }));
      const raw = await Promise.race([
        ws.next(),
        delay(this.cfg.authTimeoutMs ?? 30_000).then(() => {
          throw new Error('connector auth failed: AUTH_OK wait expired');
        }),
      ]);
      if (raw === undefined) throw new Error('connector auth failed: channel closed');
      const frame = protocol.validateFrame(protocol.decode(raw));
      if (frame.type !== 'AUTH_OK') {
        throw new Error(`connector auth failed: ${String(frame.type)}`);
      }
      this.authOk = frame;
      this.cfg.onAuthenticated?.(() => this.measure(ws));
      await this.loop(ws);
    } finally {
      this.watchdogStop.stopped = true;
      for (const close of this.files) close();
      // Release anything parked on stream credit so executions unwind
      // instead of hanging the session teardown.
      for (const st of this.streams.values()) {
        st.closed = true;
        st.wake();
      }
      this.streams.clear();
      this.markInbound();
      await Promise.allSettled([...this.executions]);
    }
  }

  stop(): void {
    this.watchdogStop.stopped = true;
    for (const st of this.streams.values()) {
      st.closed = true;
      st.wake();
    }
    this.ws?.close();
  }

  // ---------------- main loop ----------------

  private async loop(ws: RelaySocket): Promise<void> {
    const watchdog = this.sessionWatchdog(ws);
    // Carrier NATs reclaim silent TCP flows around 60-120s — inside the
    // watchdog's idle window, so a quiet lane dies before it is ever
    // probed. A cheap periodic PING keeps the NAT binding hot.
    const keepalive = setInterval(() => {
      try {
        ws.send(protocol.encode({ type: 'PING', pingId: randomBytes(4).toString('hex') }));
      } catch { /* a dead write is the watchdog's call, not ours */ }
    }, KEEPALIVE_MS);
    try {
      for (;;) {
        const raw = await ws.next();
        if (raw === undefined) return; // node closed the channel — a normal end
        this.markInbound();
        const frame = protocol.validateFrame(protocol.decode(raw));
        const kind = frame.type;
        if (kind === 'FILE_BIND') {
          if (this.cfg.target.files && typeof frame.ticket === 'string' &&
              /^[A-Za-z0-9_-]{43}$/.test(frame.ticket) && this.files.size < 16) {
            const close = this.cfg.target.files(this.cfg.nodeUrl, frame.ticket, () => this.files.delete(close));
            this.files.add(close);
          }
        } else if (kind === 'OPEN') {
          await this.onOpen(ws, frame);
        } else if (kind === 'DATA') {
          await this.onData(ws, frame);
        } else if (kind === 'WINDOW') {
          const st = this.streams.get(String(frame.streamId));
          if (st) st.grantCredit(frame._allowed ?? 0);
        } else if (kind === 'ERROR') {
          this.errors.push(frame);
          const st = this.streams.get(String(frame.streamId ?? ''));
          if (st) {
            st.closed = true;
            st.wake();
            this.streams.delete(st.streamId);
          }
        } else if (kind === 'CLOSE') {
          return;
        } else if (kind === 'PONG') {
          const probe = this.pendingProbe;
          if (probe && frame.pingId === probe.pingId) probe.finish(true);
        } else if (kind === 'PING') {
          ws.send(protocol.encode({ type: 'PONG', pingId: frame.pingId }));
        }
      }
    } finally {
      clearInterval(keepalive);
      this.pendingProbe?.finish(false);
      this.watchdogStop.stopped = true;
      this.markInbound();
      await watchdog;
    }
  }

  private async sessionWatchdog(ws: RelaySocket): Promise<void> {
    // Idle window elapsed → probe once; still silent → close so
    // maintainConnector rebuilds with a fresh ticket. In-flight streams
    // are bounded by their own deadlines and are recoverable by original
    // key, so a silent session is never worth keeping.
    while (!this.watchdogStop.stopped) {
      this.inbound = false;
      if (await this.waitInbound(WATCHDOG_IDLE_MS)) continue;
      if (this.watchdogStop.stopped) return;
      // Proxied lanes (system VPN/TUN detours) drop or delay single
      // frames — give the probe a few shots before declaring the
      // session dead, or an idle lane rebuilds every couple of minutes.
      let alive = false;
      for (let probe = 0; probe < WATCHDOG_PROBE_ATTEMPTS && !alive; probe++) {
        if (this.watchdogStop.stopped) return;
        this.inbound = false;
        try {
          ws.send(protocol.encode({ type: 'PING', pingId: randomBytes(4).toString('hex') }));
        } catch { /* a dead write is decided by the probe window below */ }
        alive = await this.waitInbound(WATCHDOG_PROBE_MS);
      }
      if (alive) continue;
      if (this.watchdogStop.stopped) return;
      // Session silent beyond the probe window — reconnect.
      try { ws.close(); } catch { /* best effort */ }
      return;
    }
  }

  private async onOpen(ws: RelaySocket, frame: RelayFrame): Promise<void> {
    // Stream admission and envelope size are different verdicts: a full
    // box answers CAPACITY_EXHAUSTED (busy, retry later) — only an
    // over-sized declared request is FRAME_TOO_LARGE.
    const st = new ConnectorStream(frame);
    if (st.declared > MAX_ENVELOPE_BYTES) {
      ws.send(protocol.encode(protocol.errorFrame(
        'RELAY_FRAME_TOO_LARGE', 'PAC request exceeds connector bound',
        { streamId: st.streamId })));
      return;
    }
    let reserved = st.declared;
    for (const active of this.streams.values()) reserved += active.declared;
    if (this.streams.size >= MAX_STREAMS || reserved > MAX_PENDING_BODY_BYTES) {
      ws.send(protocol.encode(protocol.errorFrame(
        'RELAY_CAPACITY_EXHAUSTED', 'connector stream bound reached',
        { streamId: st.streamId })));
      return;
    }
    this.streams.set(st.streamId, st);
    // Only expand admitted writes. Keep the small-request handshake intact.
    st.granted = st.operation === 'pac.write' && st.declared > WINDOW_GRANT
      ? Math.min(WRITE_WINDOW, st.declared) : WINDOW_GRANT;
    ws.send(protocol.encode({
      type: 'WINDOW', streamId: st.streamId,
      allowedReceiveBytes: protocol.dec(st.granted),
    }));
    if (st.declared === 0) this.execute(ws, st);
  }

  private async onData(ws: RelaySocket, frame: RelayFrame): Promise<void> {
    const sid = String(frame.streamId);
    const st = this.streams.get(sid);
    const body = frame._body!;
    const seq = frame._seq!;
    if (st === undefined || st.closed) {
      ws.send(protocol.encode({
        type: 'ACK', streamId: sid, sequence: protocol.dec(seq),
        receiveStatus: 'REJECTED',
      }));
      return;
    }
    const digest = createHash('sha256').update(body).digest('hex');
    if (seq < st.expectedSeq) {
      const seen = st.dedupe.get(seq);
      if (seen !== undefined && seen[0] === frame._offset && seen[1] === digest) {
        // Same seq+offset+digest → transport ACK only (§12).
        ws.send(protocol.encode({
          type: 'ACK', streamId: sid, sequence: protocol.dec(seq),
          receiveStatus: 'DUPLICATE',
        }));
        return;
      }
      await this.failStream(ws, st, 'RELAY_PROTOCOL', '同序号不同内容');
      return;
    }
    if (seq > st.expectedSeq) {
      await this.failStream(ws, st, 'RELAY_PROTOCOL', 'DATA 序号跳变');
      return;
    }
    st.expectedSeq = seq + 1;
    st.dedupe.set(seq, [frame._offset!, digest]);
    st.seen += body.length;
    st.hasher.update(body);
    st.bodyParts.push(body);
    // Larger writes only need credit up to their declared envelope.
    const grant = st.operation === 'pac.write' && st.declared > WINDOW_GRANT
      ? Math.min(body.length, st.declared - st.granted) : body.length;
    if (grant > 0) {
      st.granted += grant;
      ws.send(protocol.encode({
        type: 'WINDOW', streamId: sid,
        allowedReceiveBytes: protocol.dec(grant),
      }));
    }
    ws.send(protocol.encode({
      type: 'ACK', streamId: sid, sequence: protocol.dec(seq),
      receiveStatus: 'RECEIVED',
    }));
    if (st.seen > st.declared) {
      await this.failStream(ws, st, 'RELAY_FRAME_TOO_LARGE', '请求体超过声明总长');
      return;
    }
    if (st.seen === st.declared) {
      if (st.bodyDigest !== undefined && st.hasher.digest('hex') !== st.bodyDigest) {
        await this.failStream(ws, st, 'RELAY_BODY_DIGEST_MISMATCH', '请求体摘要不一致');
        return;
      }
      this.execute(ws, st);
    }
  }

  private execute(ws: RelaySocket, st: ConnectorStream): void {
    // Keep receiving WINDOW/PING while HTTP or response flow control
    // waits. Detach the body once admitted and prohibit duplicate
    // execution.
    if (st.executing) return;
    st.executing = true;
    const task = this.runExecution(ws, st);
    this.executions.add(task);
    void task.finally(() => this.executions.delete(task));
  }

  private async runExecution(ws: RelaySocket, st: ConnectorStream): Promise<void> {
    try {
      await this.executeStream(ws, st);
    } catch {
      await this.failStream(ws, st, 'CONNECTION_UNAVAILABLE',
        'PAC response unavailable; recover by original key');
    } finally {
      this.streams.delete(st.streamId);
      st.bodyParts = [];
    }
  }

  private async executeStream(ws: RelaySocket, st: ConnectorStream): Promise<void> {
    const target = this.cfg.target;
    if (!target.OPERATIONS.has(st.operation)) {
      await this.failStream(ws, st, 'RELAY_OPERATION_FORBIDDEN', '操作不在白名单');
      return;
    }
    let out;
    try {
      out = await target.execute(st.operation, st.requestKey, Buffer.concat(st.bodyParts));
    } catch (error) {
      await this.failStream(ws, st, 'VALIDATION',
        error instanceof Error ? error.message : 'INVALID_REQUEST');
      return;
    }
    const body = out.body;
    for (let pos = 0; pos < body.length; pos += target.chunkSize) {
      const piece = body.subarray(pos, pos + target.chunkSize);
      if (out.chunked && target.chunkDelayMs) await delay(target.chunkDelayMs);
      await this.sendData(ws, st, piece);
    }
    const receipt = out.receipt;
    ws.send(protocol.encode({
      type: 'RESULT', streamId: st.streamId, requestKey: st.requestKey,
      receipt: String(receipt.receiptId ?? ''), status: String(receipt.status ?? 'completed'),
    }));
    ws.send(protocol.encode({
      type: 'END', streamId: st.streamId, requestKey: st.requestKey,
      receipt: String(receipt.receiptId ?? ''), status: String(out.status),
    }));
    st.closed = true;
  }

  private waitCredit(st: ConnectorStream): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), CREDIT_WAIT_MS);
    });
    return Promise.race([st.waitCredit().then(() => true as const), timeout])
      .then((value) => {
        if (timer !== undefined) clearTimeout(timer);
        return value;
      });
  }

  /** End-to-end window honour: never push past the phone's receive
   *  credit — wait for WINDOW top-ups instead of draining (§9). */
  private async sendData(ws: RelaySocket, st: ConnectorStream, body: Buffer): Promise<void> {
    for (;;) {
      if (st.closed) throw new Error('stream closed');
      if (body.length <= st.credit) break;
      const got = await this.waitCredit(st);
      if (!got) throw new Error('stream credit wait timeout');
    }
    st.credit -= body.length;
    st.sendSeq += 1;
    ws.send(protocol.encode({
      type: 'DATA', streamId: st.streamId, direction: 'PC_TO_PHONE',
      sequence: String(st.sendSeq), offset: String(st.sendOffset),
      bodyLength: String(body.length), bytes: protocol.b64enc(body),
    }));
    st.sendOffset += body.length;
  }

  private async failStream(ws: RelaySocket, st: ConnectorStream, code: string, reason: string): Promise<void> {
    st.closed = true;
    try {
      ws.send(protocol.encode(protocol.errorFrame(code, reason, { streamId: st.streamId })));
    } catch { /* best effort */ }
    st.wake();
    this.streams.delete(st.streamId);
  }
}

export interface MaintainOptions {
  target: ConnectorTarget;
  serviceId: () => string;
  ticketProvider: () => Promise<{ ticket: string; endpoint: string; nodeId?: string }>;
  onAuthenticated?: (nodeId: string | undefined, probe: () => Promise<number | null>) => void;
  onDisconnected?: () => void;
  stop: AbortSignal;
  /** Test seams. */
  connect?: RelaySocketFactory;
  sleep?: (ms: number) => Promise<void>;
  onError?: (error: unknown) => void;
  now?: () => number;
}

const abortable = (signal: AbortSignal, ms: number): Promise<void> => new Promise((resolve) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = () => {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener('abort', done);
    resolve();
  };
  if (signal.aborted) { done(); return; }
  timer = setTimeout(done, ms);
  signal.addEventListener('abort', done, { once: true });
});

/**
 * Run until stopped. Provider returns {ticket, endpoint} for the
 * connector role. Provider must obtain fresh member/device-bound
 * tickets, never cached ones. A stopped/lost connection drops streams,
 * requiring PAC original-key reads. Reconnect uses the §5.3 ladder:
 * 1s → 2s → … → 60s cap with jitter, reset after a healthy minute.
 */
/** Ticket-mint failures that mean the bound route is gone, not merely
 *  unreachable: retrying the same assignment can never succeed — the
 *  caller must re-run bind/prepareDevice for a fresh assignment. */
const STALE_ROUTE_CODES = new Set(['NOT_FOUND', 'RELAY_AGENT_OFFLINE', 'RELAY_NODE_UNAVAILABLE']);

export async function maintainConnector(opts: MaintainOptions): Promise<void> {
  const sleep = (ms: number) => opts.sleep ? opts.sleep(ms) : abortable(opts.stop, ms);
  let backoff = 1000;
  while (!opts.stop.aborted) {
    let connector: PacConnector | undefined;
    const started = (opts.now ?? Date.now)();
    try {
      const ticket = await opts.ticketProvider();
      if (opts.stop.aborted) return;
      const endpoint = new URL(ticket.endpoint);
      if ((endpoint.protocol !== 'https:' && endpoint.protocol !== 'wss:')
          || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        throw new Error('HTTPS_ORIGIN_REQUIRED');
      }
      const url = `wss://${endpoint.host}/relay/v1/connectors`;
      connector = new PacConnector({
        target: opts.target, serviceId: opts.serviceId(),
        ticket: ticket.ticket, nodeUrl: url,
        onAuthenticated: probe => opts.onAuthenticated?.(ticket.nodeId, probe),
        ...(opts.connect !== undefined ? { connect: opts.connect } : {}),
      });
      const abort = () => connector?.stop();
      opts.stop.addEventListener('abort', abort, { once: true });
      try {
        await connector.run();
      } finally {
        opts.stop.removeEventListener('abort', abort);
        opts.onDisconnected?.();
      }
    } catch (error) {
      if (opts.stop.aborted) return;
      // Deliberately omit exception text: auth failures may contain
      // tickets.
      opts.onError?.(error);
      // A dead route (deleted assignment, closed node-side, unbooted
      // pending node) never heals inside this loop — surface it so
      // the run loop re-prepares instead of retrying a stale id.
      if (error instanceof GatewayError && STALE_ROUTE_CODES.has(error.code)) throw error;
    }
    if (opts.stop.aborted) return;
    const healthy = (opts.now ?? Date.now)() - started >= 60_000;
    const wait = healthy ? 1000 : backoff;
    backoff = healthy ? 1000 : Math.min(backoff * 2, 60_000);
    await sleep(Math.trunc(wait * (0.75 + Math.random() * 0.5)));
  }
}
