/**
 * Built-in member relay connector (spec §10.1) — the in-process
 * replacement for the external daily_relay connector process
 * (pac_launcher.py `run()`). On a signed-in member session it proves the
 * Ed25519 device key (consent-registered relay service, no relay:manage),
 * takes an assignment and holds the `service-relay-1` wss lane against
 * the pinned loopback PAC ingress.
 */
import { randomBytes } from 'node:crypto';
import { GatewayError, isRecord } from './protocol.js';
import type { CloudMemberIdentity, MemberEnrollment, PacRelayDeclaration } from './member-enrollment.js';
import type { DeviceKeys } from './device-keys.js';
import { PacMemberBinding, type MemberRequest } from './pac-member.js';
import { PacTarget } from './pac-target.js';
import { maintainConnector, measureRelayLatency, type RelaySocketFactory } from './relay-connector.js';

type Json = Record<string, unknown>;
const API = '/api/daily/v1';

export type RelayPhase = 'connecting' | 'linked' | 'directory' | 'error';

export interface MemberRelayOptions {
  readonly member: MemberEnrollment;
  readonly deviceKeys: DeviceKeys;
  /** PAC trust — gateway config fields the phone already pins. */
  readonly trust: PacRelayDeclaration & { certificatePem: string };
  /** Loopback relay listener origin (`https://127.0.0.1:{relayPort}`). */
  readonly relayOrigin: string;
  /** Live dial candidates (Devices.dialOrigins) published to the member
   *  directory — free control plane; phones probe direct before the
   *  paid relay data plane. */
  readonly dialOrigins?: () => string[];
  /** Entitlementless directory poll cadence — re-proves and re-asks for
   *  an assignment so a later upgrade links without a restart. */
  readonly directoryPollMs?: number;
  readonly fetcher?: typeof fetch;
  /** Test seams. */
  readonly connect?: RelaySocketFactory;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onError?: (error: unknown) => void;
}

interface ActiveRelay {
  readonly generation: number;
  identity: CloudMemberIdentity;
  readonly abort: AbortController;
  route?: { serviceId: string; assignmentId: string; memberOrigin: string };
  binding?: PacMemberBinding;
  /** Dedup signature `serviceId|o1|o2…` of the last accepted origins push. */
  originsSignature?: string;
  /** Last data-plane endpoint the lane dialed (from the ticket response)
   *  — the host the direct-route fix pins. */
  lastEndpoint?: string;
  connectedNodeId?: string;
  dialingNodeId?: string;
  channel?: AbortController;
  checkingRoute?: boolean;
  nextRouteCheckAt?: number;
}

const identityKey = (s: CloudMemberIdentity): string =>
  JSON.stringify([s.origin, s.memberId, s.workspaceId, s.instanceId]);

/** Connection-admission errno set — undici wraps socket failures in
 *  TypeError('fetch failed') with the real error under `cause`. */
const CONNECT_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT',
  'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_CONNECT',
]);

/** True only for connection-admission failures (connect/lookup refused),
 *  never for certificate, TLS or read-phase errors — exported for tests. */
export function connectFailure(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  const cause = (error as { cause?: unknown }).cause;
  // A cause-less TypeError is not a network failure worth replaying.
  if (cause === undefined || cause === null) return false;
  const queue: unknown[] = [cause];
  const seen = new Set<unknown>();
  let connect = false;
  while (queue.length > 0) {
    const item = queue.shift();
    if (item === undefined || item === null || seen.has(item)) continue;
    seen.add(item);
    if (!(item instanceof Error)) continue;
    const code = (item as NodeJS.ErrnoException).code;
    if (code !== undefined) {
      // Certificate, TLS and read-phase failures stay terminal — a write
      // may have reached the server and is never replayed.
      if (!CONNECT_CODES.has(code)) return false;
      connect = true;
      continue;
    }
    if (item instanceof AggregateError) queue.push(...item.errors);
  }
  return connect;
}

/** Retry connection admission only, retaining the exact request and key.
 *  Read/write failures can have an unknown server outcome and are not
 *  replayed. Certificate validation, HTTP rejection and cancellation
 *  remain terminal — the pac_launcher `initial_connection_request`
 *  semantics. */
async function initialConnectionRequest<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= 5 || !connectFailure(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(2 ** attempt, 16) * 1000));
    }
  }
}

export class MemberRelay {
  private generation = 0;
  private active?: ActiveRelay;
  private phase: RelayPhase = 'connecting';
  private detail?: string;
  private stopped = false;
  private refreshTimer?: ReturnType<typeof setInterval>;
  private routeTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly opts: MemberRelayOptions) {}

  start(): void {
    this.opts.member.onSession(() => this.onSession());
    // A 30s keepalive tick keeps the refresh family rotating even while
    // the relay socket stays open — the python refresh_for_cloud_launch
    // equivalent (member.refresh() is a no-op before refreshAt).
    this.refreshTimer = setInterval(() => {
      void this.opts.member.refresh().catch(() => { /* next tick retries */ });
      const active = this.active;
      if (active !== undefined) {
        // Address churn (DHCP, tailnet join) is a runtime fact — the
        // keepalive is the safety net behind Devices.setAlternateOrigins'
        // eager originsChanged() signal.
        void this.pushOrigins(active).catch(() => { /* next tick retries */ });
      }
    }, 30_000);
    this.refreshTimer.unref?.();
    this.routeTimer = setInterval(() => {
      if (this.active) void this.checkRoute(this.active).catch(() => { /* next poll retries */ });
    }, 5_000);
    this.routeTimer.unref?.();
    this.onSession();
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    if (this.refreshTimer !== undefined) clearInterval(this.refreshTimer);
    if (this.routeTimer !== undefined) clearInterval(this.routeTimer);
    const active = this.active;
    this.active = undefined;
    active?.abort.abort();
  }

  /** Owner-facing state merged into `GET member-session` — the tray
   *  consumes phase/userCode and, when linked, `route` feeds the invite
   *  relay block (same fields as the connector's pac-relay/1 line). */
  status(): Json {
    // Route only while LINKED — invitation injection must never see a
    // dead lane's stale route after the phase dropped to error/retry.
    const route = this.phase === 'linked' ? this.active?.route : undefined;
    return {
      state: this.phase === 'linked' ? 'LINKED'
        : this.phase === 'directory' ? 'DIRECTORY'
        : this.phase === 'error' ? 'ERROR' : 'CONNECTING',
      ...(this.detail !== undefined ? { detail: this.detail } : {}),
      ...(route !== undefined
        ? { route: {
            serviceId: route.serviceId, assignmentId: route.assignmentId,
            memberOrigin: route.memberOrigin, personalHostId: this.opts.trust.personalHostId,
            storeId: this.opts.trust.storeId, certificateSha256: this.opts.trust.certificateSha256,
          } }
        : {}),
    };
  }

  /** Eager signal from Devices.setAlternateOrigins — the live dial set
   *  changed, so the directory row refreshes now instead of waiting for
   *  the keepalive tick. Deduped; no session or service row is a no-op. */
  originsChanged(): void {
    const active = this.active;
    if (active === undefined) return;
    void this.pushOrigins(active).catch(() => { /* next tick retries */ });
  }

  /** Relay data-plane endpoint(s) the lane is bound to — consumed by the
   *  owner's direct-route fix so the host can pin a /32 route past any
   *  system proxy/TUN for exactly the IP the connector dials. */
  endpoints(): { endpoint: string; host: string }[] {
    const active = this.active;
    const endpoint = active?.lastEndpoint;
    if (endpoint === undefined) return [];
    try {
      return [{ endpoint, host: new URL(endpoint).host }];
    } catch {
      return [];
    }
  }

  async catalog(): Promise<Json> {
    const relay = this.requireRelay();
    const assignmentId = relay.route?.assignmentId;
    const path = assignmentId ? `?assignmentId=${encodeURIComponent(assignmentId)}` : '';
    const result = await this.request(relay)('GET', '/member/relay/nodes' + path, undefined);
    return { ...result, connectedNodeId: relay.connectedNodeId ?? null };
  }

  async measure(): Promise<Json> {
    const catalog = await this.catalog();
    const nodes = Array.isArray(catalog.nodes) ? catalog.nodes.filter(isRecord) : [];
    const samples = await Promise.all(nodes.map(async (node) => ({
      ...node, latencyMs: typeof node.endpoint === 'string'
        ? await measureRelayLatency(node.endpoint) : null,
    })));
    return { nodes: samples, measuredAt: new Date().toISOString() };
  }

  async selectNode(nodeId: unknown): Promise<Json> {
    if (typeof nodeId !== 'string' || nodeId.length > 128) throw new GatewayError('VALIDATION', 400);
    const relay = this.requireRelay();
    const catalog = await this.catalog();
    const assignment = catalog.assignment;
    if (!isRecord(assignment) || typeof assignment.assignmentId !== 'string' ||
        typeof assignment.version !== 'number') throw new GatewayError('RELAY_ASSIGNMENT_REQUIRED', 409);
    if (assignment.pendingNodeId === nodeId || assignment.activeNodeId === nodeId) return catalog;
    if (!Array.isArray(catalog.nodes) ||
        !catalog.nodes.some((item) => isRecord(item) && item.nodeId === nodeId && item.selectable === true)) {
      throw new GatewayError('RELAY_REGION_UNAVAILABLE', 409);
    }
    const path = `/member/relay/assignments/${encodeURIComponent(assignment.assignmentId)}/failover`;
    const next = await this.request(relay)('POST', path, {
      expectedVersion: assignment.version, candidateNodeIds: [nodeId],
    }, randomBytes(16).toString('hex'));
    if (next.pendingNodeId !== nodeId) throw new GatewayError('RELAY_ROUTE_STALE', 409);
    relay.channel?.abort();
    return { ...catalog, assignment: next };
  }

  private requireRelay(): ActiveRelay {
    if (!this.active) throw new GatewayError('MEMBER_LOGIN_REQUIRED', 401);
    return this.active;
  }

  private async checkRoute(relay: ActiveRelay): Promise<void> {
    const id = relay.route?.assignmentId;
    if (!id || !relay.channel || relay.checkingRoute || !relay.dialingNodeId) return;
    // Healthy sockets need fewer directory reads. A route without an AUTH_OK
    // is checked on every tick so it can recover from an unreachable node.
    if (Date.now() < (relay.nextRouteCheckAt ?? 0)) return;
    relay.nextRouteCheckAt = Date.now() + (relay.connectedNodeId ? 15_000 : 5_000);
    relay.checkingRoute = true;
    try {
      const path = `/member/relay/assignments/${encodeURIComponent(id)}`;
      const assignment = await this.request(relay)('GET', path, undefined);
      const expected = assignment.pendingNodeId ?? assignment.activeNodeId;
      if (this.active === relay && typeof expected === 'string' && expected !== relay.dialingNodeId) {
        relay.channel?.abort();
      }
    } finally {
      relay.checkingRoute = false;
    }
  }

  private onSession(): void {
    if (this.stopped) return;
    const session = this.opts.member.current();
    const active = this.active;
    if (session && active && identityKey(session) === identityKey(active.identity)) {
      active.identity = session; // rotation keeps the lane
      return;
    }
    this.generation++;
    if (active !== undefined) {
      this.active = undefined;
      active.abort.abort();
    }
    if (session !== undefined) {
      const relay: ActiveRelay = {
        generation: this.generation, identity: { ...session }, abort: new AbortController(),
      };
      this.active = relay;
      this.phase = 'connecting';
      this.detail = undefined;
      void this.run(relay);
    } else {
      this.phase = 'connecting';
    }
  }

  /** Fresh-bearer member request seam — every call reads the enrollment's
   *  current session so token rotation never strands an in-flight call;
   *  a 401 refreshes once before giving up (MemberSession.request). */
  private request(relay: ActiveRelay): MemberRequest {
    return async (method, path, body, key) => {
      const identity = (): CloudMemberIdentity => {
        const session = this.opts.member.current();
        if (session === undefined || identityKey(session) !== identityKey(relay.identity)) {
          throw new GatewayError('MEMBER_SESSION_CHANGED', 409);
        }
        return session;
      };
      let attempt401 = false;
      for (;;) {
        const bearer = identity().bearer;
        const headers: Record<string, string> = {
          Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json',
        };
        if (key !== undefined) headers['Idempotency-Key'] = key;
        const fetcher = this.opts.fetcher ?? fetch;
        const response = await initialConnectionRequest(() => fetcher(
          identity().origin + API + path, {
            method, redirect: 'error', signal: AbortSignal.timeout(30_000),
            headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }));
        if (response.status === 401 && !attempt401) {
          attempt401 = true;
          await this.opts.member.refresh();
          continue;
        }
        const value: unknown = await response.json().catch(() => undefined);
        if (!response.ok || !isRecord(value)) {
          throw new GatewayError(
            isRecord(value) && typeof value.code === 'string' ? value.code : 'MEMBER_CLUSTER_UNAVAILABLE',
            response.status || 503);
        }
        return value;
      }
    };
  }

  /** Publish the current dial candidates to the directory row — deduped
   *  on serviceId+list so the 30s tick and each directory poll stay
   *  silent until the address set actually changes. */
  private async pushOrigins(relay: ActiveRelay): Promise<void> {
    const binding = relay.binding;
    // The center caps a service row at 8 candidates (_ORIGIN_MAX) — the
    // best-first list keeps hostname + first LAN addresses when a
    // hypervisor multi-homes the host.
    const origins = (this.opts.dialOrigins?.() ?? []).slice(0, 8);
    const serviceId = binding?.serviceId;
    if (serviceId === undefined || origins.length === 0) return;
    const signature = serviceId + '|' + origins.join('|');
    if (signature === relay.originsSignature) return;
    // Claim before the await — the tick, originsChanged() and a directory
    // poll can overlap, and only the first may put bytes on the wire.
    relay.originsSignature = signature;
    try {
      await binding!.pushOrigins(origins);
    } catch (error) {
      if (relay.originsSignature === signature) relay.originsSignature = undefined;
      throw error;
    }
  }

  private async run(relay: ActiveRelay): Promise<void> {
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let backoff = 1000;
    while (!relay.abort.signal.aborted) {
      const generation = relay.generation;
      try {
        const device = this.opts.deviceKeys.identity();
        const binding = new PacMemberBinding(
          this.request(relay), device.sign, device.publicKey,
          relay.identity.memberId, relay.identity.workspaceId, relay.identity.instanceId,
          this.opts.trust);
        relay.binding = binding;
        // A phone may take longer than the pending assignment TTL to
        // finish service registration. Reprove the same bound key, then
        // ask the center to keep the healthy route or issue a fresh one.
        let prepared: Json;
        try {
          prepared = await binding.prepareDevice();
        } catch (error) {
          // Free member: the consent-registered directory row stands and
          // origins keep flowing — only the paid data plane refuses. Hold
          // a slow poll instead of an error storm so an upgrade links
          // without a restart and phones can dial direct meanwhile.
          if (error instanceof GatewayError && error.code === 'RELAY_NOT_ENTITLED'
              && binding.serviceId !== undefined) {
            this.phase = 'directory';
            this.detail = 'RELAY_NOT_ENTITLED';
            await this.pushOrigins(relay).catch(() => { /* next poll retries */ });
            await sleep(this.opts.directoryPollMs ?? 60_000);
            continue;
          }
          throw error;
        }
        if (generation !== this.generation || relay.abort.signal.aborted) return;
        const serviceId = typeof prepared.serviceId === 'string' ? prepared.serviceId : undefined;
        if (serviceId === undefined) {
          throw new GatewayError('RELAY_SERVICE_UNAVAILABLE', 503);
        }
        relay.route = {
          serviceId, assignmentId: binding.assignmentId!,
          memberOrigin: relay.identity.origin,
        };
        this.phase = 'connecting';
        this.detail = undefined;
        await this.pushOrigins(relay).catch(() => { /* the 30s tick retries */ });
        const target = new PacTarget({
          baseUrl: this.opts.relayOrigin,
          certificatePem: this.opts.trust.certificatePem,
          certificateSha256: this.opts.trust.certificateSha256,
          personalHostId: this.opts.trust.personalHostId,
          storeId: this.opts.trust.storeId,
        });
        const channel = new AbortController();
        relay.channel = channel;
        try {
          await maintainConnector({
            target,
            serviceId: () => serviceId,
            ticketProvider: async () => {
              const ticket = await binding.ticket();
              if (typeof ticket.ticket !== 'string' || typeof ticket.endpoint !== 'string') {
                throw new GatewayError('INVALID_RESPONSE', 502);
              }
              relay.lastEndpoint = ticket.endpoint;
              relay.dialingNodeId = typeof ticket.nodeId === 'string' ? ticket.nodeId : undefined;
              return { ...ticket, ticket: ticket.ticket, endpoint: ticket.endpoint, nodeId: relay.dialingNodeId };
            },
            stop: AbortSignal.any([relay.abort.signal, channel.signal]),
            onAuthenticated: (nodeId) => {
              if (this.active !== relay || channel.signal.aborted) return;
              relay.connectedNodeId = nodeId;
              this.phase = 'linked';
              this.detail = undefined;
            },
            onDisconnected: () => {
              if (this.active !== relay) return;
              relay.connectedNodeId = undefined;
              this.phase = 'connecting';
            },
            ...(this.opts.connect !== undefined ? { connect: this.opts.connect } : {}),
            ...(this.opts.sleep !== undefined ? { sleep: this.opts.sleep } : {}),
            onError: this.opts.onError,
          });
        } finally {
          relay.channel = undefined;
          relay.dialingNodeId = undefined;
        }
      } catch (error) {
        if (relay.abort.signal.aborted || generation !== this.generation) return;
        this.phase = 'error';
        this.detail = error instanceof GatewayError ? error.code : 'MEMBER_CLUSTER_UNAVAILABLE';
        this.opts.onError?.(error);
        await sleep(Math.trunc(Math.min(backoff, 60_000) * (0.75 + Math.random() * 0.5)));
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }
}
