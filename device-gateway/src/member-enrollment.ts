import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { fail, isRecord } from './protocol.js';
import { FileDeviceKeyStore, type DeviceIdentity } from './device-keys.js';

type Json = Record<string, unknown>;
const route = '/api/daily/v1/member';
const clientId = 'agent-link';
// Effective set = requested ∩ agent-kind cap (center scopes.py): work:*
// + agent:self:* + relay:connect — the enrollment scope spec §10.1 fixes.
const scopes = ['work:read', 'work:write', 'sync:write',
  'agent:self:read', 'agent:self:revoke', 'relay:connect', 'mail:use'];
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value);
const credential = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{16,4096}$/.test(value);
const safeSeconds = (value: unknown, max: number, min = 1): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const emailErrors = new Set(['VALIDATION', 'SERVICE_BUSY', 'NOT_FOUND', 'ACCOUNT_NOT_FOUND',
  'EMAIL_CODE_TOO_SOON', 'EMAIL_CODE_DAILY_LIMIT', 'EMAIL_CODE_PAUSED', 'EMAIL_CODE_DELIVERY_FAILED',
  'ACCOUNT_DISABLED', 'ENTITLEMENT_REQUIRED', 'DEVICE_LIMIT', 'POLICY_UNCONFIGURED']);
const memberEmailError = (value: Json) =>
  typeof value.code === 'string' && emailErrors.has(value.code) ? value.code : 'MEMBER_DEVICE_REQUEST_REJECTED';

export interface CloudMemberIdentity {
  readonly origin: string;
  readonly memberId: string;
  readonly workspaceId: string;
  readonly instanceId: string;
  readonly bearer: string;
}

interface Session extends CloudMemberIdentity {
  readonly installationId: string;
  readonly sessionId: string;
  readonly refresh: string;
  readonly refreshAttempt?: string;
  readonly expiresAt: number;
  readonly refreshAt: number;
}

interface Pending {
  id: string;
  origin: string;
  deviceCode: string;
  expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
  emailChallenge?: { email: string; codeId: string };
  verifyingEmail?: boolean;
  choices?: Map<string, number>;
  replacing?: string;
}

const writeSessionFile = (file: string, session: Session): void => {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    const handle = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(handle, JSON.stringify(session));
      fsyncSync(handle);
    } finally { closeSync(handle); }
    renameSync(temporary, file);
    if (process.platform !== 'win32') {
      const directory = openSync(dirname(file), 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } finally { rmSync(temporary, { force: true }); }
};

/** One-shot adoption of the retired external connector's PAC_RELAY_* env
 *  file (spec §10.1 cutover). Runs only when no member session exists yet:
 *  the env file's token family becomes the session JSON with refreshAt=0 —
 *  an immediate rotation on the first keepalive decides whether the
 *  enrolled approval still stands. The same Ed25519 seed is adopted so the
 *  pubkey the phone approved keeps proving this device. Consumed files —
 *  plaintext and the C# DPAPI copy — are deleted so a later logout can't
 *  resurrect them and the stale bearer stops feeding the launch fallback. */
export function adoptLegacyConnectorSession(envFile: string, sessionFile: string,
    keyFile: string, installationId: string): boolean {
  try {
    if (existsSync(sessionFile)) return false;
    const metadata = lstatSync(envFile);
    if (!metadata.isFile() || metadata.size > 16_384) return false;
    const values = new Map(readFileSync(envFile, 'utf8').split(/\r?\n/).flatMap(line => {
      const match = /^PAC_RELAY_([A-Z0-9_]+)=(.*)$/.exec(line);
      return match ? [[match[1]!, match[2]!.trim()] as const] : [];
    }));
    const origin = memberOrigin(values.get('MEMBER_ORIGIN'));
    const bearer = values.get('AGENT_ACCESS_TOKEN');
    const refresh = values.get('AGENT_REFRESH_TOKEN');
    const memberId = values.get('MEMBER_ID');
    const workspaceId = values.get('WORKSPACE_ID');
    const instanceId = values.get('AGENT_INSTANCE_ID');
    if (values.get('CLIENT_ID') !== 'agent-link' || !credential(bearer) || !credential(refresh)
        || !identifier(memberId) || !identifier(workspaceId) || !identifier(instanceId)) return false;
    writeSessionFile(sessionFile, {
      origin, installationId, sessionId: ('env-' + instanceId).slice(0, 128),
      memberId, workspaceId, instanceId, bearer, refresh,
      // Generous access expiry — the immediate rotation (refreshAt=0)
      // replaces this family on the first tick anyway.
      expiresAt: Date.now() + 300_000, refreshAt: 0,
    });
    const seed = Buffer.from(values.get('DEVICE_PRIVATE_KEY_B64') ?? '', 'base64');
    if (seed.length === 32 && !existsSync(keyFile)) {
      new FileDeviceKeyStore(keyFile).save(seed);
    }
    rmSync(envFile, { force: true });
    rmSync(envFile + '.dpapi', { force: true });
    return true;
  } catch { return false; }
}

/** The PAC trust the device advertises in its approval request — the
 *  center's `pac_relay_approval.validate_binding` requires exactly these
 *  three fields plus the Ed25519 `pubkey`. */
export interface PacRelayDeclaration {
  readonly personalHostId: string;
  readonly storeId: string;
  readonly certificateSha256: string;
}

/** Enrollment extras: the device key + PAC declaration folded into the
 *  /oauth/device binding so approval records carry the consent Center
 *  needs for delegated service registration. */
export interface EnrollmentProof {
  readonly device: () => DeviceIdentity;
  readonly pacRelay: PacRelayDeclaration;
  readonly guiAccess?: boolean;
}

function memberOrigin(value: unknown): string {
  try {
    if (typeof value !== 'string' || value.length > 512) throw Error();
    const url = new URL(value);
    if (url.protocol === 'https:' && url.pathname === '/' && !url.search && !url.hash &&
        !url.username && !url.password) return url.origin;
  } catch { /* report a bounded local error */ }
  return fail('MEMBER_ORIGIN_INVALID', 400);
}

function readSession(file: string, installationId: string): Session | undefined {
  try {
    const metadata = lstatSync(file);
    if (!metadata.isFile() ||
        (typeof process.getuid === 'function' && metadata.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (metadata.mode & 0o077) !== 0) ||
        metadata.size > 16384) return;
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(value) || value.installationId !== installationId ||
        memberOrigin(value.origin) !== value.origin || !identifier(value.sessionId) ||
        !identifier(value.memberId) || !identifier(value.workspaceId) || !identifier(value.instanceId) ||
        !credential(value.bearer) || !credential(value.refresh) || !Number.isSafeInteger(value.expiresAt) ||
        (value.refreshAttempt !== undefined && (typeof value.refreshAttempt !== 'string' ||
          !/^[0-9a-f]{64}$/.test(value.refreshAttempt))) ||
        !Number.isSafeInteger(value.refreshAt)) return;
    return value as unknown as Session;
  } catch { return; }
}

function tokenSession(origin: string, installationId: string, token: Json): Session {
  if (!identifier(token.sessionId) || !identifier(token.memberId) || !identifier(token.workspaceId) ||
      !identifier(token.agentInstanceId) || !credential(token.accessToken) || !credential(token.refreshToken) ||
      typeof token.accessExpiresIn !== 'number' || !Number.isSafeInteger(token.accessExpiresIn) ||
      token.accessExpiresIn <= 0 || token.accessExpiresIn > 86400) fail('MEMBER_TOKEN_INVALID', 502);
  const expiresAt = Date.now() + token.accessExpiresIn * 1000;
  return { origin, installationId, sessionId: token.sessionId, memberId: token.memberId, workspaceId: token.workspaceId,
    instanceId: token.agentInstanceId, bearer: token.accessToken, refresh: token.refreshToken,
    expiresAt, refreshAt: expiresAt - Math.min(60_000, token.accessExpiresIn * 250) };
}

/** The user service owns device authorization and token rotation — the
 *  same enrollment on every platform (spec §10.1). When `enroll` is
 *  supplied the device request also declares its Ed25519 key and the PAC
 *  relay target, so a primary-device approval registers the relay
 *  service without the device ever holding relay:manage. */
export class MemberEnrollment {
  private saved?: Session;
  private pending?: Pending;
  private generation = 0;
  private refreshing?: Promise<void>;
  private closed = false;
  private sessionListener?: (session: CloudMemberIdentity | undefined) => void;

  constructor(private readonly file: string, private readonly installationId: string,
    private readonly resetGrant: (session: CloudMemberIdentity) => void,
    private readonly fetcher: typeof fetch = fetch,
    private readonly enroll?: EnrollmentProof, private readonly hostedModel = false) {
    this.saved = readSession(file, installationId);
  }

  current(): CloudMemberIdentity | undefined {
    if (this.closed || !this.saved || this.saved.expiresAt <= Date.now()) return;
    const { origin, memberId, workspaceId, instanceId, bearer } = this.saved;
    return { origin, memberId, workspaceId, instanceId, bearer };
  }

  status(): Json {
    if (this.saved) return { state: this.current() ? 'signed_in' : 'expired',
      origin: this.saved.origin, agentInstanceId: this.saved.instanceId,
      memberId: this.saved.memberId, workspaceId: this.saved.workspaceId };
    return { state: this.pending && Date.now() < this.pending.expiresAt ? 'pending' : 'signed_out' };
  }

  async accountDetails(): Promise<Json> {
    await this.refresh();
    const current = this.current();
    if (!current) return fail('MEMBER_LOGIN_REQUIRED', 401);
    const { ok, status, value } = await this.request(current.origin, '/agent/self/link-account',
      undefined, current.bearer);
    if (!ok) return fail('MEMBER_ACCOUNT_UNAVAILABLE', status);
    const latest = this.current();
    if (current.memberId !== latest?.memberId || current.instanceId !== latest?.instanceId) {
      return fail('MEMBER_ENROLLMENT_CHANGED', 409);
    }
    return value;
  }

  stop(): void {
    this.closed = true;
    this.generation++;
    this.pending = undefined;
  }

  /** Register the session-change observer — invoked after every save()
   *  transition (sign-in, rotation, expiry, logout). Components needing
   *  the live identity read `current()` inside the callback. */
  onSession(listener: (session: CloudMemberIdentity | undefined) => void): void {
    this.sessionListener = listener;
  }

  private async request(origin: string, path: string, body?: Json, bearer?: string,
    refreshAttempt?: string) {
    let response: Response;
    try {
      response = await this.fetcher(origin + route + path, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error',
        signal: AbortSignal.timeout(refreshAttempt ? 30_000 : 8000),
        headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          ...(refreshAttempt ? { 'X-Link-Refresh-Attempt': refreshAttempt } : {}),
          'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const value: unknown = await response.json();
      if (isRecord(value)) return { ok: response.ok, status: response.status, value };
    } catch { /* credentials and provider errors are kept out of diagnostics */ }
    return fail('MEMBER_ORIGIN_UNAVAILABLE', 503);
  }

  async begin(originInput?: unknown, switchAccount = false,
    emailLogin?: { email: string; lang?: string }): Promise<Json> {
    // A live session blocks a parallel enrollment; a dead one must not —
    // an expired file otherwise walls the member out of re-linking short
    // of manual logout (the retired connector's --link always re-ran).
    const current = this.current();
    if (this.closed || (current !== undefined && !switchAccount)) {
      fail('MEMBER_ALREADY_LINKED', 409);
    }
    const origin = memberOrigin(originInput ?? 'https://api.steercrew.com');
    if (current !== undefined && current.origin !== origin) fail('MEMBER_ORIGIN_INVALID', 400);
    const generation = ++this.generation;
    this.pending = undefined;
    const binding: Json = {
      installationId: this.installationId,
      displayName: hostname().slice(0, 80) || 'Agent Link',
    };
    if (this.enroll) {
      const device = this.enroll.device();
      binding.pubkey = device.publicKey;
      binding.pubkeyFingerprint = device.publicKeyFingerprint;
      binding.pacRelay = { ...this.enroll.pacRelay };
    }
    const scope = [...scopes, ...(this.enroll?.guiAccess ? ['assets:ingest'] : []),
      ...(this.hostedModel ? ['model:invoke'] : [])];
    if (emailLogin) {
      if (!this.enroll) return fail('MEMBER_DEVICE_REQUEST_REJECTED', 409);
      const { ok, status, value } = await this.request(origin, '/link/email-code', { ...emailLogin, scope, binding });
      if (generation !== this.generation) fail('MEMBER_ENROLLMENT_CHANGED', 409);
      if (!ok) return fail(memberEmailError(value), status);
      if (!credential(value.deviceCode) || !identifier(value.codeId) ||
          !safeSeconds(value.expiresIn, 3600) || !safeSeconds(value.interval, 120) ||
          !safeSeconds(value.resendAfter, 3600, 0)) fail('MEMBER_DEVICE_REQUEST_REJECTED', 502);
      const id = randomUUID(), expiresAt = Date.now() + value.expiresIn * 1000;
      this.pending = { id, origin, deviceCode: value.deviceCode, expiresAt, intervalMs: value.interval * 1000,
        nextPollAt: 0, emailChallenge: { email: emailLogin.email, codeId: value.codeId } };
      return { id, expiresAt, resendAfter: value.resendAfter };
    }
    const { ok, value } = await this.request(origin, '/oauth/device', { clientId, scope, binding });
    if (generation !== this.generation) fail('MEMBER_ENROLLMENT_CHANGED', 409);
    if (!ok || !credential(value.deviceCode) || typeof value.userCode !== 'string' ||
        !/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(value.userCode) || typeof value.verificationUri !== 'string' ||
        typeof value.expiresIn !== 'number' || !Number.isSafeInteger(value.expiresIn) || value.expiresIn <= 0 ||
        value.expiresIn > 3600 || typeof value.interval !== 'number' || !Number.isSafeInteger(value.interval) ||
        value.interval < 1 || value.interval > 120) fail('MEMBER_DEVICE_REQUEST_REJECTED', 502);
    // qrToken is optional — pre-QR centers simply omit it and the
    // desktop falls back to the typed user code + browser approval.
    if (value.qrToken !== undefined && !credential(value.qrToken))
      fail('MEMBER_DEVICE_REQUEST_REJECTED', 502);
    let verification: URL;
    try { verification = new URL(value.verificationUri, origin); }
    catch { return fail('MEMBER_VERIFICATION_URL_INVALID', 502); }
    if (verification.origin !== origin || verification.pathname !== '/member/device' ||
        verification.username || verification.password || verification.hash ||
        verification.searchParams.get('userCode') !== value.userCode) fail('MEMBER_VERIFICATION_URL_INVALID', 502);
    const intervalMs = value.interval * 1000;
    const expiresAt = Date.now() + value.expiresIn * 1000;
    const id = randomUUID();
    this.pending = { id, origin, deviceCode: value.deviceCode, expiresAt, intervalMs, nextPollAt: Date.now() + intervalMs };
    return { id, verificationUrl: verification.href, userCode: value.userCode, expiresAt, retryAfterMs: intervalMs,
      ...(typeof value.qrToken === 'string' ? { qrToken: value.qrToken } : {}) };
  }

  async recoveryList(id: unknown, code: unknown): Promise<Json> {
    const pending = this.pending;
    if (!pending || id !== pending.id || !pending.emailChallenge || pending.choices ||
        pending.verifyingEmail || pending.expiresAt <= Date.now()) fail('MEMBER_ENROLLMENT_CHANGED', 409);
    if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) fail('VALIDATION', 400);
    pending.verifyingEmail = true;
    try {
      const {ok, status, value} = await this.request(pending.origin, '/link/recovery-list',
        {...pending.emailChallenge, code, deviceCode:pending.deviceCode});
      if (this.pending !== pending) fail('MEMBER_ENROLLMENT_CHANGED', 409);
      if (!ok) fail(memberEmailError(value), status);
      if (!Array.isArray(value.items)) fail('MEMBER_DEVICE_REQUEST_REJECTED', 502);
      const choices = new Map<string, number>();
      const items = value.items.map((item: unknown) => {
        if (!isRecord(item) || !identifier(item.deviceId) || choices.has(item.deviceId) ||
            typeof item.name !== 'string' || !safeSeconds(item.revision, Number.MAX_SAFE_INTEGER))
          fail('MEMBER_DEVICE_REQUEST_REJECTED', 502);
        choices.set(item.deviceId, item.revision);
        return {deviceId:item.deviceId, name:item.name, revision:item.revision,
          platform:typeof item.platform === 'string' ? item.platform : null,
          lastSeenAt:typeof item.lastSeenAt === 'string' ? item.lastSeenAt : null};
      });
      pending.choices = choices;
      return {items};
    } finally { pending.verifyingEmail = false; }
  }

  async replaceDevice(id: unknown, deviceId: unknown, revision: unknown): Promise<Json> {
    const pending = this.pending;
    if (!this.enroll || !pending || id !== pending.id || !identifier(deviceId) ||
        !safeSeconds(revision, Number.MAX_SAFE_INTEGER) || pending.choices?.get(deviceId) !== revision ||
        (pending.replacing && pending.replacing !== deviceId) || pending.expiresAt <= Date.now() ||
        pending.verifyingEmail) fail('MEMBER_ENROLLMENT_CHANGED', 409);
    if (!pending.emailChallenge) return this.poll(id);
    pending.verifyingEmail = true;
    pending.replacing = deviceId;
    try {
      const deviceCode = pending.deviceCode;
      const payload = ['link-replace-v1', deviceCode, deviceId, String(revision)].join('\n');
      const signature = this.enroll.device().sign(Buffer.from(payload));
      const {ok, status, value} = await this.request(pending.origin, '/link/recovery-confirm',
        {deviceCode, deviceId, revision, signature});
      if (this.pending !== pending) fail('MEMBER_ENROLLMENT_CHANGED', 409);
      if (!ok) fail(value.code === 'REVISION_CONFLICT' ? value.code : memberEmailError(value), status);
      if (value.status !== 'approved') fail('MEMBER_AUTHORIZATION_REJECTED', 409);
      pending.emailChallenge = undefined;
      return await this.poll(id);
    } finally { pending.verifyingEmail = false; }
  }

  async confirmEmail(id: unknown, code: unknown): Promise<Json> {
    const pending = this.pending;
    if (!pending || pending.choices || id !== pending.id) fail('MEMBER_ENROLLMENT_CHANGED', 409);
    if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) fail('VALIDATION', 400);
    if (!pending.emailChallenge) return this.poll(id);
    if (pending.expiresAt <= Date.now()) fail('NOT_FOUND', 404);
    if (pending.verifyingEmail) fail('MEMBER_ENROLLMENT_BUSY', 409);
    pending.verifyingEmail = true;
    try {
      const { ok, status, value } = await this.request(pending.origin, '/link/email-confirm',
        { ...pending.emailChallenge, code, deviceCode: pending.deviceCode });
      if (this.pending !== pending) fail('MEMBER_ENROLLMENT_CHANGED', 409);
      if (!ok) return fail(memberEmailError(value), status);
      if (value.status !== 'approved') return fail('MEMBER_AUTHORIZATION_REJECTED', 409);
      pending.emailChallenge = undefined;
      return await this.poll(id);
    } finally {
      pending.verifyingEmail = false;
    }
  }

  cancelEnrollment(id: unknown): void {
    if (!this.pending || id !== this.pending.id) return;
    this.generation++;
    this.pending = undefined;
  }

  async poll(id: unknown): Promise<Json> {
    const pending = this.pending;
    if (!pending || id !== pending.id) fail('MEMBER_ENROLLMENT_CHANGED', 409);
    if (pending.emailChallenge) fail('MEMBER_EMAIL_CONFIRM_REQUIRED', 409);
    const now = Date.now();
    if (now >= pending.expiresAt) {
      this.pending = undefined;
      return { state: 'expired' };
    }
    if (now < pending.nextPollAt) return { state: 'pending',
      retryAfterMs: Number.isFinite(pending.nextPollAt) ? pending.nextPollAt - now : pending.intervalMs };
    pending.nextPollAt = Number.POSITIVE_INFINITY;
    const generation = this.generation;
    try {
      const { ok, value } = await this.request(pending.origin, '/oauth/token', { clientId,
        grantType: 'urn:ietf:params:oauth:grant-type:device_code', deviceCode: pending.deviceCode });
      if (generation !== this.generation) fail('MEMBER_ENROLLMENT_CHANGED', 409);
      if (ok) {
        const session = tokenSession(pending.origin, this.installationId, value);
        const previous = this.saved;
        // An earlier refresh must never replace the newly confirmed account.
        ++this.generation;
        if (previous && (previous.memberId !== session.memberId || previous.instanceId !== session.instanceId)) {
          this.resetGrant(previous);
        }
        this.resetGrant(session);
        this.save(session);
        this.pending = undefined;
        return this.status();
      }
      if (value.code === 'authorization_pending' || value.code === 'slow_down') {
        if (value.code === 'slow_down') pending.intervalMs += 5000;
        return { state: 'pending', retryAfterMs: pending.intervalMs };
      }
      this.pending = undefined;
      if (value.code === 'access_denied') return { state: 'denied' };
      if (value.code === 'expired_token') return { state: 'expired' };
      return fail('MEMBER_AUTHORIZATION_REJECTED', 409);
    } finally { pending.nextPollAt = Date.now() + pending.intervalMs; }
  }

  refresh(): Promise<void> {
    if (!this.refreshing && this.saved && !this.closed && this.saved.refreshAt <= Date.now()) {
      const session = this.saved;
      this.refreshing = this.rotate(session).finally(() => { this.refreshing = undefined; });
    }
    return this.refreshing ?? Promise.resolve();
  }

  private async rotate(session: Session): Promise<void> {
    // Persist before sending. A timeout, crash or failed replacement write
    // must retry the very same rotation, even after the process restarts.
    // The optional header leaves the OAuth body compatible with older hosts.
    // An imported connector has only a synthetic id until its first refresh.
    const imported = session.sessionId === ('env-' + session.instanceId).slice(0, 128);
    const attempt = imported ? undefined : session.refreshAttempt ?? randomBytes(32).toString('hex');
    if (attempt && !session.refreshAttempt) {
      session = { ...session, refreshAttempt: attempt };
      writeSessionFile(this.file, session);
      this.saved = session;
    }
    const { ok, value } = await this.request(session.origin, '/oauth/token',
      { clientId, grantType: 'refresh_token', refreshToken: session.refresh },
      undefined, attempt && session.sessionId + '.' + attempt);
    // Opening or cancelling a switch does not replace the original session.
    if (this.closed || this.saved !== session) return;
    if (!ok) {
      if (value.code === 'invalid_grant') {
        this.resetGrant(session);
        this.save(undefined);
        return;
      }
      return fail('MEMBER_REFRESH_UNAVAILABLE', 503);
    }
    const next = tokenSession(session.origin, this.installationId, value);
    if ((!imported && next.sessionId !== session.sessionId) || next.memberId !== session.memberId ||
        next.workspaceId !== session.workspaceId ||
        next.instanceId !== session.instanceId) fail('MEMBER_TOKEN_INVALID', 502);
    this.save(next);
  }

  /** Redeem a member-minted pair ticket a phone presented on the direct
   *  listener — the relay ingress used to carry the member attestation;
   *  on LAN/Tailscale there is none, so the center's atomic introspect
   *  substitutes for it. The response triple is cross-checked against the
   *  live session: a ticket minted for another device or member can never
   *  authorize this host's pairing. */
  async introspectPairTicket(ticket: string): Promise<Json> {
    if (typeof ticket !== 'string' || !/^pair-[A-Za-z0-9_-]{32,64}$/.test(ticket)) {
      fail('INVALID_REQUEST', 400);
    }
    const session = this.saved;
    if (this.closed || session === undefined || this.current() === undefined) {
      fail('MEMBER_SESSION_REQUIRED', 503);
    }
    let { ok, status, value } = await this.request(session.origin,
      '/pair-tickets/introspect', { ticket }, session.bearer);
    if (status === 401) {
      await this.refresh().catch(() => { /* a dead family stays dead */ });
      // rotate() already fences member/workspace/instance identity — a
      // fresh row only needs the new bearer, not the old session id.
      const rotated = this.saved;
      if (rotated === undefined) return fail('MEMBER_SESSION_REQUIRED', 503);
      ({ ok, value } = await this.request(rotated.origin,
        '/pair-tickets/introspect', { ticket }, rotated.bearer));
    }
    if (!ok) {
      fail(isRecord(value) && typeof value.code === 'string' && value.code.length <= 64
        ? value.code : 'PAIR_TICKET_INVALID', 403);
    }
    if (value.schemaVersion !== 'member-pair-ticket/1'
        || value.instanceId !== session.instanceId
        || value.memberId !== session.memberId
        || value.workspaceId !== session.workspaceId) {
      fail('PAIR_TICKET_INVALID', 403);
    }
    return value;
  }

  async logout(): Promise<Json> {
    const session = this.saved;
    this.generation++;
    this.pending = undefined;
    if (session) this.resetGrant(session);
    this.save(undefined);
    if (!session) return this.status();
    let remoteRevoked = false;
    try {
      const { ok, value } = await this.request(session.origin, '/agent/self', undefined, session.bearer);
      if (ok && value.agentInstanceId === session.instanceId && Number.isSafeInteger(value.bindingRevision)) {
        const revoke = await this.request(session.origin, '/agent/self/revoke',
          { requestKey: randomUUID(), expectedBindingRevision: value.bindingRevision }, session.bearer);
        remoteRevoked = revoke.ok;
      }
    } catch { /* Local logout already took effect. */ }
    return { state: 'signed_out', remoteRevoked };
  }

  private save(session: Session | undefined): void {
    if (session) writeSessionFile(this.file, session);
    else {
      rmSync(this.file, { force: true });
      if (process.platform !== 'win32') {
        const directory = openSync(dirname(this.file), 'r');
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
    }
    this.saved = session;
    this.sessionListener?.(this.current());
  }
}
