/**
 * src/notices.ts — TypeScript port of Java PersonalNoticeService +
 * NtfyNoticeAdapter (AgentCodeService/.../personalaccess/).
 *
 * Owner-side ntfy route registry and bounded delivery state machine, backed
 * by the shared control-plane store kinds below. The service deliberately
 * knows nothing about task contents: the caller supplies only an opaque
 * item id and a probe that answers whether the item is still authorized and
 * unresolved immediately before publishing.
 *
 * Delivery model (mirrors the Java class):
 *  - routes are per-device server-provisioned {server, topicRef, deepLink};
 *    the device never supplies a topic, relay or credential;
 *  - enqueue is idempotent by (device, item, business revision);
 *  - processDue re-checks expiry, route, preferences, quiet window and the
 *    probe BEFORE every publish, then re-checks the route snapshot after;
 *  - auth failures pause the route (PAUSED_AUTH), transport failures retry
 *    with 1m→6h backoff inside retryWindowMillis;
 *  - revokeDevice disables local routing; remote ACL cleanup is out of
 *    scope for the ntfy publish API (ACL administration is a separate
 *    installation-side capability the public ntfy API does not expose).
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fail, hash, isRecord } from './protocol.js';
import type { GatewayStoreView } from './context.js';

export const NOTICE_ROUTE_KIND = 'NOTICE_ROUTE';
export const NOTICE_PREFERENCES_KIND = 'NOTICE_PREFERENCES';
export const NOTICE_DELIVERY_KIND = 'NOTICE_DELIVERY';
export const NOTICE_DEDUPE_KIND = 'NOTICE_DEDUPE';
export const NOTICE_REQUEST_KIND = 'NOTICE_REQUEST';
export const NOTICE_REF_KIND = 'NOTICE_REF';
/** Synthetic inbox item prefix for user-triggered test deliveries. */
export const TEST_ITEM_PREFIX = 'test:';
/** Privacy-preserving fixed body — task content never enters the notice. */
export const FIXED_MESSAGE = '电脑有新的任务消息，打开查看';
export const NOTICE_USER_AGENT = 'Control-Computer (Personal Agent)';

const QUIET_RECHECK_MILLIS = 60_000;
const DEDUPE_RETENTION_MILLIS = 30 * 24 * 60 * 60 * 1000;
const REQUEST_LEDGER_LIMIT = 128;
const DEFAULT_QUEUE_LIMIT = 1000;
const DEFAULT_RETRY_WINDOW_MILLIS = 24 * 60 * 60 * 1000;
const HOST_ID = /^[A-Za-z0-9._~-]{1,128}$/;
const REF_ID = /^[A-Za-z0-9_-]{16,64}$/;
const TOPIC = /^[A-Za-z0-9._-]{1,256}$/;
const TAG = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const PROVIDER = /^[A-Za-z0-9._-]{1,80}$/;
const DEEP_LINK_SCHEME = 'agentcontrol';
const DEEP_LINK_HOST = 'inbox';

// ---------------------------------------------------------------------------
// Settings — env-backed; holds credential env NAMES, never the credentials.
// ---------------------------------------------------------------------------

export interface NoticeSettings {
  enabled: boolean;
  providerRef: string;
  server?: string;
  publishCredentialEnv: string;
  subscribeCredentialEnv: string;
  queueLimit: number;
  retryWindowMillis: number;
}

const envName = (value: string, label: string): string => {
  const v = value.trim();
  if (!ENV_NAME.test(v)) fail('CONFIG_INVALID', 500);
  return v;
};

const noticeOrigin = (value: string): string => {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    fail('NOTICE_CONFIG_INVALID', 500);
  }
  if (url!.protocol !== 'https:' || url!.search !== '' || url!.hash !== '') {
    fail('NOTICE_CONFIG_INVALID', 500);
  }
  return url!.toString().replace(/\/$/, '');
};

const intIn = (raw: string | undefined, fallback: number, min: number, max: number): number => {
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(value) || value < min || value > max) fail('NOTICE_CONFIG_INVALID', 500);
  return value;
};

const NOTICE_ENV = {
  ENABLED: 'DEVICE_GATEWAY_NOTICE_ENABLED',
  PROVIDER: 'DEVICE_GATEWAY_NOTICE_PROVIDER',
  SERVER: 'DEVICE_GATEWAY_NOTICE_SERVER',
  PUBLISH_ENV: 'DEVICE_GATEWAY_NOTICE_PUBLISH_CREDENTIAL_ENV',
  SUBSCRIBE_ENV: 'DEVICE_GATEWAY_NOTICE_SUBSCRIBE_CREDENTIAL_ENV',
  QUEUE_LIMIT: 'DEVICE_GATEWAY_NOTICE_QUEUE_LIMIT',
  RETRY_WINDOW: 'DEVICE_GATEWAY_NOTICE_RETRY_WINDOW_MILLIS',
} as const;

/** Desktop launchers opt into the local central properties file. Keep its
 * credentials in the gateway and only import the keys owned by this channel. */
export const desktopNoticeEnvironment = (env: (name: string) => string | undefined) => {
  const file = env('DEVICE_GATEWAY_NOTICE_PROPERTIES_FILE');
  if (!file) return env;
  let source: string;
  try {
    source = readFileSync(file, 'utf8');
  } catch {
    return env;
  }
  const keys = new Set(['NTFY_SERVER_URL', 'NTFY_PUBLISH_TOKEN', 'NTFY_SUBSCRIBE_TOKEN', NOTICE_ENV.ENABLED]);
  const values = new Map<string, string>();
  for (const line of source.split(/\r?\n/)) {
    const separator = line.indexOf('=');
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim();
    if (keys.has(key)) values.set(key, line.slice(separator + 1).trim());
  }
  const get = (name: string) => env(name) ?? values.get(name);
  const server = get(NOTICE_ENV.SERVER) ?? get('NTFY_SERVER_URL');
  const publish = get(get(NOTICE_ENV.PUBLISH_ENV) ?? 'NTFY_PUBLISH_TOKEN');
  const subscribe = get(get(NOTICE_ENV.SUBSCRIBE_ENV) ?? 'NTFY_SUBSCRIBE_TOKEN');
  const enabled = get(NOTICE_ENV.ENABLED) ?? (server && publish && subscribe && publish !== subscribe ? 'true' : 'false');
  return (name: string): string | undefined => {
    if (name === NOTICE_ENV.SERVER) return server;
    if (name === NOTICE_ENV.ENABLED) return enabled;
    return get(name);
  };
};

/** Disabled by default; an absent channel must never block gateway startup. */
export const noticeSettingsFromEnv = (env: (name: string) => string | undefined): NoticeSettings => {
  const raw = (env(NOTICE_ENV.ENABLED) ?? 'false').trim().toLowerCase();
  if (raw !== 'true' && raw !== 'false') fail('NOTICE_CONFIG_INVALID', 500);
  const settings: NoticeSettings = {
    enabled: raw === 'true',
    providerRef: 'ntfy',
    publishCredentialEnv: 'NTFY_PUBLISH_TOKEN',
    subscribeCredentialEnv: 'NTFY_SUBSCRIBE_TOKEN',
    queueLimit: DEFAULT_QUEUE_LIMIT,
    retryWindowMillis: DEFAULT_RETRY_WINDOW_MILLIS,
  };
  if (!settings.enabled) return settings;
  const provider = (env(NOTICE_ENV.PROVIDER) ?? settings.providerRef).trim();
  if (!PROVIDER.test(provider)) fail('NOTICE_CONFIG_INVALID', 500);
  settings.providerRef = provider;
  settings.publishCredentialEnv = envName(
    env(NOTICE_ENV.PUBLISH_ENV) ?? settings.publishCredentialEnv, NOTICE_ENV.PUBLISH_ENV);
  settings.subscribeCredentialEnv = envName(
    env(NOTICE_ENV.SUBSCRIBE_ENV) ?? settings.subscribeCredentialEnv, NOTICE_ENV.SUBSCRIBE_ENV);
  settings.queueLimit = intIn(env(NOTICE_ENV.QUEUE_LIMIT), DEFAULT_QUEUE_LIMIT, 1, 100_000);
  settings.retryWindowMillis = intIn(
    env(NOTICE_ENV.RETRY_WINDOW), DEFAULT_RETRY_WINDOW_MILLIS, 1_000, DEFAULT_RETRY_WINDOW_MILLIS);
  const server = (env(NOTICE_ENV.SERVER) ?? '').trim();
  if (server === '') fail('NOTICE_CONFIG_INVALID', 500);
  settings.server = noticeOrigin(server);
  return settings;
};

// ---------------------------------------------------------------------------
// ntfy publish adapter — POST {server}/{topic}, fixed body, headers carry the
// route ({Title, Click, Tags}). Publish credential resolves from the
// owner-configured env name at send time.
// ---------------------------------------------------------------------------

export interface PublishResult {
  accepted: boolean;
  authenticationFailed: boolean;
  statusCode: number;
  error?: string;
  acceptedAt: number;
}

const accepted = (statusCode: number, acceptedAt: number): PublishResult =>
  ({ accepted: true, authenticationFailed: false, statusCode, acceptedAt });
const rejected = (statusCode: number, authenticationFailed: boolean, error: string): PublishResult =>
  ({ accepted: false, authenticationFailed, statusCode, error, acceptedAt: 0 });
const publishFailed = (error: string): PublishResult =>
  ({ accepted: false, authenticationFailed: false, statusCode: 0, error, acceptedAt: 0 });

export interface SubscriptionAuth {
  type: 'none' | 'basic' | 'bearer';
  username?: string;
  password?: string;
  token?: string;
}

export type NoticeCredentialProvider = (environmentName: string) => string;

export const noticeCredentialProvider = (env: (name: string) => string | undefined): NoticeCredentialProvider => (name) => {
  const value = env(name);
  if (value === undefined || value.trim() === '') {
    throw new Error(`ntfy credential unavailable: ${name}`);
  }
  return value;
};

const envCredentialProvider = noticeCredentialProvider((name) => process.env[name]);

export interface NoticePublisher {
  publish(topicRef: string, clickUrl: string, tag?: string): Promise<PublishResult>;
}

export const validateNoticeTopic = (topic: string): void => {
  if (!TOPIC.test(topic)) fail('INVALID_REQUEST', 400);
};

const topicEndpoint = (server: string, topic: string): string =>
  `${server.replace(/\/$/, '')}/${encodeURIComponent(topic)}`;

/** Read-side credential handed to the paired device; never the publish credential. */
export const subscriptionAuth = (
  settings: NoticeSettings, credentials: NoticeCredentialProvider,
): SubscriptionAuth => {
  const env = settings.subscribeCredentialEnv;
  if (env === settings.publishCredentialEnv) return { type: 'none' };
  let value: string;
  try {
    value = credentials(env).trim();
  } catch {
    return { type: 'none' };
  }
  if (value === '') return { type: 'none' };
  try {
    if (credentials(settings.publishCredentialEnv).trim() === value) return { type: 'none' };
  } catch {
    // A missing publish credential is handled by the publisher.
  }
  const colon = value.indexOf(':');
  if (colon > 0 && colon < value.length - 1) {
    return { type: 'basic', username: value.slice(0, colon), password: value.slice(colon + 1) };
  }
  return { type: 'bearer', token: value };
};

export class NtfyNoticePublisher implements NoticePublisher {
  constructor(
    private readonly settings: NoticeSettings,
    private readonly credentials: NoticeCredentialProvider = envCredentialProvider,
    private readonly timeoutMillis = 15_000,
  ) {
    if (!settings.enabled || settings.server === undefined) {
      fail('PERSONAL_NOTICE_DISABLED', 409);
    }
  }

  async publish(topicRef: string, clickUrl: string, tag?: string): Promise<PublishResult> {
    validateNoticeTopic(topicRef);
    if (clickUrl.trim() === '' || clickUrl.includes('\n')) fail('INVALID_REQUEST', 400);
    if (tag !== undefined && tag.trim() !== '' && !TAG.test(tag)) fail('INVALID_REQUEST', 400);
    let authorization: string;
    try {
      authorization = `Bearer ${this.credentials(this.settings.publishCredentialEnv)}`;
    } catch {
      return publishFailed('NTFY_PUBLISH_CREDENTIAL_UNAVAILABLE');
    }
    const headers: Record<string, string> = {
      'User-Agent': NOTICE_USER_AGENT,
      Authorization: authorization,
      Title: 'Agent Control',
      Click: clickUrl,
      'Content-Type': 'text/plain; charset=utf-8',
    };
    if (tag !== undefined && tag.trim() !== '') headers.Tags = tag;
    try {
      const response = await fetch(topicEndpoint(this.settings.server!, topicRef), {
        method: 'POST',
        headers,
        body: Buffer.from(FIXED_MESSAGE, 'utf8'),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMillis),
      });
      await response.arrayBuffer().catch(() => undefined);
      if (response.status >= 200 && response.status < 300) {
        return accepted(response.status, Date.now());
      }
      return rejected(response.status,
        response.status === 401 || response.status === 403, `NTFY_HTTP_${response.status}`);
    } catch {
      return publishFailed('NTFY_PUBLISH_IO');
    }
  }
}

// ---------------------------------------------------------------------------
// Records — persisted via the shared store kinds; plain JSON only.
// ---------------------------------------------------------------------------

export interface PairedApnsBinding {
  bindingId: string;
  publishKey: string;
}

export class PairedApnsPublisher {
  constructor(
    private readonly publisherToken: () => string,
    private readonly storeId: string,
    private readonly request: typeof fetch = fetch,
  ) {}

  async publish(route: NoticeRoute, binding: PairedApnsBinding, ref: string, tag?: string): Promise<PublishResult> {
    try {
      const response = await this.request('https://api.steercrew.com/api/daily/v1/paired-notices/deliveries', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.publisherToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...binding, noticeRef: ref, kind: tag ?? 'update',
          personalHostId: route.personalHostId, storeId: this.storeId, deviceGrantId: route.deviceId }),
        redirect: 'error',
        signal: AbortSignal.timeout(25_000),
      });
      if (response.ok) {
        const receipt: unknown = await response.json();
        return isRecord(receipt) && receipt.accepted === true
          ? accepted(response.status, Date.now()) : publishFailed('APNS_RELAY_RECEIPT_INVALID');
      }
      await response.body?.cancel().catch(() => undefined);
      return rejected(response.status, false, `APNS_RELAY_HTTP_${response.status}`);
    } catch {
      return publishFailed('APNS_RELAY_IO');
    }
  }
}

export interface NoticeRoute {
  deviceId: string;
  grantRevision: string;
  providerRef: string;
  server: string;
  topicRef: string;
  subscriberUser?: string;
  apns?: PairedApnsBinding;
  apnsEnabledAt?: number;
  personalHostId: string;
  deepLink: string;
  enabled: boolean;
  paused: boolean;
  pausedReason?: string;
}

export interface NoticePreferences {
  deviceId: string;
  enabled: boolean;
  quietStart: string;
  quietEnd: string;
  lastRequestId?: string;
  lastError?: string;
  lastAcceptedAt: number;
}

export interface NoticeDelivery {
  deliveryId: string;
  itemId: string;
  deviceId: string;
  attempt: number;
  createdAt: number;
  nextAttemptAt: number;
  expiresAt: number;
  acceptedAt: number;
  state: string;
  lastError?: string;
  kind?: string;
  sourceRevision: string;
  ref?: string;
  clickUrl?: string;
}

interface NoticeDedupe {
  deliveryId: string;
  acceptedAt: number;
}

interface NoticePreferenceRequest {
  deviceId: string;
  requestId: string;
  fingerprint: string;
  enabled: boolean;
  quietStart: string;
  quietEnd: string;
  createdAt: number;
}

/** Server-generated opaque, non-executable locator stored once per delivery. */
export interface NoticeRef {
  ref: string;
  deviceId: string;
  itemId: string;
  sourceKey?: string;
  eventKey?: string;
  kind?: string;
  businessRevision: string;
  createdAt: number;
  expiresAt: number;
}

/** Item facts the enqueue caller already holds; never task content. */
export interface NoticeTarget {
  revisionObservedAt?: number;
  itemId: string;
  sourceRevision: string;
  kind?: string;
  sourceKey?: string;
  eventKey?: string;
  expiresAt?: number;
}

export interface NoticeSubscriptionView {
  server: string;
  topic: string;
  clickBase: string;
  auth: { type: string; username?: string; password?: string; token?: string };
  expiresAt?: number;
}

/** Probe verdict immediately before a publish attempt. */
export interface NoticeDecision {
  authorized: boolean;
  resolved: boolean;
}

export const NOTICE_PUBLISHABLE: NoticeDecision = { authorized: true, resolved: false };
export const NOTICE_UNAUTHORIZED: NoticeDecision = { authorized: false, resolved: false };
export const NOTICE_RESOLVED: NoticeDecision = { authorized: true, resolved: true };

export type NoticeProbe = (deviceId: string, itemId: string) => NoticeDecision;

// ---------------------------------------------------------------------------
// PersonalNotices — the state machine. Methods mirror the Java synchronized
// sections through store.transaction(); publish I/O stays outside.
// ---------------------------------------------------------------------------

const TERMINAL = (state: string): boolean =>
  state.startsWith('ACCEPTED') || state.startsWith('SKIPPED') || state.startsWith('EXPIRED')
  || state.startsWith('PAUSED') || state === 'DEVICE_REVOKED' || state === 'DISABLED_BY_DEVICE';

const BACKOFF = (attempt: number): number =>
  Math.min(60_000 * 2 ** Math.max(0, attempt - 1), 6 * 60 * 60 * 1000);

const deliveryId = (device: string, item: string, revision: string): string =>
  hash(`notice-delivery\0${device}\0${item}\0${revision}`);

const deepLink = (personalHostId: string): string =>
  `${DEEP_LINK_SCHEME}://${DEEP_LINK_HOST}?host=${encodeURIComponent(personalHostId)}`;

const noticeTag = (d: { itemId: string; kind?: string }): string | undefined => {
  if (d.itemId.startsWith(TEST_ITEM_PREFIX)) return 'test';
  if (d.kind === 'RESULT_READY') return 'result_ready';
  if (d.kind === 'NEEDS_INPUT' || d.kind === 'ATTENTION_REQUIRED') return 'needs_action';
  return undefined;
};

const requestKey = (device: string, request: string): string => `${device}::${request}`;
const fingerprint = (enabled: boolean, start?: string, end?: string): string =>
  `${enabled}${(start ?? '').trim()}${(end ?? '').trim()}`;

const requireDevice = (value: string): void => {
  if (value.trim() === '') fail('INVALID_REQUEST', 400);
};
const requireItem = (value: string): void => {
  if (value.trim() === '' || value.includes('\n')) fail('INVALID_REQUEST', 400);
};
const requireHost = (value: string): void => {
  if (!HOST_ID.test(value)) fail('INVALID_REQUEST', 400);
};

const normalizeQuiet = (value: string | undefined): string => (value ?? '').trim();
const validateQuiet = (value: string | undefined): void => {
  const v = normalizeQuiet(value);
  if (v === '') return;
  if (!/^\d{2}:\d{2}(:\d{2})?$/.test(v)) fail('INVALID_REQUEST', 400);
  const [h, m, s] = v.split(':').map(Number);
  if (h! > 23 || m! > 59 || (s ?? 0) > 59) fail('INVALID_REQUEST', 400);
};

const secondsOfDayUtc = (value: string): number => {
  const [h, m, s] = value.split(':').map(Number);
  return h! * 3600 + m! * 60 + (s ?? 0);
};

const inQuietWindow = (p: NoticePreferences, now: number): boolean => {
  if (p.quietStart === '' || p.quietEnd === '') return false;
  const start = secondsOfDayUtc(p.quietStart);
  const end = secondsOfDayUtc(p.quietEnd);
  const current = Math.floor(now / 1000) % 86400;
  if (start === end) return true;
  return start < end
    ? current >= start && current < end
    : current >= start || current < end;
};

export class PersonalNotices {
  constructor(
    private readonly settings: NoticeSettings,
    private readonly store: GatewayStoreView,
    private readonly publisher: NoticePublisher,
    private readonly subscribeCredentials: () => SubscriptionAuth =
      () => ({ type: 'none' }),
    private readonly now: () => number = () => Date.now(),
    private readonly apnsPublisher?: PairedApnsPublisher,
  ) {
    if (!settings.enabled || settings.server === undefined) {
      fail('PERSONAL_NOTICE_DISABLED', 409);
    }
  }

  // ---- routes / subscription ----------------------------------------------

  private route(deviceId: string): NoticeRoute | undefined {
    const route = this.store.get<NoticeRoute>(NOTICE_ROUTE_KIND, deviceId);
    if (route?.apns && route.apnsEnabledAt === undefined) {
      // Existing installations predate the opt-in timestamp. Start their
      // replay window once, including when the first access is a retry.
      route.apnsEnabledAt = this.now();
      this.store.put(NOTICE_ROUTE_KIND, deviceId, route);
    }
    return route;
  }

  /** Create or rebind the per-device route; keeps topic and opt-in flags. */
  provisionRoute(deviceId: string, grantRevision: string, personalHostId: string): NoticeRoute {
    requireDevice(deviceId);
    requireHost(personalHostId);
    return this.store.transaction(() => {
      const existing = this.route(deviceId);
      if (existing !== undefined && grantRevision === existing.grantRevision) return existing;
      const stale = existing !== undefined && existing.pausedReason === 'DEVICE_REVOKED';
      const route: NoticeRoute = {
        deviceId,
        grantRevision: grantRevision.trim() === '' ? fail('INVALID_REQUEST', 400) : grantRevision,
        providerRef: this.settings.providerRef,
        server: this.settings.server!,
        topicRef: existing?.topicRef ?? `pac-${randomBytes(24).toString('base64url')}`,
        ...(existing?.subscriberUser !== undefined ? { subscriberUser: existing.subscriberUser } : {}),
        ...(existing?.apns !== undefined && !stale ? { apns: existing.apns, apnsEnabledAt: existing.apnsEnabledAt } : {}),
        personalHostId,
        deepLink: deepLink(personalHostId),
        enabled: existing?.enabled === true && !stale,
        paused: existing?.paused === true && !stale,
        ...(stale || existing?.pausedReason === undefined ? {} : { pausedReason: existing.pausedReason }),
      };
      this.store.put(NOTICE_ROUTE_KIND, deviceId, route);
      return route;
    });
  }

  /** Device subscription read with first-use provisioning; server owns the topic. */
  subscription(deviceId: string, grantRevision: string, personalHostId: string): NoticeSubscriptionView {
    const route = this.provisionRoute(deviceId, grantRevision, personalHostId);
    return this.subscriptionView(route);
  }

  bindApns(deviceId: string, grantRevision: string, personalHostId: string,
           binding: PairedApnsBinding, requestId: string): void {
    if (this.apnsPublisher === undefined) fail('NOTICE_UNAVAILABLE', 503);
    if (requestId.length < 1 || requestId.length > 200 ||
        ![binding.bindingId, binding.publishKey].every((value) => /^[a-f0-9]{64}$/.test(value))) {
      fail('INVALID_REQUEST', 400);
    }
    this.store.transaction(() => {
      const route = this.provisionRoute(deviceId, grantRevision, personalHostId);
      if (route.apnsEnabledAt === undefined || route.apns?.bindingId !== binding.bindingId || route.apns?.publishKey !== binding.publishKey) {
        this.store.put(NOTICE_ROUTE_KIND, deviceId, { ...route, apns: binding, apnsEnabledAt: route.apnsEnabledAt ?? this.now() });
      }
      const prefs = this.preferences(deviceId);
      if (!prefs.enabled || !route.enabled || route.paused) {
        this.updatePreferences(deviceId, requestId, true, prefs.quietStart, prefs.quietEnd);
      }
    });
  }

  private subscriptionView(route: NoticeRoute): NoticeSubscriptionView {
    const auth = this.subscribeCredentials();
    const out: NoticeSubscriptionView = {
      server: route.server,
      topic: route.topicRef,
      clickBase: route.deepLink,
      auth: { type: auth.type },
    };
    if (auth.type === 'basic') {
      out.auth.username = auth.username;
      out.auth.password = auth.password;
    } else if (auth.type === 'bearer') {
      out.auth.token = auth.token;
    }
    return out;
  }

  /** Rebind a still-valid route after a device grant revision bump. */
  rebindRouteGrant(deviceId: string, grantRevision: string): boolean {
    requireDevice(deviceId);
    return this.store.transaction(() => {
      const route = this.route(deviceId);
      if (route === undefined || grantRevision === route.grantRevision) return false;
      route.grantRevision = grantRevision;
      this.store.put(NOTICE_ROUTE_KIND, deviceId, route);
      return true;
    });
  }

  routes(max: number): NoticeRoute[] {
    return this.store.list<NoticeRoute>(NOTICE_ROUTE_KIND).slice(0, max);
  }

  routeInfo(deviceId: string): NoticeRoute | undefined {
    requireDevice(deviceId);
    const route = this.route(deviceId);
    return route === undefined ? undefined : { ...route };
  }

  // ---- preferences ----------------------------------------------------------

  preferences(deviceId: string): NoticePreferences {
    requireDevice(deviceId);
    return this.store.transaction(() => {
      const p = this.store.get<NoticePreferences>(NOTICE_PREFERENCES_KIND, deviceId);
      return p ?? { deviceId, enabled: false, quietStart: '', quietEnd: '', lastAcceptedAt: 0 };
    });
  }

  /** Device-facing preference mutation; the body carries no provider/topic fields. */
  updatePreferences(
    deviceId: string, requestId: string,
    enabled: boolean, quietStart?: string, quietEnd?: string,
  ): NoticePreferences {
    requireDevice(deviceId);
    if (requestId.trim() === '' || requestId.length > 200) fail('INVALID_REQUEST', 400);
    validateQuiet(quietStart);
    validateQuiet(quietEnd);
    const fp = fingerprint(enabled, quietStart, quietEnd);
    const key = requestKey(deviceId, requestId);
    return this.store.transaction(() => {
      const prior = this.store.get<NoticePreferenceRequest>(NOTICE_REQUEST_KIND, key);
      if (prior !== undefined) {
        if (prior.fingerprint !== fp) fail('REQUEST_ID_REUSE', 409);
        return {
          deviceId, enabled: prior.enabled,
          quietStart: prior.quietStart, quietEnd: prior.quietEnd,
          lastRequestId: requestId, lastAcceptedAt: 0,
        };
      }
      const route = this.route(deviceId);
      if (enabled && route === undefined) fail('NOTICE_ROUTE_NOT_CONFIGURED', 409);
      const current = this.preferences(deviceId);
      current.enabled = enabled;
      current.quietStart = normalizeQuiet(quietStart);
      current.quietEnd = normalizeQuiet(quietEnd);
      current.lastRequestId = requestId;
      current.lastError = undefined;
      this.store.put(NOTICE_PREFERENCES_KIND, deviceId, current);
      const ledger: NoticePreferenceRequest = {
        deviceId, requestId, fingerprint: fp, enabled,
        quietStart: current.quietStart, quietEnd: current.quietEnd,
        createdAt: this.now(),
      };
      this.store.put(NOTICE_REQUEST_KIND, key, ledger);
      this.trimRequestLedger(deviceId);
      if (route !== undefined) {
        if (enabled && !route.enabled && route.apns) route.apnsEnabledAt = this.now();
        route.enabled = enabled;
        if (enabled) {
          route.paused = false;
          route.pausedReason = undefined;
        }
        this.store.put(NOTICE_ROUTE_KIND, deviceId, route);
      }
      if (!enabled) this.disableQueued(deviceId, 'DISABLED_BY_DEVICE');
      return current;
    });
  }

  /** Java noticePreferencesView shape — route facts merged onto prefs. */
  preferencesView(deviceId: string): Record<string, unknown> {
    const p = this.preferences(deviceId);
    const route = this.routeInfo(deviceId);
    return {
      enabled: p.enabled,
      quietStart: p.quietStart,
      quietEnd: p.quietEnd,
      lastAcceptedAt: p.lastAcceptedAt,
      lastError: p.lastError ?? null,
      route: {
        configured: route !== undefined,
        enabled: route?.enabled === true,
        paused: route?.paused === true,
        pausedReason: route?.pausedReason ?? null,
      },
    };
  }

  // ---- refs ----------------------------------------------------------------

  ref(deviceId: string, refValue: string): NoticeRef | undefined {
    requireDevice(deviceId);
    if (!REF_ID.test(refValue)) fail('INVALID_REQUEST', 400);
    const record = this.store.get<NoticeRef>(NOTICE_REF_KIND, refValue);
    if (record === undefined || record.deviceId !== deviceId) return undefined;
    return record;
  }

  // ---- enqueue / delivery state machine -------------------------------------

  /**
   * Idempotent by (device, item, business revision); never carries business
   * content. A repeated or replayed revision returns the original delivery;
   * a new business revision may notify again.
   */
  enqueue(deviceId: string, target: NoticeTarget): NoticeDelivery | undefined {
    requireDevice(deviceId);
    requireItem(target.itemId);
    const revision = target.sourceRevision;
    const id = deliveryId(deviceId, target.itemId, revision);
    return this.store.transaction(() => {
      const acceptedMark = this.store.get<NoticeDedupe>(NOTICE_DEDUPE_KIND, id);
      const now = this.now();
      if (acceptedMark !== undefined && acceptedMark.acceptedAt > 0
          && acceptedMark.acceptedAt + DEDUPE_RETENTION_MILLIS >= now) {
        return {
          deliveryId: id, itemId: target.itemId, deviceId, attempt: 0,
          createdAt: 0, nextAttemptAt: 0, expiresAt: 0,
          acceptedAt: acceptedMark.acceptedAt, state: 'ACCEPTED',
          kind: target.kind, sourceRevision: revision,
        };
      }
      const existing = this.store.get<NoticeDelivery>(NOTICE_DELIVERY_KIND, id);
      if (existing !== undefined) return existing;
      const route = this.route(deviceId);
      if (route === undefined || !route.enabled || route.paused) return undefined;
      if (route.apns && target.revisionObservedAt !== undefined &&
          target.revisionObservedAt < (route.apnsEnabledAt ?? 0)) return undefined;
      // Queue cap: bounded window, drop non-ACCEPTED terminal rows first.
      let deliveries = this.store.list<NoticeDelivery>(NOTICE_DELIVERY_KIND)
        .slice(0, this.settings.queueLimit + 1);
      for (const old of deliveries) {
        if (TERMINAL(old.state) && old.state !== 'ACCEPTED') {
          this.store.delete(NOTICE_DELIVERY_KIND, old.deliveryId);
        }
      }
      deliveries = this.store.list<NoticeDelivery>(NOTICE_DELIVERY_KIND)
        .slice(0, this.settings.queueLimit + 1);
      if (deliveries.filter((old) => !TERMINAL(old.state)).length >= this.settings.queueLimit) {
        return undefined;
      }
      const ref: NoticeRef = {
        ref: randomBytes(16).toString('base64url'),
        deviceId, itemId: target.itemId,
        ...(target.sourceKey !== undefined ? { sourceKey: target.sourceKey } : {}),
        ...(target.eventKey !== undefined ? { eventKey: target.eventKey } : {}),
        ...(target.kind !== undefined ? { kind: target.kind } : {}),
        businessRevision: revision,
        createdAt: now,
        expiresAt: (target.expiresAt ?? 0) > 0 ? target.expiresAt! : now + DEDUPE_RETENTION_MILLIS,
      };
      this.store.put(NOTICE_REF_KIND, ref.ref, ref);
      const delivery: NoticeDelivery = {
        deliveryId: id, itemId: target.itemId, deviceId, attempt: 0,
        createdAt: now, nextAttemptAt: now,
        expiresAt: now + this.settings.retryWindowMillis,
        acceptedAt: 0, state: 'QUEUED',
        ...(target.kind !== undefined ? { kind: target.kind } : {}),
        sourceRevision: revision,
        ref: ref.ref,
        clickUrl: `${route.deepLink}&notice=${ref.ref}`,
      };
      this.store.put(NOTICE_DELIVERY_KIND, id, delivery);
      return delivery;
    });
  }

  /** Process at most `max` due entries; the caller schedules this on a cadence. */
  async processDue(max: number, probe: NoticeProbe): Promise<number> {
    if (max < 1) fail('INVALID_REQUEST', 400);
    const now = this.now();
    const due = this.store.transaction(() =>
      this.store.list<NoticeDelivery>(NOTICE_DELIVERY_KIND)
        .slice(0, this.settings.queueLimit + 1)
        .filter((d) => !TERMINAL(d.state) && d.nextAttemptAt <= now)
        .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt)
        .slice(0, max)
        .map((d) => d.deliveryId));
    let processed = 0;
    for (const id of due) {
      await this.processOne(id, probe);
      processed++;
    }
    return processed;
  }

  private async processOne(id: string, probe: NoticeProbe): Promise<void> {
    const now = this.now();
    const admitted = this.store.transaction(() => {
      const d = this.store.get<NoticeDelivery>(NOTICE_DELIVERY_KIND, id);
      if (d === undefined || TERMINAL(d.state) || d.nextAttemptAt > now) return undefined;
      if (now >= d.expiresAt) {
        this.finish(d, 'EXPIRED');
        return undefined;
      }
      const route = this.route(d.deviceId);
      if (route === undefined || !route.enabled || route.paused) {
        this.finish(d, 'SKIPPED_ROUTE');
        return undefined;
      }
      if (route.apnsEnabledAt !== undefined && d.createdAt < route.apnsEnabledAt) {
        this.finish(d, 'SKIPPED_ROUTE');
        return undefined;
      }
      const p = this.preferences(d.deviceId);
      if (!p.enabled) {
        this.finish(d, 'SKIPPED_DISABLED');
        return undefined;
      }
      if (inQuietWindow(p, now)) {
        d.state = 'DEFERRED_QUIET';
        d.nextAttemptAt = Math.min(d.expiresAt, now + QUIET_RECHECK_MILLIS);
        this.store.put(NOTICE_DELIVERY_KIND, d.deliveryId, d);
        return undefined;
      }
      return { delivery: d, route: { ...route } };
    });
    if (admitted === undefined) return;
    const decision = probe(admitted.delivery.deviceId, admitted.delivery.itemId);
    if (!decision.authorized) {
      this.store.transaction(() => {
        const current = this.store.get<NoticeDelivery>(NOTICE_DELIVERY_KIND, id);
        if (current !== undefined && !TERMINAL(current.state)) this.finish(current, 'SKIPPED_UNAUTHORIZED');
      });
      return;
    }
    if (decision.resolved) {
      this.store.transaction(() => {
        const current = this.store.get<NoticeDelivery>(NOTICE_DELIVERY_KIND, id);
        if (current !== undefined && !TERMINAL(current.state)) this.finish(current, 'SKIPPED_RESOLVED');
      });
      return;
    }
    let result: PublishResult;
    try {
      const click = admitted.delivery.clickUrl ?? admitted.route.deepLink;
      const tag = noticeTag(admitted.delivery);
      if (admitted.route.apns === undefined) {
        result = await this.publisher.publish(admitted.route.topicRef, click, tag);
      } else if (this.apnsPublisher !== undefined && admitted.delivery.ref !== undefined) {
        result = await this.apnsPublisher.publish(admitted.route, admitted.route.apns, admitted.delivery.ref, tag);
      } else {
        result = publishFailed('APNS_RELAY_UNAVAILABLE');
      }
    } catch {
      result = publishFailed('NOTICE_PUBLISH_TRANSPORT');
    }
    this.store.transaction(() => {
      const current = this.store.get<NoticeDelivery>(NOTICE_DELIVERY_KIND, id);
      if (current === undefined) return;
      const currentRoute = this.route(current.deviceId);
      // A revoke or route replacement wins over an in-flight publish.
      if (currentRoute === undefined || !currentRoute.enabled || currentRoute.paused
          || currentRoute.topicRef !== admitted.route.topicRef
          || currentRoute.deepLink !== admitted.route.deepLink
          || currentRoute.apns?.bindingId !== admitted.route.apns?.bindingId
          || currentRoute.grantRevision !== admitted.route.grantRevision) {
        if (!TERMINAL(current.state)) this.finish(current, 'SKIPPED_ROUTE_CHANGED');
        return;
      }
      const p = this.preferences(current.deviceId);
      if (result.accepted) {
        current.acceptedAt = result.acceptedAt;
        current.state = 'ACCEPTED';
        current.lastError = undefined;
        this.store.put(NOTICE_DEDUPE_KIND, id, { deliveryId: id, acceptedAt: result.acceptedAt });
        p.lastAcceptedAt = result.acceptedAt;
        p.lastError = undefined;
        this.store.put(NOTICE_DELIVERY_KIND, id, current);
        this.store.put(NOTICE_PREFERENCES_KIND, p.deviceId, p);
        this.trimDedupe();
        return;
      }
      current.attempt++;
      current.lastError = result.error;
      if (result.authenticationFailed) {
        currentRoute.enabled = false;
        currentRoute.paused = true;
        currentRoute.pausedReason = 'AUTHENTICATION_FAILED';
        this.store.put(NOTICE_ROUTE_KIND, currentRoute.deviceId, currentRoute);
        current.state = 'PAUSED_AUTH';
      } else if (this.now() >= current.expiresAt || this.now() + BACKOFF(current.attempt) >= current.expiresAt) {
        current.state = 'EXPIRED';
      } else {
        current.state = 'RETRY_WAIT';
        current.nextAttemptAt = this.now() + BACKOFF(current.attempt);
      }
      this.store.put(NOTICE_DELIVERY_KIND, id, current);
    });
  }

  /** Local disable + queue flush; remote ACL admin is out of scope here. */
  revokeDevice(deviceId: string): void {
    requireDevice(deviceId);
    this.store.transaction(() => {
      const route = this.route(deviceId);
      if (route === undefined) return;
      route.enabled = false;
      route.paused = true;
      route.pausedReason = 'DEVICE_REVOKED';
      delete route.apns;
      this.disableQueued(deviceId, 'DEVICE_REVOKED');
      this.store.put(NOTICE_ROUTE_KIND, deviceId, route);
    });
  }

  private disableQueued(deviceId: string, state: string): void {
    for (const d of this.store.list<NoticeDelivery>(NOTICE_DELIVERY_KIND)
      .slice(0, this.settings.queueLimit + 1)) {
      if (d.deviceId === deviceId && !TERMINAL(d.state)) this.finish(d, state);
    }
  }

  private finish(d: NoticeDelivery, state: string): void {
    d.state = state;
    d.nextAttemptAt = 0;
    this.store.put(NOTICE_DELIVERY_KIND, d.deliveryId, d);
  }

  private trimRequestLedger(deviceId: string): void {
    const owned = this.store.list<NoticePreferenceRequest>(NOTICE_REQUEST_KIND)
      .filter((r) => r.deviceId === deviceId)
      .sort((a, b) => a.createdAt - b.createdAt);
    while (owned.length > REQUEST_LEDGER_LIMIT) {
      const old = owned.shift()!;
      this.store.delete(NOTICE_REQUEST_KIND, requestKey(old.deviceId, old.requestId));
    }
  }

  private trimDedupe(): void {
    const cutoff = this.now() - DEDUPE_RETENTION_MILLIS;
    let markers = this.store.list<NoticeDedupe>(NOTICE_DEDUPE_KIND)
      .slice(0, this.settings.queueLimit + 1);
    for (const marker of markers) {
      if (marker.acceptedAt < cutoff) this.store.delete(NOTICE_DEDUPE_KIND, marker.deliveryId);
    }
    markers = this.store.list<NoticeDedupe>(NOTICE_DEDUPE_KIND)
      .slice(0, this.settings.queueLimit + 1)
      .sort((a, b) => a.acceptedAt - b.acceptedAt);
    while (markers.length > this.settings.queueLimit) {
      const old = markers.shift()!;
      this.store.delete(NOTICE_DEDUPE_KIND, old.deliveryId);
    }
    const now = this.now();
    for (const ref of this.store.list<NoticeRef>(NOTICE_REF_KIND)
      .slice(0, this.settings.queueLimit + 1)) {
      if (ref.expiresAt > 0 && ref.expiresAt < now) {
        this.store.delete(NOTICE_REF_KIND, ref.ref);
      }
    }
  }
}
