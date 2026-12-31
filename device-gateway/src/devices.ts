/**
 * Devices — port of the Java PersonalAccessService onto the generic
 * kind→payload GatewayStore. Satisfies the `GatewayAuth` contract in
 * context.ts: every public method returns the Java view object shape as a
 * plain JSON-ready object (pairingView/deviceView/issued/host/ownerStatus/
 * invitation), with grantRevision serialized as a STRING.
 *
 * Lifecycle state lives on the pairing/device records themselves
 * (fingerprint, requestId binding, envelope, refreshRequestId,
 * previousRefreshHash, recoverUntil, accessHash/refreshHash/spentRefresh) —
 * there are no specialized idempotency/recovery/token tables.
 *
 * Record payloads never persist `sessions` (Java write-only field derived on
 * read by normalize()); the personal_scope_v2_* triggers enforce that.
 */
import { workspaceAllowed } from './workspace-groups.js';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import {
  constantEqual,
  exact,
  fail,
  GatewayError,
  hash,
  id,
  normalizeScope,
  permitsLaunch,
  launchScopeKey,
  allowsEngineControl,
  localTaskEngineKey,
  scopeContains,
  seal,
  secret,
  text,
  unseal,
  type Device,
  type DeviceRequest,
  launchedTaskKeys,
  type Host,
  type Invite,
  type LaunchScope,
  type LocalScheduleGrant,
  type Pairing,
  type Resource,
  type ScopeChange,
  type ScopeRecord,
} from './protocol.js';
import type { GatewayStore } from './store.js';
import {
  OWNER_PHONE_ACTIONS,
  acs,
  MAX_LAUNCH_SCOPES, checkedLaunchScopes,
  checkedResources,
  validLaunchScope,
  validateResourceActions,
  validateScope,
} from './scope.js';

export const ACCESS_TTL = 300_000;
export const RECOVERY_TTL = 120_000;
/** Pairing invitations are carried to a person and entered by hand; the
 *  recovery window above is for machine retries, not for humans. */
export const INVITE_TTL = 30 * 60_000;
export const FAMILY_TTL = 30 * 86_400_000;
export const IDLE_TTL = 7 * 86_400_000;

const MAX_ACTIVE_DEVICES = 10;
const MAX_PENDING_INVITES = 4;
const MAX_PENDING_DISCOVERY = 8;
const SCOPE_HISTORY_LIMIT = 128;
const SCOPE_RESOURCE_LIMIT = 100;
const SPENT_REFRESH_LIMIT = 4096;

const KEY_CHECK_PLAINTEXT = 'host-key-check';
const POLL_PATTERN = /^[0-9a-f]{64}$/;
const REVISION_PATTERN = /^[1-9][0-9]{0,18}$/;

type Json = Record<string, unknown>;
type KeySource = Uint8Array | (() => Uint8Array) | (() => Uint8Array | undefined);

const sortedActions = (actions: string[] | undefined): string[] =>
  [...new Set(actions ?? [])].sort();

/** Deterministic canonicalization for scope-change/invitation fingerprints. */
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object' && value.constructor === Object) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonical(v);
    }
    return out;
  }
  return value;
};

const scopeFingerprint = (value: unknown): string => hash(JSON.stringify(canonical(value)));

const exactHttps = (value: string): string => {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname === '' || url.username !== ''
    || url.password !== '' || url.search !== '' || url.hash !== ''
    || !(url.pathname === '' || url.pathname === '/')) {
    throw new Error('Exact HTTPS origin required');
  }
  return value.replace(/\/$/, '');
};

export class Devices {
  private readonly keyFn: () => Uint8Array | undefined;
  private readonly previousKeyFn: () => Uint8Array | undefined;
  private readonly clock: () => number;
  private readonly origin: string;
  private alternateOrigins: string[];
  private readonly expectedStoreId?: string;
  private storeId = '';
  /** Volatile last-contact per deviceGrantId — online presence is a live
   *  fact, not durable state: a gateway restart honestly reports "unknown"
   *  until the phone calls in again. */
  private readonly seen = new Map<string, number>();
  private currentOwner?: (deviceId: string) => string | undefined;

  setPhoneOwner(resolve: (deviceId: string) => string | undefined): void {
    this.currentOwner = resolve;
  }

  /** Resolve on each request, including rechecks from background operations.
   * Keep the stored scope unchanged so catalog sync cannot persist derived access. */
  private effective(d: Device): Device {
    if (!this.currentOwner || d.ownerDefaults === false || !d.actions?.includes('OBSERVE')) return d;
    const owner = this.currentOwner(d.id);
    if (!owner || this.store.get<string>('history-owner', d.id) !== owner) return d;
    // Older automatic grants kept an owner binding when the last worker went away.
    // Merely having LAUNCH or a matching device label is never sufficient.
    if (d.ownerDefaults !== true && !d.memberPaired && d.terminalOwner !== owner) return d;
    const actions = new Set([...d.actions, ...OWNER_PHONE_ACTIONS]);
    return { ...d, ownerPhone: true, actions: [...actions].sort() };
  }

  /**
   * Java constructor shape: (store, key[, previousKey], storeId, origin, clock).
   * storeId/origin/clock are optional: a provided storeId is enforced against
   * the persisted host record (HOST_IDENTITY_CHANGED 503 on mismatch);
   * when absent the persisted host storeId (or a generated one) is used.
   */
  constructor(
    private readonly store: GatewayStore,
    sealKey: KeySource,
    previousSealKey?: KeySource,
    storeId?: string,
    origin?: string,
    clock?: () => number,
    private pairingAutoApprove = false,
    alternateOrigins: string[] = [],
  ) {
    this.keyFn = typeof sealKey === 'function' ? sealKey : () => sealKey;
    this.previousKeyFn = typeof previousSealKey === 'function'
      ? previousSealKey
      : () => previousSealKey as Uint8Array | undefined;
    this.clock = clock ?? (() => Date.now());
    this.origin = origin === undefined ? '' : exactHttps(origin);
    // Ordered after the primary origin; phones probe the whole list and use
    // whichever connects (LAN vs tailnet needs no user decision).
    this.alternateOrigins = alternateOrigins.map(exactHttps)
      .filter((o) => o !== this.origin);
    this.expectedStoreId = storeId;
    this.ensureHost();
  }

  /** Live network facts change after boot: DHCP leases move and tailnet
   *  joins/leaves at runtime. Refreshing here keeps fresh invites, the
   *  mDNS alternates, and the host view honest without a gateway restart. */
  setAlternateOrigins(origins: string[]): void {
    this.alternateOrigins = origins.map(exactHttps)
      .filter((o) => o !== this.origin);
  }

  /** The full dialable candidate set a phone probes, best-first: primary
   *  origin then live alternates (Bonjour name, LAN IPv4s, tailnet). The
   *  member directory publishes this same list so member phones reach the
   *  host direct before paying for the relay. */
  dialOrigins(): string[] {
    return this.origin === '' ? [] : [this.origin, ...this.alternateOrigins];
  }

  private now(): number {
    return this.clock();
  }

  private key(): Uint8Array {
    const key = this.keyFn();
    if (key == null || key.length !== 32) {
      throw new Error('personal access seal key must be 256 bits');
    }
    return key;
  }

  private sealJson(value: unknown): string {
    return seal(JSON.stringify(value), this.key(), this.storeId);
  }

  private unsealJson<T>(envelope: string): T {
    return JSON.parse(this.unseal(envelope)) as T;
  }

  private unseal(envelope: string): string {
    try {
      return unseal(envelope, this.key(), this.storeId);
    } catch (error) {
      const previous = this.previousKeyFn();
      if (previous != null && previous.length === 32) {
        return unseal(envelope, previous, this.storeId);
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Host identity / key check (Java constructor bootstrap + Host record)
  // -------------------------------------------------------------------------

  /**
   * Contract entry point (GatewayAuth.ensureHost): run the Java constructor
   * bootstrap idempotently. Use hostRecord() when the record itself is needed.
   */
  ensureHost(): void {
    this.bootstrapHost();
  }

  /** Current persisted host record (Java store.get 'host'/'identity'). */
  hostRecord(): Host {
    return this.requireHost();
  }

  /**
   * Java constructor bootstrap: create or verify the 'host'/'identity' record,
   * verify seal-key continuity via keyCheck, then upgrade every scoped record
   * under the same transaction.
   */
  private bootstrapHost(): Host {
    return this.store.transaction(() => {
      let h = this.store.get<Host>('host', 'identity');
      if (h == null) {
        h = {
          id: randomUUID(),
          storeId: this.expectedStoreId ?? `pa-${secret()}`,
        };
        this.storeId = h.storeId;
        h.keyCheck = seal(KEY_CHECK_PLAINTEXT, this.key(), h.storeId);
        this.store.put('host', 'identity', h);
      } else {
        this.storeId = h.storeId;
        if (this.expectedStoreId !== undefined && this.expectedStoreId !== h.storeId) {
          fail('HOST_IDENTITY_CHANGED', 503);
        }
        if (!this.keyCheckOk()) {
          const previous = this.previousKeyFn();
          let rotated = false;
          if (previous != null && previous.length === 32) {
            try {
              if (unseal(h.keyCheck!, previous, h.storeId) === KEY_CHECK_PLAINTEXT) {
                h.keyCheck = seal(KEY_CHECK_PLAINTEXT, this.key(), h.storeId);
                this.store.put('host', 'identity', h);
                rotated = true;
              }
            } catch { /* previous key does not match either */ }
          }
          if (!rotated) fail('STORE_KEY_INVALID', 500);
        }
      }
      // Upgrade under the same transaction — a previous binary cannot
      // silently drop new scope restrictions.
      for (const value of this.store.list<Invite>('invite')) this.putScope('invite', value.id, value);
      for (const value of this.store.list<Pairing>('pairing')) this.putScope('pairing', value.id, value);
      for (const value of this.store.list<Device>('device')) this.putScope('device', value.id, value);
      return h;
    });
  }

  /** True when the persisted keyCheck unseals with the current key. */
  keyCheckOk(): boolean {
    const h = this.store.get<Host>('host', 'identity');
    if (h?.keyCheck == null) return false;
    try {
      return unseal(h.keyCheck, this.key(), h.storeId) === KEY_CHECK_PLAINTEXT;
    } catch {
      return false;
    }
  }

  private requireHost(): Host {
    const h = this.store.get<Host>('host', 'identity');
    if (h == null) fail('HOST_IDENTITY_CHANGED', 503);
    return h;
  }

  // -------------------------------------------------------------------------
  // Invitations (owner-facing)
  // -------------------------------------------------------------------------

  invitation(requestId: string, sessions: string[], actions: string[], fingerprint: string): Json {
    validateScope(sessions, actions);
    return this.invitationScoped(
      requestId, acs(this.storeId, sessions), [], actions, fingerprint,
      scopeFingerprint([sessions, sortedActions(actions)]),
    );
  }

  invitationResources(
    requestId: string,
    resources: Resource[],
    launchScopes: LaunchScope[],
    actions: string[],
    fingerprint: string,
  ): Json {
    const checked = checkedResources(this.storeId, resources);
    const launches = checkedLaunchScopes(launchScopes);
    validateResourceActions(checked, launches, actions);
    return this.invitationScoped(
      requestId, checked, launches, actions, fingerprint,
      scopeFingerprint([checked, launches, sortedActions(actions)]),
    );
  }

  /** Owner read-only recovery: never cleanup, recreate, rotate secrets, or extend TTL. */
  invitationById(requestId: string): Json {
    id(requestId);
    const invite = this.store.get<Invite>('invite', requestId);
    if (invite == null) fail('NOT_FOUND', 404);
    if (invite.expiresAt <= this.now()) fail('PAIRING_EXPIRED', 410);
    if (!invite.envelope) fail('PAIRING_RECOVERY_UNAVAILABLE', 409);
    return this.unsealJson<Json>(invite.envelope);
  }

  private invitationScoped(
    requestId: string,
    resources: Resource[],
    launches: LaunchScope[],
    actions: string[],
    fingerprint: string,
    fp: string,
  ): Json {
    id(requestId);
    return this.store.transaction(() => {
      this.cleanup();
      const old = this.store.get<Invite>('invite', requestId);
      if (old != null) {
        if (fp !== old.fingerprint) fail('IDEMPOTENCY_PAYLOAD_MISMATCH', 409);
        if (old.expiresAt <= this.now()) fail('PAIRING_EXPIRED', 410);
        return this.unsealJson<Json>(old.envelope!);
      }
      // A never-claimed invite holds a slot yet proves nothing — supersede it
      // so a fresh QR always unsticks the owner after abandoned attempts.
      for (const item of this.store.list<Invite>('invite')) {
        if (item.requestId == null && item.expiresAt > this.now()) {
          item.expiresAt = this.now();
          this.putScope('invite', item.id, item);
        }
      }
      let pending = 0;
      for (const item of this.store.list<Invite>('invite')) {
        if (item.expiresAt <= this.now()) continue;
        const state = item.requestId == null ? undefined : this.store.get<Pairing>('pairing', item.requestId)?.state;
        if (state !== 'REDEEMED' && state !== 'REJECTED') pending++;
      }
      if (pending >= MAX_PENDING_INVITES) fail('PAIRING_LIMIT', 429);
      const value: Invite = {
        id: requestId,
        expiresAt: this.now() + INVITE_TTL,
        resources,
        launchScopes: launches,
        actions: sortedActions(actions),
        fingerprint: fp,
      };
      const inviteSecret = secret();
      value.secretHash = hash(inviteSecret);
      const host = this.requireHost();
      const out: Json = {
        schemaVersion: 'personal-pairing-invite/1',
        origin: this.origin,
        ...(this.alternateOrigins.length === 0 ? {}
          : { origins: [this.origin, ...this.alternateOrigins] }),
        personalHostId: host.id,
        storeId: this.storeId,
        inviteId: value.id,
        inviteSecret,
        pairingCode: hash(`link-pairing-code:${inviteSecret}`).slice(0, 16).toUpperCase().match(/.{4}/g)!.join("-"),
        expiresAt: value.expiresAt,
        certificateSha256: fingerprint,
      };
      value.envelope = this.sealJson(out);
      this.putScope('invite', value.id, value);
      return out;
    });
  }

  // -------------------------------------------------------------------------
  // Pairing (device-facing)
  // -------------------------------------------------------------------------

  request(body: Json): Json {
    return this.requestInvitation(body, false);
  }

  private requestInvitation(body: Json, needsApproval: boolean): Json {
    const rid = text(body, 'pairingRequestId');
    const inviteId = text(body, 'inviteId');
    const poll = text(body, 'pollingSecretHash');
    id(rid);
    id(inviteId);
    const installation = text(body, 'installationId');
    id(installation);
    const label = text(body, 'label');
    if (label.length > 80 || !POLL_PATTERN.test(poll)) fail('INVALID_REQUEST', 400);
    return this.store.transaction(() => {
      const i = this.store.get<Invite>('invite', inviteId);
      if (i != null) normalizeScope(i, this.storeId);
      if (i == null || !constantEqual(i.secretHash, hash(text(body, 'inviteSecret')))) {
        fail('PAIRING_UNAUTHORIZED', 401);
      }
      if (i.expiresAt <= this.now()) fail('PAIRING_EXPIRED', 410);
      const fp = hash(JSON.stringify([inviteId, installation, label, poll]));
      const previous = this.store.get<Pairing>('pairing', rid);
      if (previous != null) {
        if (fp !== previous.fingerprint) fail('IDEMPOTENCY_PAYLOAD_MISMATCH', 409);
        return this.pairingView(previous);
      }
      if (i.requestId != null) fail('INVITATION_BOUND', 409);
      // App scans always approve. A code presented by the nearby-device flow
      // can also require an explicit decision, depending on the owner setting.
      if (!needsApproval) this.requireDeviceSlot();
      i.requestId = rid;
      this.putScope('invite', i.id, i);
      const p: Pairing = {
        id: rid,
        inviteId: i.id,
        installationId: installation,
        label,
        pollHash: poll,
        fingerprint: fp,
        expiresAt: i.expiresAt,
        state: needsApproval ? 'PENDING' : 'APPROVED',
        checkWords: hash(`${rid}:${inviteId}`).substring(0, 12),
        recoverUntil: 0,
        resources: i.resources,
        launchScopes: i.launchScopes,
        actions: i.actions,
      };
      this.store.put('pairing', rid, p);
      return this.pairingView(p);
    });
  }

  /**
   * Member-attested pairing — relay ingress already proves member
   * authorization, so there is no invitation to redeem. The pairing record
   * snapshots the caller-supplied member scope and is created APPROVED;
   * observe/redemption/polling semantics are identical to invite pairing.
   */
  memberRequest(body: Json, scope: ScopeRecord): Json {
    const rid = text(body, 'pairingRequestId');
    const installation = text(body, 'installationId');
    const label = text(body, 'label');
    const poll = text(body, 'pollingSecretHash');
    id(rid);
    id(installation);
    if (label.length > 80 || !POLL_PATTERN.test(poll)) fail('INVALID_REQUEST', 400);
    return this.store.transaction(() => {
      this.cleanup();
      const fp = hash(JSON.stringify(['member', installation, label, poll]));
      const previous = this.store.get<Pairing>('pairing', rid);
      if (previous != null) {
        if (fp !== previous.fingerprint) fail('IDEMPOTENCY_PAYLOAD_MISMATCH', 409);
        return this.pairingView(previous);
      }
      this.requireDeviceSlot();
      const p: Pairing = {
        id: rid,
        installationId: installation,
        label,
        pollHash: poll,
        fingerprint: fp,
        expiresAt: this.now() + INVITE_TTL,
        state: 'APPROVED',
        memberPaired: true,
        checkWords: hash(`member:${rid}`).substring(0, 12),
        recoverUntil: 0,
        resources: scope.resources ?? [],
        launchScopes: scope.launchScopes ?? [],
        actions: sortedActions(scope.actions),
      };
      this.store.put('pairing', rid, p);
      return this.pairingView(p);
    });
  }

  /** Non-destructive replay check for ticket pairing: a consumed ticket
   *  means the first POST already approved this exact request — the retry
   *  surfaces the stored pairing instead of dying on the spent proof. */
  memberRequestExists(body: Json): boolean {
    try {
      const fp = hash(JSON.stringify(['member', text(body, 'installationId'),
        text(body, 'label'), text(body, 'pollingSecretHash')]));
      const previous = this.store.get<Pairing>('pairing', text(body, 'pairingRequestId'));
      return previous != null && previous.fingerprint === fp;
    } catch { return false; }
  }

  /** Match a certificate-bound proof to an owner-issued invitation. Both
   * the QR and typed code share the same single-use pairing record. */
  discoveryRequest(body: Json): Json {
    const proof = body.pairingCodeProof;
    if (proof === undefined && this.pairingApprovalRequired()) return this.requestDiscoveryApproval(body);
    if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) fail('PAIRING_INVITATION_REQUIRED', 403);
    const rid = text(body, 'pairingRequestId');
    const installation = text(body, 'installationId');
    const poll = text(body, 'pollingSecretHash');
    id(rid);
    id(installation);
    if (!POLL_PATTERN.test(poll)) fail('INVALID_REQUEST', 400);
    for (const invite of this.store.list<Invite>('invite')) {
      if (invite.expiresAt <= this.now() || !invite.envelope) continue;
      const data = this.unsealJson<Json>(invite.envelope);
      const secret = text(data, 'inviteSecret');
      const pin = text(data, 'certificateSha256');
      const code = hash(`link-pairing-code:${secret}`).slice(0, 16);
      if (constantEqual(proof, hash([code, pin, rid, installation, poll].join(':')))) {
        return this.requestInvitation({ ...body, inviteId: invite.id, inviteSecret: secret },
          this.pairingApprovalRequired());
      }
    }
    fail('PAIRING_CODE_INVALID', 401);
  }

  private requestDiscoveryApproval(body: Json): Json {
    const rid = text(body, 'pairingRequestId');
    const installation = text(body, 'installationId');
    const poll = text(body, 'pollingSecretHash');
    const label = text(body, 'label');
    id(rid);
    id(installation);
    if (label.length > 80 || !POLL_PATTERN.test(poll)) fail('INVALID_REQUEST', 400);
    return this.store.transaction(() => {
      const fingerprint = hash(JSON.stringify(['discovery', installation, label, poll]));
      const previous = this.store.get<Pairing>('pairing', rid);
      if (previous != null) {
        if (previous.fingerprint !== fingerprint) fail('IDEMPOTENCY_PAYLOAD_MISMATCH', 409);
        return this.pairingView(previous);
      }
      const pending = this.store.list<Pairing>('pairing').filter(p =>
        p.state === 'PENDING' && p.inviteId == null && p.expiresAt > this.now());
      if (pending.length >= MAX_PENDING_DISCOVERY) fail('PAIRING_LIMIT', 429);
      const pairing: Pairing = {
        id: rid, installationId: installation, label, pollHash: poll, fingerprint,
        expiresAt: this.now() + INVITE_TTL, state: 'PENDING',
        checkWords: hash(`discovery:${rid}`).substring(0, 12), recoverUntil: 0,
        resources: [], launchScopes: [], actions: ['OBSERVE', 'CONTROL', 'INTERACT', 'APPROVE'],
      };
      this.store.put('pairing', rid, pairing);
      return this.pairingView(pairing);
    });
  }

  observePairing(rid: string, poll: string): Json {
    return this.store.transaction(() => this.pairingView(this.pairing(rid, poll)));
  }

  /** Owner-facing pairing mode toggle: whether requests land PENDING for a
   *  human decision. Flipped live through the owner surface; the boot default
   *  stays DEVICE_GATEWAY_PAIRING_AUTO_APPROVE. */
  pairingApprovalRequired(): boolean {
    return !this.pairingAutoApprove;
  }

  setPairingApprovalRequired(required: boolean): void {
    this.pairingAutoApprove = !required;
  }

  requests(): Json[] {
    return this.store.transaction(() => {
      this.cleanup();
      return this.store.list<Pairing>('pairing').map((p) => ({
        ...this.pairingView(p), ...(p.inviteId == null ? {} : { inviteId: p.inviteId }),
      }));
    });
  }

  /** Owner approve/reject. Same-state replay is idempotent; opposite → PAIRING_DECIDED. */
  decide(rid: string, approve: boolean): Json {
    id(rid);
    return this.store.transaction(() => {
      const p = this.store.get<Pairing>('pairing', rid);
      if (p == null) fail('NOT_FOUND', 404);
      if (p.expiresAt <= this.now()) fail('PAIRING_EXPIRED', 410);
      const next = approve ? 'APPROVED' : 'REJECTED';
      if (p.state !== 'PENDING') {
        if (next !== p.state) fail('PAIRING_DECIDED', 409);
        return this.pairingView(p);
      }
      if (approve) {
        this.requireDeviceSlot();
      }
      p.state = next;
      this.store.put('pairing', rid, p);
      return this.pairingView(p);
    });
  }

  private occupiesPairingSlot(device: Device, now: number): boolean {
    return device.state === 'ACTIVE' && device.absoluteExpiry > now;
  }

  private requireDeviceSlot(devices = this.store.list<Device>('device')): void {
    const now = this.now();
    const occupied = devices.filter((device) => this.occupiesPairingSlot(device, now)).length;
    if (occupied >= MAX_ACTIVE_DEVICES) fail('DEVICE_LIMIT', 429);
  }

  redeem(rid: string, poll: string, redemptionId: string): Json {
    id(redemptionId);
    return this.store.transaction(() => {
      const p = this.pairing(rid, poll);
      if (p.state === 'REDEEMED') {
        const d = this.store.get<Device>('device', p.deviceId!);
        this.active(d);
        if (redemptionId !== p.redemptionId) fail('PAIRING_REDEEMED', 409);
        if (p.recoverUntil <= this.now() || p.envelope == null) fail('RECOVERY_EXPIRED', 410);
        return this.unsealJson<Json>(p.envelope);
      }
      if (p.state !== 'APPROVED') fail('PAIRING_NOT_APPROVED', 409);
      const devices = this.store.list<Device>('device');
      // Revoked pairing receipts must survive for replay checks without consuming slots.
      this.requireDeviceSlot(devices);
      // Member-attested pairings carry their scope on the pairing record
      // itself — there is no invitation row to re-read.
      const granted: ScopeRecord = p.inviteId != null
        ? this.store.get<Invite>('invite', p.inviteId)!
        : p;
      normalizeScope(granted, this.storeId);
      const d: Device = {
        id: randomUUID(),
        label: p.label,
        installationId: p.installationId,
        ...(p.memberPaired ? { memberPaired: true } : {}),
        ownerDefaults: !!p.memberPaired || ((p.inviteId == null || p.inviteId.startsWith('link-pair-'))
          && ['OBSERVE','INTERACT','CONTROL','APPROVE'].every(a => granted.actions?.includes(a))),
        resources: granted.resources,
        launchScopes: granted.launchScopes,
        actions: granted.actions,
        state: 'ACTIVE',
        revision: 1,
        scopeVersion: 2,
        absoluteExpiry: this.now() + FAMILY_TTL,
        idleExpiry: this.now() + IDLE_TTL,
        recoverUntil: 0,
        spentRefresh: [],
        accessExpiry: 0,
      };
      const issued = this.issue(d);
      this.putScope('device', d.id, d);
      p.deviceId = d.id;
      p.state = 'REDEEMED';
      p.redemptionId = redemptionId;
      p.envelope = this.sealJson(issued);
      p.recoverUntil = this.now() + RECOVERY_TTL;
      this.putScope('pairing', p.id, p);
      return issued;
    });
  }

  // -------------------------------------------------------------------------
  // Tokens
  // -------------------------------------------------------------------------

  // The member store only sees a sealed locator. A phone must independently
  // prove possession of its vault secret. Never serialize scope or tokens.
  sealBinding(token: string, body: Json): Json {
    const proof = text(body, 'proofHash');
    const binding = text(body, 'binding');
    id(binding);
    if (!/^[a-f0-9]{64}$/.test(proof)) fail('INVALID_REQUEST', 400);
    const d = this.authenticate(token);
    if (!constantEqual(d.refreshHash!, hash(text(body, 'refreshToken')))) fail('BINDING_CHANGED', 409);
    return { envelope: this.sealJson({ purpose: 'member-binding/1', grant: d.id, binding, proof }) };
  }

  recoverBinding(body: Json): Json {
    const request = text(body, 'requestId');
    id(request);
    const envelope = text(body, 'envelope');
    let locator: Json;
    try { locator = this.unsealJson<Json>(envelope); }
    catch { return fail('BINDING_INVALID', 403); }
    if (locator?.purpose !== 'member-binding/1' || locator.binding !== text(body, 'binding') ||
        !constantEqual(text(locator, 'proof'), hash(text(body, 'proof')))) fail('BINDING_INVALID', 403);
    return this.store.transaction(() => {
      const d = this.store.get<Device>('device', text(locator, 'grant'));
      this.active(d);
      // ':' cannot occur in an ordinary refresh request ID.
      const receipt = 'restore:' + request;
      if (d.refreshRequestId === receipt && d.envelope && d.recoverUntil > this.now()) {
        return this.unsealJson<Json>(d.envelope);
      }
      if (d.refreshHash) (d.spentRefresh ??= []).push(d.refreshHash);
      if (d.spentRefresh.length > SPENT_REFRESH_LIMIT) fail('REPAIR_REQUIRED', 409);
      const issued = this.issue(d);
      d.previousRefreshHash = undefined;
      d.refreshRequestId = receipt;
      d.recoverUntil = this.now() + RECOVERY_TTL;
      d.envelope = this.sealJson(issued);
      d.idleExpiry = Math.min(this.now() + IDLE_TTL, d.absoluteExpiry);
      this.putScope('device', d.id, d);
      return issued;
    });
  }

  refresh(token: string, requestId: string): Json {
    id(requestId);
    const digest = hash(token);
    // A detected reuse must commit revocation before returning an error.
    const result = this.store.transaction(() => {
      for (const d of this.store.list<Device>('device')) {
        if (digest !== d.refreshHash && !(d.spentRefresh ?? []).includes(digest)) continue;
        this.active(d);
        if (digest === d.refreshHash) {
          (d.spentRefresh ??= []).push(digest);
          if (d.spentRefresh.length > SPENT_REFRESH_LIMIT) fail('REPAIR_REQUIRED', 409);
          const issued = this.issue(d);
          d.refreshRequestId = requestId;
          d.previousRefreshHash = digest;
          d.recoverUntil = this.now() + RECOVERY_TTL;
          d.envelope = this.sealJson(issued);
          d.idleExpiry = Math.min(this.now() + IDLE_TTL, d.absoluteExpiry);
          this.putScope('device', d.id, d);
          return issued;
        }
        if (digest === d.previousRefreshHash && requestId === d.refreshRequestId
          && d.recoverUntil > this.now()) {
          return this.unsealJson<Json>(d.envelope!);
        }
        d.state = 'REVOKED';
        this.advanceDeviceRevision(d);
        d.envelope = undefined;
        this.putScope('device', d.id, d);
        return { reused: true, deviceGrantId: d.id };
      }
      return fail('ACCESS_UNAUTHORIZED', 401);
    });
    if (result.reused === true) fail('REFRESH_REUSE', 401);
    return result;
  }

  authenticate(token: string): Device {
    const digest = hash(token);
    return this.store.transaction(() => {
      for (const d of this.store.list<Device>('device')) {
        if (constantEqual(d.accessHash, digest)) {
          this.active(d);
          if (d.accessExpiry <= this.now()) fail('ACCESS_EXPIRED', 401);
          this.seen.set(d.id, this.now());
          return this.effective(d);
        }
      }
      // Grace pass: a request that left the phone before a token rotation
      // still resolves — the alternative is ACCESS_UNAUTHORIZED on a live
      // grant, which phones (correctly) read as revocation.
      for (const d of this.store.list<Device>('device')) {
        if ((d.accessGrace ?? []).some((g) => g.until > this.now() && constantEqual(g.hash, digest))) {
          this.active(d);
          this.seen.set(d.id, this.now());
          return this.effective(d);
        }
      }
      return fail('ACCESS_UNAUTHORIZED', 401);
    });
  }

  authorize(token: string, sessionId: string, action: string): Device {
    const d = this.authenticate(token);
    if (!(d.sessions ?? []).includes(sessionId) || !(d.actions ?? []).includes(action)) {
      fail('DEVICE_SCOPE_DENIED', 403);
    }
    return d;
  }

  /** Recheck an admitted background input against the current grant, not a rotated access token. */
  authorizeDevice(deviceId: string, sessionId: string, action: string): Device {
    return this.store.transaction(() => {
      const d = this.store.get<Device>('device', deviceId);
      this.active(d);
      const live = this.effective(d);
      if (!(live.sessions ?? []).includes(sessionId) || !(live.actions ?? []).includes(action)) {
        fail('DEVICE_SCOPE_DENIED', 403);
      }
      return live;
    });
  }

  authorizeLocal(token: string, backendStoreId: string, taskId: string, action: string): Device {
    const d = this.authenticate(token);
    return this.checkLocalAction(d, backendStoreId, taskId, action);
  }

  /** Recheck a native resource for a background projection without retaining a bearer token. */
  authorizeLocalDevice(deviceId: string, backendStoreId: string, taskId: string, action: string): Device {
    return this.store.transaction(() => {
      const d = this.store.get<Device>('device', deviceId);
      this.active(d);
      return this.checkLocalAction(this.effective(d), backendStoreId, taskId, action);
    });
  }

  private checkLocalAction(d: Device, store: string, task: string, action: string): Device {
    if (!d.actions?.includes(action) || !scopeContains(d, 'WORKER_LOCAL', store, task)) fail('DEVICE_SCOPE_DENIED', 403);
    if (action !== 'OBSERVE' && d.engineControlBlocks?.length) {
      const engine = this.taskEngine(store, task);
      // Legacy manual grants may have no attributable launch until their task is read.
      if (!engine || !allowsEngineControl(d, engine)) fail('DEVICE_SCOPE_DENIED', 403);
    }
    return d;
  }

  // Display correlation only. Never expose the installation ID or use it to authorize access.
  private memberPhone(d: Device): Json {
    return d.memberPaired && d.installationId ? { memberPhoneKey: hash('link-phone:' + d.installationId) } : {};
  }

  /** Owner-only summary. Keep tokens, task content and installation metadata out of the UI. */
  agentAccess(): Json[] {
    const launches = this.legacyTaskEngines();
    return this.store.list<Device>('device').filter(d => d.state === 'ACTIVE' && !this.grantExpired(d)
      && d.label !== 'Sage Link 任务派发').map(d => {
      const engines = this.agentGrants(this.effective(d), launches);
      return { ...this.memberPhone(d), deviceGrantId: d.id, label: d.label, grantRevision: String(d.revision),
        unclassifiedTasks: d.resources?.some(r => r.kind === 'WORKER_LOCAL' && r.taskId &&
          !this.taskEngine(r.backendStoreId, r.taskId, launches)) ?? false,
        engines: [...engines].map(([engineId, grant]) => ({ engineId, canControl: grant.canControl,
          enabled: grant.canControl && allowsEngineControl(d, engineId) })) };
    });
  }

  private legacyTaskEngines() {
    const engines = new Map<string, string>();
    for (const row of this.store.list<DeviceRequest>('local-launch')) {
      if (row.backendStoreId && row.taskId && row.engineId) engines.set(localTaskEngineKey(row.backendStoreId, row.taskId), row.engineId);
    }
    return engines;
  }

  private taskEngine(store: string, task: string, legacy?: Map<string, string>) {
    const key = localTaskEngineKey(store, task);
    return this.store.get<string>('local-task-engine', key) ?? (legacy ?? this.legacyTaskEngines()).get(key);
  }

  private agentGrants(d: Device, launches: Map<string, string>) {
    const grants = new Map<string, { stores: Set<string>; canControl: boolean }>();
    function add(engine: string, store: string, canControl: boolean) {
      const grant = grants.get(engine) ?? { stores: new Set<string>(), canControl: false };
      grant.stores.add(store);
      grant.canControl ||= canControl;
      grants.set(engine, grant);
    }
    if (d.actions?.includes('LAUNCH')) {
      for (const s of d.launchScopes ?? []) add(s.engineId, s.backendStoreId, true);
    }
    for (const r of d.resources ?? []) {
      if (r.kind !== 'WORKER_LOCAL' || !r.taskId) continue;
      const engine = this.taskEngine(r.backendStoreId, r.taskId, launches);
      if (engine) add(engine, r.backendStoreId, !!d.actions?.some(action =>
        ['CONTROL', 'INTERACT', 'APPROVE', 'COLLABORATE', 'ADOPT', 'HANDOFF'].includes(action)));
    }
    return grants;
  }

  setAgentControl(deviceId: string, value: Json): Json {
    const body = exact(value, 'engineId', 'enabled', 'expectedGrantRevision');
    const engine = text(body, 'engineId');
    id(engine);
    if (typeof body.enabled !== 'boolean') fail('INVALID_REQUEST', 400);
    return this.store.transaction(() => {
      const d = this.grantDevice(deviceId);
      if (String(d.revision) !== text(body, 'expectedGrantRevision')) fail('GRANT_REVISION_CONFLICT', 409);
      const grant = this.agentGrants(this.effective(d), this.legacyTaskEngines()).get(engine);
      if (!grant?.canControl || d.label === 'Sage Link 任务派发') fail('DEVICE_SCOPE_DENIED', 403);
      const blocks = d.engineControlBlocks ?? [];
      if (allowsEngineControl(d, engine) !== body.enabled) {
        d.engineControlBlocks = blocks.filter(b => b.engineId !== engine);
        if (!body.enabled) d.engineControlBlocks.push({ engineId: engine, backendStoreIds: [...grant.stores] });
        this.advanceDeviceRevision(d);
        this.putScope('device', deviceId, d);
      }
      return { grantRevision: String(d.revision), enabled: body.enabled };
    });
  }

  authorizeLaunch(token: string, backendStoreId: string, projectId: string, engineId: string): Device {
    const d = this.authenticate(token);
    if (!(d.actions ?? []).includes('LAUNCH')
      || !permitsLaunch(d, backendStoreId, projectId, engineId)
      || !workspaceAllowed(d.id,backendStoreId,projectId,engineId)) {
      fail('DEVICE_SCOPE_DENIED', 403);
    }
    return d;
  }

  /** Snapshot active grants for bounded background projections. */
  activeDevices(): Device[] {
    return this.store.transaction(() => {
      const out: Device[] = [];
      for (const d of this.store.list<Device>('device')) {
        try {
          this.active(d);
          out.push(this.effective(d));
        } catch (error) {
          if (!(error instanceof GatewayError)) throw error;
        }
      }
      return out;
    });
  }

  /** Current record for one grant; throws when the device is revoked or expired. */
  activeDevice(deviceId: string): Device {
    return this.effective(this.grantDevice(deviceId));
  }

  private grantDevice(deviceId: string): Device {
    id(deviceId);
    return this.store.transaction(() => {
      const d = this.store.get<Device>('device', deviceId);
      this.active(d);
      if (!process.env.DEVICE_GATEWAY_PHONE_GROUPS || !d.launchScopes) return d;
      return {...d,launchScopes:d.launchScopes.filter(s=>workspaceAllowed(d.id,s.backendStoreId,s.projectId,s.engineId))};
    });
  }

  localScheduleGrant(deviceId: string): LocalScheduleGrant {
    id(deviceId);
    const device = this.store.get<Device>('device', deviceId);
    if (!device) fail('NOT_FOUND', 404);
    const grant = device.localScheduleGrant;
    return { revision: grant?.revision ?? 0,
      ...(grant?.deviceRevision === device.revision && grant.followWorkspaces && { followWorkspaces: true }),
      launchScopes: grant?.deviceRevision === device.revision ? grant.launchScopes : [] };
  }

  setLocalScheduleGrant(deviceId: string, value: Json): LocalScheduleGrant {
    const body = exact(value, 'expectedRevision', 'launchScopes', 'followWorkspaces', 'expectedGrantRevision');
    const follows = body.followWorkspaces === true;
    if (body.followWorkspaces !== undefined && typeof body.followWorkspaces !== 'boolean') fail('INVALID_REQUEST', 400);
    const revision = body.expectedRevision;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) fail('INVALID_REQUEST', 400);
    if (!Array.isArray(body.launchScopes) || body.launchScopes.length > MAX_LAUNCH_SCOPES
        || !body.launchScopes.every(validLaunchScope)) fail('INVALID_SCOPE', 400);
    const selected = checkedLaunchScopes(body.launchScopes);
    if (follows && selected.length) fail('INVALID_SCOPE', 400);
    return this.store.transaction(() => {
      const current = this.localScheduleGrant(deviceId);
      if (current.revision !== revision) fail('REVISION_CONFLICT', 409);
      const device = this.grantDevice(deviceId);
      if (body.expectedGrantRevision !== undefined && body.expectedGrantRevision !== String(device.revision))
        fail('REVISION_CONFLICT', 409);
      const allowed = device.actions?.includes('LAUNCH') ? (device.launchScopes ?? [])
        .filter(t => t.engineId !== 'macos' && allowsEngineControl(device, t.engineId)) : [];
      const keys = new Set(allowed.map(launchScopeKey));
      const launchScopes = follows ? allowed : selected;
      if (selected.some(target => !keys.has(launchScopeKey(target)))) {
        fail('DEVICE_SCOPE_DENIED', 403);
      }
      if (follows === !!current.followWorkspaces && JSON.stringify(launchScopes) === JSON.stringify(current.launchScopes)) return current;
      const grant = { revision: revision + 1, launchScopes, ...(follows && { followWorkspaces: true }) };
      device.localScheduleGrant = { ...grant, deviceRevision: device.revision };
      this.putScope('device', deviceId, device);
      return grant;
    });
  }

  revoke(deviceId: string): void {
    id(deviceId);
    this.store.transaction(() => {
      const d = this.store.get<Device>('device', deviceId);
      if (d == null) fail('NOT_FOUND', 404);
      if (d.state !== 'REVOKED') {
        d.state = 'REVOKED';
        this.advanceDeviceRevision(d);
        d.envelope = undefined;
        this.putScope('device', deviceId, d);
      }
    });
  }

  /** Only a proven original launch may append its exact task; unrelated project tasks remain denied. */
  appendLaunchedTask(
    deviceId: string,
    expectedRevision: number,
    backendStoreId: string,
    projectId: string,
    engineId: string,
    taskId: string,
  ): void {
    id(taskId);
    this.store.transaction(() => {
      const d = this.store.get<Device>('device', deviceId);
      this.active(d);
      if (scopeContains(d, 'WORKER_LOCAL', backendStoreId, taskId)) return;
      if (d.revision !== expectedRevision
        || !(d.actions ?? []).includes('LAUNCH')
        || !permitsLaunch(d, backendStoreId, projectId, engineId)
      || !workspaceAllowed(d.id,backendStoreId,projectId,engineId)) {
        fail('GRANT_REVISION_CONFLICT', 409);
      }
      // The exact launch and current permission were verified above. Historical receipts
      // are not additional owner-granted capabilities.
      d.resources = [...(d.resources ?? []), { kind: 'WORKER_LOCAL', backendStoreId, taskId }];
      this.store.put('local-task-engine', localTaskEngineKey(backendStoreId, taskId), engineId);
      this.advanceDeviceRevision(d);
      this.putScope('device', deviceId, d);
    });
  }

  /** Java appendCreatedSession(): only a proven create reply may append its
   *  exact ACS session; unrelated sessions remain denied. Idempotent — a
   *  replayed create view for an already-bound session is a no-op. */
  appendCreatedSession(deviceId: string, expectedRevision: number, sessionId: string): void {
    id(sessionId);
    this.store.transaction(() => {
      const d = this.store.get<Device>('device', deviceId);
      this.active(d);
      if (scopeContains(d, 'ACS_SESSION', this.storeId, sessionId)) return;
      if (d.revision !== expectedRevision || !(d.actions ?? []).includes('CREATE')) {
        fail('GRANT_REVISION_CONFLICT', 409);
      }
      if ((d.resources ?? []).length >= SCOPE_RESOURCE_LIMIT) {
        const launched = launchedTaskKeys(d.id, this.store.list<DeviceRequest>('local-launch'));
        if (d.resources!.filter(r => !r.taskId || !launched.has(localTaskEngineKey(r.backendStoreId, r.taskId))).length >= SCOPE_RESOURCE_LIMIT)
          fail('SCOPE_RESOURCE_LIMIT', 429);
      }
      d.resources = [...(d.resources ?? []), { kind: 'ACS_SESSION', backendStoreId: this.storeId, sessionId }];
      this.advanceDeviceRevision(d);
      this.putScope('device', deviceId, d);
    });
  }

  /** Java authorizedScope(): the durable grant record projected verbatim —
   *  sessions, actions, resources and launch scopes as stored. */
  authorizedScope(d: Device): Json {
    normalizeScope(d, this.storeId);
    return {
      schemaVersion: 'personal-authorized-scope/1',
      grantRevision: String(d.revision),
      scopeVersion: d.scopeVersion,
      sessions: d.sessions,
      actions: d.actions,
      resources: d.resources,
      launchScopes: d.launchScopes,
    };
  }

  // -------------------------------------------------------------------------
  // Owner CAS scope updates — durable exact replay.
  // -------------------------------------------------------------------------

  updateScope(
    deviceId: string,
    requestId: string,
    expectedRevision: string,
    sessions: string[],
    actions: string[],
  ): Json {
    validateScope(sessions, actions);
    this.store.transaction(() => {
      if (this.store.get<ScopeChange>('scope-change', requestId) != null) return;
      const current = this.store.get<Device>('device', deviceId);
      this.active(current);
      if ((current.launchScopes ?? []).length > 0
        || (current.resources ?? []).some((r) => r.kind !== 'ACS_SESSION')) {
        fail('SCOPE_V2_CLIENT_REQUIRED', 409);
      }
    });
    return this.updateScopeChecked(
      deviceId, requestId, expectedRevision,
      acs(this.storeId, sessions), [], actions,
      scopeFingerprint([deviceId, expectedRevision, sessions, sortedActions(actions)]),
    );
  }

  updateScopeResources(
    deviceId: string,
    requestId: string,
    expectedRevision: string,
    resources: Resource[],
    launchScopes: LaunchScope[],
    actions: string[],
  ): Json {
    const checked = checkedResources(this.storeId, resources, true);
    const launches = checkedLaunchScopes(launchScopes);
    validateResourceActions(checked, launches, actions);
    return this.updateScopeChecked(
      deviceId, requestId, expectedRevision,
      checked, launches, actions,
      scopeFingerprint([deviceId, expectedRevision, checked, launches, sortedActions(actions)]),
    );
  }

  private updateScopeChecked(
    deviceId: string,
    requestId: string,
    expectedRevision: string,
    resources: Resource[],
    launches: LaunchScope[],
    actions: string[],
    fp: string,
  ): Json {
    id(deviceId);
    id(requestId);
    if (expectedRevision == null || !REVISION_PATTERN.test(expectedRevision)) {
      fail('INVALID_REQUEST', 400);
    }
    return this.store.transaction(() => {
      const old = this.store.get<ScopeChange>('scope-change', requestId);
      if (old != null) {
        if (fp !== old.fingerprint) fail('IDEMPOTENCY_PAYLOAD_MISMATCH', 409);
        return JSON.parse(old.result) as Json;
      }
      const d = this.store.get<Device>('device', deviceId);
      this.active(d);
      if (String(d.revision) !== expectedRevision) fail('GRANT_REVISION_CONFLICT', 409);
      // Keep the explicit grant budget. Only previously granted, proven local
      // launches may be carried forward outside it. Never grant access by origin alone.
      if (resources.length > SCOPE_RESOURCE_LIMIT) {
        const prior = new Set((d.resources ?? []).filter(r => r.kind === 'WORKER_LOCAL' && r.taskId)
          .map(r => localTaskEngineKey(r.backendStoreId, r.taskId!)));
        const owned = launchedTaskKeys(d.id, this.store.list<DeviceRequest>('local-launch'));
        const explicit = resources.filter(r => {
          if (r.kind !== 'WORKER_LOCAL' || !r.taskId) return true;
          const key = localTaskEngineKey(r.backendStoreId, r.taskId);
          return !prior.has(key) || !owned.has(key);
        });
        if (explicit.length > SCOPE_RESOURCE_LIMIT) fail('INVALID_SCOPE', 400);
      }
      if (this.store.list<ScopeChange>('scope-change').length >= SCOPE_HISTORY_LIMIT) {
        // Idempotency cache, not an audit log — a full table must never freeze
        // grant updates. Evict the oldest half; legacy rows lack `at` and go first.
        const aged = this.store.ids('scope-change')
          .map((id) => ({ id, at: this.store.get<ScopeChange>('scope-change', id)?.at ?? 0 }))
          .sort((a, b) => a.at - b.at);
        for (const stale of aged.slice(0, Math.ceil(SCOPE_HISTORY_LIMIT / 2))) {
          this.store.delete('scope-change', stale.id);
        }
      }
      // On legacy phones LAUNCH could be the only action beyond OBSERVE.
      // Losing the last catalog entry must not sever an attested host PTY.
      // Explicit owner scope changes clear the compatibility binding.
      if (requestId.startsWith('widen-') || requestId.startsWith('scope-sync-')) {
        // Catalog updates may retain an existing default, never create one.
        d.ownerDefaults ??= !!d.memberPaired || !!d.terminalOwner;
        if (!d.memberPaired && !launches.length && d.actions?.includes('LAUNCH') && actions.includes('OBSERVE')) {
          const owner = this.store.get<string>('history-owner', deviceId);
          if (owner) d.terminalOwner = owner;
        }
      } else {
        delete d.terminalOwner;
        d.ownerDefaults = false;
      }
      d.resources = resources;
      d.launchScopes = launches;
      d.actions = sortedActions(actions);
      d.scopeVersion = 2;
      this.advanceDeviceRevision(d);
      this.putScope('device', deviceId, d);
      const result = this.deviceView(d);
      const change: ScopeChange = { fingerprint: fp, result: JSON.stringify(result), at: Date.now() };
      this.store.put('scope-change', requestId, change);
      return result;
    });
  }

  // -------------------------------------------------------------------------
  // Owner views
  // -------------------------------------------------------------------------

  devices(): Json[] {
    return this.store.transaction(() => {
      const now = this.now();
      return this.store.list<Device>('device').map((d) => ({
        ...this.deviceView(d),
        ...this.memberPhone(d),
        pairedAt: new Date(d.absoluteExpiry - FAMILY_TTL).toISOString(),
        ...(this.store.get<{apns?: unknown}>('NOTICE_ROUTE', d.id)?.apns ? {platform:'ios'} : {}),
        ...(d.state === 'ACTIVE' && !this.grantExpired(d) && this.effective(d).ownerPhone && {ownerPhone:true}),
        ...(d.engineControlBlocks?.length && { controlDisabledEngines: d.engineControlBlocks.map(b => b.engineId) }),
        grantActive: d.state === 'ACTIVE' && !this.grantExpired(d),
        pairingSlotOccupied: this.occupiesPairingSlot(d, now),
      }));
    });
  }

  ownerStatus(): Json {
    return this.store.transaction(() => {
      const h = this.requireHost();
      return {
        enabled: true,
        personalHostId: h.id,
        storeId: this.storeId,
        origin: this.origin,
      };
    });
  }

  private missingPhoneLabel(d: Device): boolean {
    return d.memberPaired === true && ['Control', '原生 iPhone', 'Android phone', 'Control Android', 'iPhone', 'Android'].includes(d.label ?? '');
  }

  // Only backfill a legacy placeholder. The grant, its revision and the
  // original pairing fingerprint stay unchanged, including on retries.
  reportPhoneLabel(deviceId: string, label: string): void {
    if (!/^(Android|iOS) · \S/u.test(label) || label.length > 80 || /[\p{Cc}\p{Cf}]/u.test(label))
      fail('INVALID_REQUEST', 400);
    this.store.transaction(() => {
      const current = this.store.get<Device>('device', deviceId);
      this.active(current);
      if (!this.missingPhoneLabel(current)) return;
      current.label = label;
      this.putScope('device', deviceId, current);
    });
  }

  host(d: Device, bootId: string): Json {
    return this.store.transaction(() => {
      const h = this.requireHost();
      const actions = d.actions ?? [];
      return {
        ...this.deviceView(d),
        ...(this.missingPhoneLabel(d) ? { needsPhoneLabel: true } : {}),
        schemaVersion: 'personal-agent-access/1',
        personalHostId: h.id,
        storeId: this.storeId,
        // Phones paired by invite/member store address-like names ("host:port")
        // because pairing time is the only naming moment they get. Report the
        // machine name here so synchronizeHost can heal the display name.
        displayName: hostname().replace(/\.local$/, ''),
        bootId,
        origin: this.origin,
        alternateOrigins: this.alternateOrigins,
        capabilities: {
          observe: true,
          control: actions.includes('CONTROL'),
          interact: actions.includes('INTERACT'),
          approve: actions.includes('APPROVE'),
          assign: actions.includes('ASSIGN'),
          collaborate: actions.includes('COLLABORATE'),
          adopt: actions.includes('ADOPT'),
          sse: false,
          push: false,
        },
      };
    });
  }

  // -------------------------------------------------------------------------
  // Internals — views, token issue, scope normalization, cleanup.
  // -------------------------------------------------------------------------

  private issue(d: Device): Json {
    const accessToken = secret();
    const refreshToken = secret();
    // Rotating the access hash must not orphan in-flight callers — the phone
    // holds an 8s approval long-poll and writes whose bearer was valid when
    // sent. Keep the outgoing hash honored briefly, like the refresh-side
    // recovery envelope, then it dies for real.
    if (d.accessHash != null) {
      (d.accessGrace ??= []).push({ hash: d.accessHash, until: this.now() + 120_000 });
      while (d.accessGrace.length > 8) d.accessGrace.shift();
    }
    d.accessHash = hash(accessToken);
    d.accessExpiry = this.now() + ACCESS_TTL;
    d.refreshHash = hash(refreshToken);
    return {
      deviceGrantId: d.id,
      grantRevision: String(d.revision),
      accessToken,
      refreshToken,
      accessExpiresAt: d.accessExpiry,
    };
  }

  private pairing(rid: string, poll: string): Pairing {
    id(rid);
    const p = this.store.get<Pairing>('pairing', rid);
    if (p == null || !constantEqual(p.pollHash, hash(poll))) fail('PAIRING_UNAUTHORIZED', 401);
    if (p.expiresAt <= this.now() && p.state !== 'REDEEMED') fail('PAIRING_EXPIRED', 410);
    return p;
  }

  private pairingView(p: Pairing): Json {
    normalizeScope(p, this.storeId);
    const state = p.expiresAt <= this.now() && p.state !== 'REDEEMED' ? 'EXPIRED' : p.state;
    const out: Json = {
      pairingRequestId: p.id,
      label: p.label ?? null,
      state: state ?? null,
      checkWords: p.checkWords ?? null,
      expiresAt: p.expiresAt,
      sessions: p.sessions ?? [],
      actions: p.actions ?? [],
      resources: p.resources ?? [],
      launchScopes: p.launchScopes ?? [],
    };
    if (p.deviceId != null) out.deviceGrantId = p.deviceId;
    return out;
  }

  private deviceView(d: Device): Json {
    normalizeScope(d, this.storeId);
    return {
      deviceGrantId: d.id,
      label: d.label ?? null,
      state: d.state ?? null,
      grantRevision: String(d.revision),
      scopeVersion: d.scopeVersion ?? 1,
      sessions: d.sessions ?? [],
      actions: d.actions ?? [],
      resources: d.resources ?? [],
      launchScopes: d.launchScopes ?? [],
      lastSeenAt: this.seen.get(d.id) ?? null,
    };
  }

  private advanceDeviceRevision(device: Device): void {
    const grant = device.localScheduleGrant;
    // A previous binary can update device scope without understanding this grant.
    // Leave any untracked revision unusable until the owner explicitly regrants.
    if (grant?.deviceRevision === device.revision) {
      const follows = grant.followWorkspaces && device.state === 'ACTIVE';
      const allowed = device.state === 'ACTIVE' && device.actions?.includes('LAUNCH')
        ? (device.launchScopes ?? []).filter(scope => scope.engineId !== 'macos') : [];
      const keys = new Set(allowed.map(launchScopeKey));
      const launchScopes = follows ? allowed.filter(t => allowsEngineControl(device, t.engineId))
        : grant.launchScopes.filter(target => keys.has(launchScopeKey(target)));
      // Phone-wide rules still check the live target on every trigger.
      const narrowed = !follows && launchScopes.length !== grant.launchScopes.length;
      device.localScheduleGrant = { launchScopes, deviceRevision: device.revision + 1,
        ...(follows && { followWorkspaces: true }), revision: grant.revision + Number(narrowed) };
    }
    device.revision++;
  }

  private active(d: Device | null | undefined): asserts d is Device {
    if (d != null) normalizeScope(d, this.storeId);
    if (d == null || d.state !== 'ACTIVE') fail('DEVICE_REVOKED', 401);
    if (this.grantExpired(d)) fail('DEVICE_EXPIRED', 401);
  }

  private grantExpired(d: Device): boolean {
    const now = this.now();
    return d.absoluteExpiry <= now || d.idleExpiry <= now;
  }

  /**
   * Java cleanup(): invites die RECOVERY_TTL past expiry; pairing/device
   * envelopes are cleared once the recovery window lapses; pairings die
   * RECOVERY_TTL past max(expiresAt, recoverUntil); devices die at
   * absoluteExpiry. Runs inside invitationScoped() and requests() writes.
   */
  private cleanup(): void {
    const now = this.now();
    for (const i of this.store.list<Invite>('invite')) {
      if (i.expiresAt + RECOVERY_TTL < now) this.store.delete('invite', i.id);
    }
    for (const p of this.store.list<Pairing>('pairing')) {
      if (p.recoverUntil <= now) {
        p.envelope = undefined;
        this.putScope('pairing', p.id, p);
      }
      if (Math.max(p.expiresAt, p.recoverUntil) + RECOVERY_TTL < now) {
        this.store.delete('pairing', p.id);
      }
    }
    for (const d of this.store.list<Device>('device')) {
      if (d.recoverUntil <= now && d.envelope != null) {
        d.envelope = undefined;
        this.putScope('device', d.id, d);
      }
      if (d.absoluteExpiry < now) this.store.delete('device', d.id);
    }
  }

  /**
   * Java putScope(): normalize scope fields, clamp legacy devices to
   * scopeVersion 2 (retaining only OBSERVE/CONTROL), and persist the record
   * without the write-only `sessions` field (required by the
   * personal_scope_v2_* triggers).
   */
  private putScope(kind: string, id: string, value: ScopeRecord): void {
    normalizeScope(value, this.storeId);
    if (kind === 'device') {
      const d = value as Device;
      if ((d.scopeVersion ?? 1) < 2) {
        d.actions = (d.actions ?? []).filter((a) => a === 'OBSERVE' || a === 'CONTROL');
        d.scopeVersion = 2;
      }
    }
    this.store.put(kind, id, { ...value, sessions: undefined });
  }
}
