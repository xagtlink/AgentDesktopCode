/**
 * Notices tests — the PersonalNotices state machine, ntfy publisher shape and
 * the /personal/v1/notifications/* route table. Assertions key on the Java
 * contract ported in src/notices.ts (dedupe by business revision, quiet
 * window deferral, auth-failure route pause, device-scoped refs).
 */
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GatewayError } from '../src/protocol.js';
import type { Device, InboxItem } from '../src/protocol.js';
import type {
  GatewayContext,
  GatewayStoreView,
  HttpRequest,
  JsonObject,
  OrderedRow,
} from '../src/context.js';
import {
  FIXED_MESSAGE,
  desktopNoticeEnvironment,
  NOTICE_PUBLISHABLE,
  NOTICE_ROUTE_KIND,
  NOTICE_RESOLVED,
  NOTICE_UNAUTHORIZED,
  noticeCredentialProvider,
  noticeSettingsFromEnv,
  NtfyNoticePublisher,
  PairedApnsPublisher,
  PersonalNotices,
  subscriptionAuth,
  TEST_ITEM_PREFIX,
  type NoticeSettings,
  type NoticePublisher,
  type PublishResult,
} from '../src/notices.js';
import { handlePhoneRoute } from '../src/phone-api.js';
import { attachRequestMeta } from '../src/request-meta.js';

// ---------------------------------------------------------------------------
// In-memory store — enough of GatewayStoreView for the notice kinds.
// ---------------------------------------------------------------------------

class FakeStore implements GatewayStoreView {
  private records = new Map<string, Map<string, unknown>>();
  private order = new Map<string, Map<string, number>>();
  private seq = 0;

  private kind(kind: string): Map<string, unknown> {
    let m = this.records.get(kind);
    if (m === undefined) this.records.set(kind, (m = new Map()));
    return m;
  }

  get<T>(kind: string, id: string): T | undefined {
    return this.kind(kind).get(id) as T | undefined;
  }
  list<T>(kind: string): T[] {
    return [...this.kind(kind).values()] as T[];
  }
  put(kind: string, id: string, value: unknown): void {
    this.kind(kind).set(id, value);
  }
  delete(kind: string, id: string): void {
    this.kind(kind).delete(id);
    this.order.get(kind)?.delete(id);
  }
  putOrdered(kind: string, id: string, value: unknown): void {
    this.put(kind, id, value);
    let o = this.order.get(kind);
    if (o === undefined) this.order.set(kind, (o = new Map()));
    if (!o.has(id)) o.set(id, ++this.seq);
  }
  deleteOrdered(kind: string, id: string): void {
    this.delete(kind, id);
  }
  sequence(kind: string, id: string): number {
    return this.order.get(kind)?.get(id) ?? 0;
  }
  private rows<T>(kind: string, before: number, limit: number, keep: (v: unknown) => boolean): OrderedRow<T>[] {
    const o = this.order.get(kind);
    const out: OrderedRow<T>[] = [];
    for (const [id, value] of this.kind(kind).entries()) {
      const s = o?.get(id) ?? 0;
      if (before > 0 && s >= before) continue;
      if (!keep(value)) continue;
      out.push({ sequence: s, value: value as T });
    }
    out.sort((a, b) => b.sequence - a.sequence);
    return out.slice(0, limit);
  }
  listOrdered<T>(kind: string, beforeSequence: number, limit: number): OrderedRow<T>[] {
    return this.rows(kind, beforeSequence, limit, () => true);
  }
  listOrderedForDevice<T>(kind: string, deviceId: string, limit: number): OrderedRow<T>[] {
    return this.rows(kind, 0, limit,
      (v) => (v as { deviceId?: string }).deviceId === deviceId);
  }
  listOrderedForDeviceSources<T>(kind: string, deviceId: string, grantRevision: number, beforeSequence: number, limit: number, sourceKeys: string[]): OrderedRow<T>[] {
    return this.rows(kind, beforeSequence, limit, (v) => {
      const row = v as { deviceId?: string; grantRevision?: number; sourceKey?: string };
      return row.deviceId === deviceId && row.grantRevision === grantRevision
        && sourceKeys.includes(row.sourceKey ?? '');
    });
  }
  listOrderedForSources<T>(kind: string, sourceKeys: string[], beforeSequence: number, limit: number): OrderedRow<T>[] {
    return this.rows(kind, beforeSequence, limit,
      (v) => sourceKeys.includes((v as { sourceKey?: string }).sourceKey ?? ''));
  }
  transaction<T>(fn: () => T): T {
    return fn();
  }
}

// ---------------------------------------------------------------------------
// Service fixtures.
// ---------------------------------------------------------------------------

const settings = (over: Partial<NoticeSettings> = {}): NoticeSettings => ({
  enabled: true,
  providerRef: 'ntfy',
  server: 'https://ntfy.example',
  publishCredentialEnv: 'NTFY_PUBLISH_TOKEN',
  subscribeCredentialEnv: 'NTFY_SUBSCRIBE_TOKEN',
  queueLimit: 100,
  retryWindowMillis: 60_000,
  ...over,
});

const ACCEPTED: PublishResult = {
  accepted: true, authenticationFailed: false, statusCode: 200, acceptedAt: 1111,
};

interface Pub {
  publisher: NoticePublisher;
  calls: { topic: string; click: string; tag?: string }[];
  queue: PublishResult[];
}

const pub = (...queue: PublishResult[]): Pub => {
  const calls: Pub['calls'] = [];
  const rest = [...queue];
  return {
    calls,
    queue: rest,
    publisher: {
      publish: (topic, click, tag) => {
        calls.push({ topic, click, tag });
        return Promise.resolve(rest.shift() ?? ACCEPTED);
      },
    },
  };
};

const svc = (store: FakeStore, publisher: NoticePublisher, now = () => Date.now()) =>
  new PersonalNotices(settings(), store, publisher, () => ({ type: 'none' }), now);

/** Route + enabled prefs — the two preconditions for a queued delivery. */
const enabledRoute = (s: PersonalNotices, device = 'dev-1'): void => {
  s.subscription(device, '7', 'host-1');
  s.updatePreferences(device, 'r1', true);
};

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(GatewayError);
    return (error as GatewayError).code;
  }
  throw new Error('expected GatewayError');
};

// ---------------------------------------------------------------------------
// Settings parsing.
// ---------------------------------------------------------------------------

describe('noticeSettingsFromEnv', () => {
  const env = (values: Record<string, string>) => (name: string) => values[name];

  it('is disabled by default and never requires a server', () => {
    const s = noticeSettingsFromEnv(env({}));
    expect(s.enabled).toBe(false);
    expect(s.server).toBeUndefined();
    expect(() => noticeSettingsFromEnv(env({ DEVICE_GATEWAY_NOTICE_SERVER: 'junk' }))).not.toThrow();
  });

  it('requires an HTTPS server when enabled', () => {
    expect(() => noticeSettingsFromEnv(env({ DEVICE_GATEWAY_NOTICE_ENABLED: 'true' }))).toThrowError(GatewayError);
    expect(() => noticeSettingsFromEnv(env({
      DEVICE_GATEWAY_NOTICE_ENABLED: 'true',
      DEVICE_GATEWAY_NOTICE_SERVER: 'http://ntfy.example',
    }))).toThrowError(GatewayError);
    const s = noticeSettingsFromEnv(env({
      DEVICE_GATEWAY_NOTICE_ENABLED: 'true',
      DEVICE_GATEWAY_NOTICE_SERVER: 'https://ntfy.example',
    }));
    expect(s.server).toBe('https://ntfy.example');
  });

  it('loads only notice properties and honors the explicit off switch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gateway-notices-'));
    const file = join(dir, 'env.properties');
    const desktopEnv = { DEVICE_GATEWAY_NOTICE_PROPERTIES_FILE: file };
    try {
      expect(noticeSettingsFromEnv(desktopNoticeEnvironment(env(desktopEnv))).enabled).toBe(false);
      writeFileSync(file, '\uFEFFNTFY_SERVER_URL=https://notice.example\r\nNTFY_PUBLISH_TOKEN=publish=fixture\r\nOTHER_SECRET=irrelevant\r\n');
      expect(noticeSettingsFromEnv(desktopNoticeEnvironment(env(desktopEnv))).enabled).toBe(false);
      writeFileSync(file, 'NTFY_SUBSCRIBE_TOKEN=subscribe-fixture\r\n', { flag: 'a' });
      const config = desktopNoticeEnvironment(env(desktopEnv));
      const notice = noticeSettingsFromEnv(config);
      expect(notice.enabled).toBe(true);
      expect(notice.server).toBe('https://notice.example');
      expect(config('OTHER_SECRET')).toBeUndefined();
      expect(noticeCredentialProvider(config)(notice.publishCredentialEnv)).toBe('publish=fixture');
      expect(subscriptionAuth(notice, noticeCredentialProvider(config))).toEqual({
        type: 'bearer', token: 'subscribe-fixture',
      });
      expect(noticeSettingsFromEnv(desktopNoticeEnvironment(env({
        ...desktopEnv, DEVICE_GATEWAY_NOTICE_ENABLED: 'false',
      }))).enabled).toBe(false);
    } finally {
      rmSync(file, { force: true });
      rmdirSync(dir);
    }
  });
});

// ---------------------------------------------------------------------------
// Subscription / preferences.
// ---------------------------------------------------------------------------

describe('PersonalNotices subscription', () => {
  it('provisions a server-owned pac- topic and keeps it across grant revisions', () => {
    const s = svc(new FakeStore(), pub().publisher);
    const first = s.subscription('dev-1', '7', 'host-1');
    expect(first.server).toBe('https://ntfy.example');
    expect(first.topic).toMatch(/^pac-[A-Za-z0-9_-]{32}$/);
    expect(first.clickBase).toBe('agentcontrol://inbox?host=host-1');
    expect(first.auth.type).toBe('none');
    const rebound = s.subscription('dev-1', '8', 'host-1');
    expect(rebound.topic).toBe(first.topic);
    expect(s.routeInfo('dev-1')?.grantRevision).toBe('8');
  });

  it('hands out the configured read credential, never the publish credential', () => {
    const auth = subscriptionAuth(
      settings({ publishCredentialEnv: 'PUB', subscribeCredentialEnv: 'SUB' }),
      (name) => (name === 'SUB' ? 'readuser:readpass' : 'write-secret'),
    );
    expect(auth).toEqual({ type: 'basic', username: 'readuser', password: 'readpass' });
    // Same env name for both → the device still gets none.
    expect(subscriptionAuth(
      settings({ publishCredentialEnv: 'SAME', subscribeCredentialEnv: 'SAME' }),
      () => 'x',
    ).type).toBe('none');
    expect(subscriptionAuth(
      settings({ publishCredentialEnv: 'PUB', subscribeCredentialEnv: 'SUB' }),
      () => 'same-secret',
    ).type).toBe('none');
  });
});

describe('PersonalNotices preferences', () => {
  it('enables the route and is idempotent by requestId', () => {
    const s = svc(new FakeStore(), pub().publisher);
    s.subscription('dev-1', '7', 'host-1');
    s.updatePreferences('dev-1', 'r1', true);
    expect(s.routeInfo('dev-1')?.enabled).toBe(true);
    // Same request id + same fingerprint → the recorded answer replays.
    s.updatePreferences('dev-1', 'r1', true);
    expect(codeOf(() => s.updatePreferences('dev-1', 'r1', false))).toBe('REQUEST_ID_REUSE');
  });

  it('rejects enabling without a route and validates quiet times', () => {
    const s = svc(new FakeStore(), pub().publisher);
    expect(codeOf(() => s.updatePreferences('dev-1', 'r1', true))).toBe('NOTICE_ROUTE_NOT_CONFIGURED');
    s.subscription('dev-1', '7', 'host-1');
    expect(codeOf(() => s.updatePreferences('dev-1', 'r2', true, '25:00'))).toBe('INVALID_REQUEST');
    s.updatePreferences('dev-1', 'r2', true, '22:00', '07:30');
    const view = s.preferencesView('dev-1');
    expect(view).toMatchObject({
      enabled: true, quietStart: '22:00', quietEnd: '07:30',
      route: { configured: true, enabled: true, paused: false, pausedReason: null },
    });
  });
});

// ---------------------------------------------------------------------------
// Enqueue / processDue state machine.
// ---------------------------------------------------------------------------

describe('PersonalNotices delivery', () => {
  it('enqueues once per business revision with an opaque ref and deep-link click', () => {
    const s = svc(new FakeStore(), pub().publisher);
    enabledRoute(s);
    const first = s.enqueue('dev-1', {
      itemId: 'item-1', sourceRevision: 'v1', kind: 'NEEDS_INPUT',
    })!;
    expect(first.state).toBe('QUEUED');
    expect(first.ref).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(first.clickUrl).toBe(`agentcontrol://inbox?host=host-1&notice=${first.ref}`);
    // Replay of the same revision returns the queued delivery.
    expect(s.enqueue('dev-1', { itemId: 'item-1', sourceRevision: 'v1' })!.deliveryId)
      .toBe(first.deliveryId);
    // A new business revision is a fresh delivery.
    expect(s.enqueue('dev-1', { itemId: 'item-1', sourceRevision: 'v2' })!.deliveryId)
      .not.toBe(first.deliveryId);
  });

  it('publishes due deliveries and dedupes accepted revisions', async () => {
    const p = pub();
    const s = svc(new FakeStore(), p.publisher);
    enabledRoute(s);
    const d = s.enqueue('dev-1', {
      itemId: 'item-1', sourceRevision: 'v1', kind: 'NEEDS_INPUT',
    })!;
    expect(await s.processDue(8, () => NOTICE_PUBLISHABLE)).toBe(1);
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]).toMatchObject({ topic: expect.stringMatching(/^pac-/), tag: 'needs_action' });
    // Dedupe marker: the same revision now answers ACCEPTED without queueing.
    const replay = s.enqueue('dev-1', { itemId: 'item-1', sourceRevision: 'v1', kind: 'NEEDS_INPUT' })!;
    expect(replay.state).toBe('ACCEPTED');
    expect(replay.acceptedAt).toBe(1111);
    void d;
  });

  it('skips resolved items before publishing', async () => {
    const p = pub();
    const s = svc(new FakeStore(), p.publisher);
    enabledRoute(s);
    s.enqueue('dev-1', { itemId: 'item-1', sourceRevision: 'v1' });
    await s.processDue(8, () => NOTICE_RESOLVED);
    expect(p.calls).toHaveLength(0);
  });

  it('defers deliveries inside the quiet window', async () => {
    let now = Date.parse('2026-06-01T23:00:00Z');
    const p = pub();
    const store = new FakeStore();
    const s = new PersonalNotices(
      settings({ retryWindowMillis: 3_600_000 }), store, p.publisher,
      () => ({ type: 'none' }), () => now);
    s.subscription('dev-1', '7', 'host-1');
    s.updatePreferences('dev-1', 'r1', true, '22:00', '23:30');
    s.enqueue('dev-1', { itemId: 'item-1', sourceRevision: 'v1' });
    await s.processDue(8, () => NOTICE_PUBLISHABLE);
    expect(p.calls).toHaveLength(0);
    now = Date.parse('2026-06-01T23:31:00Z');
    await s.processDue(8, () => NOTICE_PUBLISHABLE);
    expect(p.calls).toHaveLength(1);
  });

  it('pauses the route on publish auth failure', async () => {
    const p = pub({ accepted: false, authenticationFailed: true, statusCode: 403, error: 'NTFY_HTTP_403', acceptedAt: 0 });
    const s = svc(new FakeStore(), p.publisher);
    enabledRoute(s);
    s.enqueue('dev-1', { itemId: 'item-1', sourceRevision: 'v1' });
    await s.processDue(8, () => NOTICE_PUBLISHABLE);
    expect(s.routeInfo('dev-1')).toMatchObject({
      enabled: false, paused: true, pausedReason: 'AUTHENTICATION_FAILED',
    });
    // A paused route never queues again.
    expect(s.enqueue('dev-1', { itemId: 'item-2', sourceRevision: 'v1' })).toBeUndefined();
  });

  it('maps item kinds to ntfy tags', async () => {
    const p = pub();
    const s = svc(new FakeStore(), p.publisher);
    enabledRoute(s);
    s.enqueue('dev-1', { itemId: `${TEST_ITEM_PREFIX}abc`, sourceRevision: '' });
    s.enqueue('dev-1', { itemId: 'item-1', sourceRevision: 'v1', kind: 'RESULT_READY' });
    s.enqueue('dev-1', { itemId: 'item-2', sourceRevision: 'v1', kind: 'NEEDS_INPUT' });
    await s.processDue(8, () => NOTICE_PUBLISHABLE);
    expect(p.calls.map((c) => c.tag)).toEqual(['test', 'result_ready', 'needs_action']);
  });

  it('revokeDevice pauses the route and flushes the queue', async () => {
    const p = pub();
    const s = svc(new FakeStore(), p.publisher);
    enabledRoute(s);
    s.enqueue('dev-1', { itemId: 'item-1', sourceRevision: 'v1' });
    s.revokeDevice('dev-1');
    expect(s.routeInfo('dev-1')).toMatchObject({ paused: true, pausedReason: 'DEVICE_REVOKED' });
    await s.processDue(8, () => NOTICE_PUBLISHABLE);
    expect(p.calls).toHaveLength(0);
    // Re-provisioning after revoke does not silently re-enable.
    s.subscription('dev-1', '8', 'host-1');
    expect(s.routeInfo('dev-1')?.enabled).toBe(false);
  });

  it('scopes ref resolution to the owning device', () => {
    const s = svc(new FakeStore(), pub().publisher);
    enabledRoute(s);
    const d = s.enqueue('dev-1', { itemId: 'item-1', sourceRevision: 'v1' })!;
    expect(s.ref('dev-1', d.ref!)?.itemId).toBe('item-1');
    expect(s.ref('dev-2', d.ref!)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// NtfyNoticePublisher — wire shape over a stubbed fetch.
// ---------------------------------------------------------------------------

describe('NtfyNoticePublisher', () => {
  const stubFetch = (status: number | (() => Promise<Response>)) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return typeof status === 'number'
        ? new Response('', { status })
        : status();
    };
    return { calls, restore: () => { globalThis.fetch = original; } };
  };

  it('POSTs the fixed body with Title/Click/Tags headers and the publish bearer', async () => {
    const stub = stubFetch(200);
    try {
      const publisher = new NtfyNoticePublisher(
        settings({ publishCredentialEnv: 'PUB_ENV' }),
        (name) => (name === 'PUB_ENV' ? 'pub-token' : 'unrelated'),
      );
      const result = await publisher.publish('pac-abc', 'agentcontrol://inbox?host=h&notice=r', 'needs_action');
      expect(result.accepted).toBe(true);
      const [call] = stub.calls;
      expect(call.url).toBe('https://ntfy.example/pac-abc');
      expect(call.init.method).toBe('POST');
      const headers = call.init.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer pub-token');
      expect(headers.Title).toBe('Agent Control');
      expect(headers.Click).toBe('agentcontrol://inbox?host=h&notice=r');
      expect(headers.Tags).toBe('needs_action');
      expect(call.init.body?.toString()).toBe(FIXED_MESSAGE);
    } finally {
      stub.restore();
    }
  });

  it('marks 401/403 as authentication failures and io errors as transport failures', async () => {
    const stub = stubFetch(401);
    try {
      const publisher = new NtfyNoticePublisher(settings(), () => 'tok');
      const result = await publisher.publish('pac-abc', 'agentcontrol://inbox?host=h');
      expect(result.authenticationFailed).toBe(true);
    } finally {
      stub.restore();
    }
    const throwing = stubFetch(async () => { throw new Error('boom'); });
    try {
      const publisher = new NtfyNoticePublisher(settings(), () => 'tok');
      expect((await publisher.publish('pac-abc', 'agentcontrol://inbox?host=h')).error).toBe('NTFY_PUBLISH_IO');
    } finally {
      throwing.restore();
    }
  });
});

// ---------------------------------------------------------------------------
// /personal/v1/notifications/* routes — fake ctx + real handlePhoneRoute.
// ---------------------------------------------------------------------------

const NOW = Date.now();

const makeDevice = (): Device => ({
  id: 'dev-1',
  label: 'Pixel 8',
  state: 'ACTIVE',
  scopeVersion: 2,
  revision: 7,
  accessExpiry: NOW + 300_000,
  absoluteExpiry: NOW + 30 * 86_400_000,
  idleExpiry: NOW + 7 * 86_400_000,
  recoverUntil: 0,
  spentRefresh: [],
  sessions: [],
  actions: ['OBSERVE'],
  resources: [{ kind: 'WORKER_LOCAL', backendStoreId: 'local-1', taskId: 't1' }],
  launchScopes: [],
});

const req = (method: string, path: string, body?: unknown, rawQuery: string | null = null): HttpRequest => {
  const request = {
    method, path, query: new URLSearchParams(rawQuery ?? ''), rawQuery,
    rawBody: body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(body)),
    clientIp: '10.0.0.1', accessToken: 'tok',
  } as HttpRequest;
  attachRequestMeta(request, { contentType: body === undefined ? undefined : 'application/json' });
  return request;
};

const fakePhoneCtx = (notices?: GatewayContext['notices']): GatewayContext => ({
  auth: {
    request: () => ({}),
    observePairing: () => ({}),
    redeem: () => ({}),
    refresh: () => ({}),
    authenticate: (t: string) => (t === 'tok' ? makeDevice() : (() => { throw new GatewayError('ACCESS_UNAUTHORIZED', 401); })()),
    authorize: () => makeDevice(),
    authorizeDevice: () => makeDevice(),
    authorizeLocal: () => makeDevice(),
    authorizeLocalDevice: () => makeDevice(),
    authorizeLaunch: () => makeDevice(),
    activeDevices: () => [makeDevice()],
    activeDevice: () => makeDevice(),
    revoke: () => undefined,
    appendLaunchedTask: () => undefined,
    appendCreatedSession: () => undefined,
    authorizedScope: () => ({}),
    invitation: () => ({}),
    invitationResources: () => ({}),
    updateScope: () => ({}),
    updateScopeResources: () => ({}),
    devices: () => [],
    requests: () => [],
    ownerStatus: () => ({ personalHostId: 'host-1' }),
    host: () => ({ capabilities: {} }),
    ensureHost: () => undefined,
  },
  inbox: {
    requestRefresh: () => undefined,
    scanAll: () => undefined,
    list: () => ({}),
    detail: () => ({}),
  },
  config: {
    storeId: 'store-1',
    acsStoreId: 'store-1',
    bootId: 'boot-1',
    origin: 'https://gw.example',
    personalHostId: 'host-1',
    allowUnlicensedDevelopment: true,
  },
  ...(notices !== undefined ? { notices } : {}),
});

describe('/personal/v1/notifications routes', () => {
  it('advertises capabilities.notifications only when the seam is wired', async () => {
    const without = await handlePhoneRoute(fakePhoneCtx(), req('GET', '/personal/v1/host'));
    expect((without.body as JsonObject).capabilities).toMatchObject({ notifications: false });
    const store = new FakeStore();
    const s = svc(store, pub().publisher);
    const withService = await handlePhoneRoute(
      fakePhoneCtx({
        subscription: (d, r, h) => s.subscription(d, r, h),
        preferencesView: (d) => s.preferencesView(d) as JsonObject,
        updatePreferences: (d, r, e, qs, qe) => { s.updatePreferences(d, r, e, qs, qe); },
        enqueue: (d, t) => s.enqueue(d, t),
        ref: (d, r) => s.ref(d, r),
        pendingItem: () => undefined,
        revokeDevice: (d) => s.revokeDevice(d),
      }),
      req('GET', '/personal/v1/host'));
    expect((withService.body as JsonObject).capabilities).toMatchObject({ notifications: true });
  });

  it('serves the full subscription → preferences → test → ref round', async () => {
    const store = new FakeStore();
    const s = svc(store, pub().publisher);
    const item: InboxItem = {
      itemId: 'item-1', deviceId: 'dev-1', grantRevision: 7,
      sourceKey: 'WORKER_LOCAL:local-1:t1', eventKey: 'k', kind: 'NEEDS_INPUT',
      resource: { kind: 'WORKER_LOCAL', backendStoreId: 'local-1', taskId: 't1' },
      sourceRevision: 'v1', observedAt: NOW, expiresAt: 0, sourceAvailable: true, coverage: 'CURRENT_STATE',
    };
    const ctx = fakePhoneCtx({
      subscription: (d, r, h) => s.subscription(d, r, h),
      preferencesView: (d) => s.preferencesView(d) as JsonObject,
      updatePreferences: (d, r, e, qs, qe) => { s.updatePreferences(d, r, e, qs, qe); },
      enqueue: (d, t) => s.enqueue(d, t),
      ref: (d, r) => s.ref(d, r),
      pendingItem: (_d, id) => (id === 'item-1' ? item : undefined),
      revokeDevice: (d) => s.revokeDevice(d),
    });
    const sub = await handlePhoneRoute(ctx, req('GET', '/personal/v1/notifications/subscription'));
    expect(sub.status).toBe(200);
    expect(sub.body).toMatchObject({
      server: 'https://ntfy.example', clickBase: 'agentcontrol://inbox?host=host-1',
    });
    expect((sub.body as JsonObject).topic as string).toMatch(/^pac-/);
    expect((sub.body as JsonObject).auth).toMatchObject({ type: 'none' });

    const put = await handlePhoneRoute(ctx, req('PUT', '/personal/v1/notifications/preferences', {
      requestId: 'r1', enabled: true,
    }));
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ enabled: true, route: { configured: true, enabled: true } });

    const test = await handlePhoneRoute(ctx, req('POST', '/personal/v1/notifications/test', { requestId: 't-1' }));
    expect(test.status).toBe(200);
    expect(test.body).toMatchObject({ state: 'QUEUED' });

    // A real item's ref resolves OPEN; a gone item resolves RESOLVED.
    const d = s.enqueue('dev-1', { itemId: 'item-1', sourceRevision: 'v1' })!;
    const open = await handlePhoneRoute(ctx, req('GET', `/personal/v1/notifications/refs/${d.ref}`));
    expect(open.body).toMatchObject({ state: 'OPEN', itemId: 'item-1', kind: 'NEEDS_INPUT' });
    const d2 = s.enqueue('dev-1', { itemId: 'gone', sourceRevision: 'v1' })!;
    const resolved = await handlePhoneRoute(ctx, req('GET', `/personal/v1/notifications/refs/${d2.ref}`));
    expect(resolved.body).toMatchObject({ state: 'RESOLVED' });
  });

  it('publishes an iOS route and opens the original task after the inbox item is resolved', async () => {
    const relayRequests: JsonObject[] = [];
    const relay = new PairedApnsPublisher(() => 'fixture', 'store-1', async (_url, init) => {
      relayRequests.push(JSON.parse(init!.body as string));
      return Response.json({ accepted: true });
    });
    const ntfy = pub();
    const store = new FakeStore();
    const server = new PersonalNotices(settings(), store, ntfy.publisher,
      undefined, Date.now, relay);
    let device = makeDevice();
    const ctx = fakePhoneCtx({
      bindApns: (d, r, h, b, k) => server.bindApns(d, r, h, b, k),
      subscription: (d, r, h) => server.subscription(d, r, h),
      preferencesView: (d) => server.preferencesView(d) as JsonObject,
      updatePreferences: (d, r, e, qs, qe) => { server.updatePreferences(d, r, e, qs, qe); },
      enqueue: (d, t) => server.enqueue(d, t),
      ref: (d, ref) => server.ref(d, ref),
      pendingItem: () => undefined,
      revokeDevice: (d) => server.revokeDevice(d),
    });
    ctx.auth.authenticate = () => device;
    const binding = { bindingId: 'a'.repeat(64), publishKey: 'b'.repeat(64) };
    const bind = await handlePhoneRoute(ctx, req('PUT', '/personal/v1/notifications/apns',
      { ...binding, requestId: 'opt-in' }));
    expect(bind.body).toMatchObject({ enabled: true });
    expect(JSON.stringify(bind.body)).not.toContain(binding.publishKey);
    const sourceKey = 'WORKER_LOCAL:local-1:t1';
    const task = { itemId: 'item-1', sourceRevision: 'turn-1', kind: 'RESULT_READY', sourceKey };
    expect(server.enqueue(device.id, { ...task, revisionObservedAt: 0 })).toBeUndefined();
    // A route persisted by the older gateway has no opt-in timestamp.
    const legacy = server.routeInfo(device.id)!;
    delete legacy.apnsEnabledAt;
    store.put(NOTICE_ROUTE_KIND, device.id, legacy);
    expect(server.enqueue(device.id, { ...task, revisionObservedAt: 0 })).toBeUndefined();
    const migratedAt = server.routeInfo(device.id)!.apnsEnabledAt;
    expect(migratedAt).toBeGreaterThan(1);
    server.bindApns(device.id, String(device.revision), 'host-1', binding, 'again');
    expect(server.routeInfo(device.id)!.apnsEnabledAt).toBe(migratedAt);
    expect(server.enqueue(device.id, { ...task, revisionObservedAt: 1 })).toBeUndefined();
    const delivery = server.enqueue(device.id, { ...task, revisionObservedAt: Date.now() })!;
    await server.processDue(5, () => NOTICE_PUBLISHABLE);
    await server.processDue(5, () => NOTICE_PUBLISHABLE);
    expect(relayRequests).toEqual([{ ...binding, noticeRef: delivery.ref, kind: 'result_ready',
      personalHostId: 'host-1', storeId: 'store-1', deviceGrantId: device.id }]);

    const path = `/personal/v1/notifications/refs/${delivery.ref}`;
    expect((await handlePhoneRoute(ctx, req('GET', path))).body).toEqual({ state: 'RESOLVED' });
    expect((await handlePhoneRoute(ctx, req('GET', path + '/task'))).body)
      .toMatchObject({ state: 'OPEN', sourceKey, resource: { taskId: 't1' } });
    const question = { ...task, itemId: 'item-2', kind: 'NEEDS_INPUT', eventKey: 'input:q1' };
    const questionDelivery = server.enqueue(device.id, question)!;
    const questionPath = '/personal/v1/notifications/refs/' + questionDelivery.ref + '/task';
    expect((await handlePhoneRoute(ctx, req('GET', questionPath))).body).toEqual({state:'RESOLVED'});
    ctx.notices!.pendingItem = () => ({...question, sourceRevision: 'turn-1'} as InboxItem);
    expect((await handlePhoneRoute(ctx, req('GET', questionPath))).body).toMatchObject({state:'OPEN', pendingEvent:'input:q1'});
    device = { ...device, resources: [] };
    expect((await handlePhoneRoute(ctx, req('GET', path + '/task'))).status).toBe(404);
    server.revokeDevice(device.id);
    expect(server.enqueue(device.id, { ...task, sourceRevision: 'turn-2' })).toBeUndefined();
  });

  it('fails the routes when the seam is absent', async () => {
    const ctx = fakePhoneCtx();
    for (const r of [
      req('GET', '/personal/v1/notifications/subscription'),
      req('GET', '/personal/v1/notifications/preferences'),
      req('POST', '/personal/v1/notifications/test', { requestId: 't' }),
    ]) {
      const out = await handlePhoneRoute(ctx, r);
      expect(out.status).toBe(503);
      expect(out.body).toMatchObject({ code: 'NOTICE_UNAVAILABLE' });
    }
  });
});
