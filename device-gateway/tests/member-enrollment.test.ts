import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DeviceKeys, FileDeviceKeyStore } from '../src/device-keys';
import { adoptLegacyConnectorSession, MemberEnrollment } from '../src/member-enrollment';
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const origin = 'https://member.test';
const deviceCode = 'device-code-fixture';
const device = { deviceCode, userCode: 'ABCD-EFGH', verificationUri: '/member/device?userCode=ABCD-EFGH',
  qrToken: 'qr-secret-fixture-0123456789abcdef', expiresIn: 60, interval: 2 };
const token = { sessionId: 'session', memberId: 'member', workspaceId: 'workspace', agentInstanceId: 'instance',
  accessToken: 'access-token-fixture', refreshToken: 'refresh-token-fixture', accessExpiresIn: 16 };

it.skipIf(typeof process.getuid !== 'function')('enrolls privately and fences an in-flight refresh on logout', async () => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), 'linux-member-'));
  const path = join(dir, 'member-session.json');
  const reset = vi.fn();
  let approved = false;
  let sendRefresh!: () => void;
  let revocations = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(origin);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.pathname.endsWith('/oauth/device')) {
      expect(body.binding.installationId).toBe('installation');
      return Response.json(device, { status: 201 });
    }
    if (url.pathname.endsWith('/oauth/token')) {
      if (body.grantType === 'refresh_token') {
        await new Promise<void>(resolve => { sendRefresh = resolve; });
        return Response.json({ ...token, sessionId: 'sess', accessToken: 'updated-access-fixture' });
      }
      expect(body.deviceCode).toBe(deviceCode);
      return approved ? Response.json(token) : Response.json({ code: 'authorization_pending' }, { status: 400 });
    }
    if (url.pathname.endsWith('/agent/self')) return Response.json({ agentInstanceId: 'instance', bindingRevision: 1 });
    if (url.pathname.endsWith('/agent/self/revoke')) {
      expect(body.expectedBindingRevision).toBe(1);
      revocations++;
      return Response.json({ changed: true });
    }
    throw Error('Unexpected member call');
  };

  try {
    const member = new MemberEnrollment(path, 'installation', reset, fetcher);
    const pending = await member.begin(origin);
    expect(pending).not.toHaveProperty('deviceCode');
    expect(pending).toMatchObject({ userCode: 'ABCD-EFGH', qrToken: device.qrToken });
    expect(await member.poll(pending.id)).toMatchObject({ state: 'pending', retryAfterMs: 2000 });
    vi.advanceTimersByTime(2000);
    expect(await member.poll(pending.id)).toMatchObject({ state: 'pending' });
    expect(existsSync(path)).toBe(false);
    approved = true;
    vi.advanceTimersByTime(2000);
    expect(await member.poll(pending.id)).toMatchObject({ state: 'signed_in', agentInstanceId: 'instance' });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(new MemberEnrollment(path, 'different-installation', reset, fetcher).status()).toEqual({ state: 'signed_out' });
    chmodSync(path, 0o644);
    expect(new MemberEnrollment(path, 'installation', reset, fetcher).status()).toEqual({ state: 'signed_out' });
    chmodSync(path, 0o600);

    const restarted = new MemberEnrollment(path, 'installation', reset, fetcher);
    expect(restarted.status()).toMatchObject({ state: 'signed_in' });
    vi.advanceTimersByTime(12001);
    const rotation = restarted.refresh();
    expect(restarted.refresh()).toBe(rotation);
    expect(await restarted.logout()).toEqual({ state: 'signed_out', remoteRevoked: true });
    sendRefresh();
    await rotation;
    expect(restarted.current()).toBeUndefined();
    expect(existsSync(path)).toBe(false);
    expect(revocations).toBe(1);
  } finally {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps the current account until a replacement is confirmed', async () => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), 'member-switch-'));
  try {
    let decision = Response.json(token);
    const reset = vi.fn();
    const enrollment = new MemberEnrollment(join(dir, 'session.json'), 'installation', reset,
      async (input) => new URL(String(input)).pathname.endsWith('/oauth/device')
        ? Response.json(device, { status: 201 }) : decision.clone());
    const first = await enrollment.begin(origin);
    vi.advanceTimersByTime(2000);
    expect(await enrollment.poll(first.id)).toMatchObject({ state: 'signed_in', memberId: token.memberId });
    await expect(enrollment.begin(origin)).rejects.toThrow('MEMBER_ALREADY_LINKED');
    await expect(enrollment.begin('https://other.example.test', true)).rejects.toThrow('MEMBER_ORIGIN_INVALID');

    const denied = await enrollment.begin(origin, true);
    decision = Response.json({ code: 'access_denied' }, { status: 400 });
    expect(enrollment.current()?.memberId).toBe(token.memberId);
    vi.advanceTimersByTime(2000);
    expect(await enrollment.poll(denied.id)).toEqual({ state: 'denied' });
    expect(enrollment.current()?.memberId).toBe(token.memberId);

    const approved = await enrollment.begin(origin, true);
    decision = Response.json({ ...token, memberId: 'another-member', agentInstanceId: 'another-instance' });
    vi.advanceTimersByTime(2000);
    expect(await enrollment.poll(approved.id)).toMatchObject({ state: 'signed_in', memberId: 'another-member' });
    expect(reset.mock.calls.map(([session]) => session.memberId)).toEqual(['member', 'member', 'another-member']);
  } finally {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('declares the device key and PAC relay trust in the enrollment binding', async () => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), 'member-enroll-'));
  try {
    let deviceBody: Record<string, unknown> | undefined;
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      if (url.pathname.endsWith('/oauth/device')) {
        deviceBody = body;
        return Response.json(device, { status: 201 });
      }
      if (url.pathname.endsWith('/oauth/token')) return Response.json(token);
      throw Error('Unexpected member call');
    };
    const deviceKeys = new DeviceKeys(new FileDeviceKeyStore(join(dir, 'pac-device-key.json')));
    const pacRelay = { personalHostId: 'host-1', storeId: 'store-1', certificateSha256: 'a'.repeat(64) };
    const seen: (string | null)[] = [];
    const member = new MemberEnrollment(join(dir, 'member-session.json'), 'installation',
      () => {}, fetcher, { device: () => deviceKeys.identity(), pacRelay });
    member.onSession(session => seen.push(session?.memberId ?? null));

    const pending = await member.begin(origin);
    expect(pending.qrToken).toBe(device.qrToken);
    const binding = deviceBody!.binding as Record<string, unknown>;
    const identity = deviceKeys.identity();
    expect(binding).toMatchObject({
      installationId: 'installation',
      pubkey: identity.publicKey,
      pubkeyFingerprint: identity.publicKeyFingerprint,
      pacRelay,
    });
    expect(Object.keys(binding.pacRelay as object).sort())
      .toEqual(['certificateSha256', 'personalHostId', 'storeId']);
    expect(Buffer.from(String(binding.pubkey), 'base64')).toHaveLength(32);
    expect(deviceBody!.scope).toContain('relay:connect');
    expect(deviceBody!.scope).toContain('mail:use');

    vi.advanceTimersByTime(2000);
    expect(await member.poll(pending.id)).toMatchObject({ state: 'signed_in' });
    expect(seen).toEqual(['member']);           // onSession fired once, with the identity
    member.stop();
  } finally {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('adopts the retired connector env file into session + device key, once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'member-adopt-'));
  try {
    const seed = Buffer.from(generateKeyPairSync('ed25519').privateKey
      .export({ format: 'der', type: 'pkcs8' })).subarray(-32);
    const envFile = join(dir, 'pac-relay.env');
    writeFileSync(envFile, [
      'PAC_RELAY_MEMBER_ORIGIN=https://member.test',
      'PAC_RELAY_CLIENT_ID=agent-link',
      'PAC_RELAY_AGENT_ACCESS_TOKEN=access-fixture-1234567890',
      'PAC_RELAY_AGENT_REFRESH_TOKEN=refresh-fixture-1234567890',
      'PAC_RELAY_MEMBER_ID=member-9',
      'PAC_RELAY_WORKSPACE_ID=ws-9',
      'PAC_RELAY_AGENT_INSTANCE_ID=inst-9',
      'PAC_RELAY_DEVICE_PRIVATE_KEY_B64=' + seed.toString('base64'),
    ].join('\n'));
    writeFileSync(envFile + '.dpapi', 'sealed-fixture');
    const sessionFile = join(dir, 'member-session.json');
    const keyFile = join(dir, 'pac-device-key.json');

    expect(adoptLegacyConnectorSession(envFile, sessionFile, keyFile, 'install-1')).toBe(true);
    expect(existsSync(envFile)).toBe(false);
    expect(existsSync(envFile + '.dpapi')).toBe(false);
    const member = new MemberEnrollment(sessionFile, 'install-1', () => {},
      async () => { throw Error('offline'); });
    expect(member.current()).toMatchObject({
      origin: 'https://member.test', memberId: 'member-9',
      workspaceId: 'ws-9', instanceId: 'inst-9', bearer: 'access-fixture-1234567890',
    });
    const migrated = new MemberEnrollment(sessionFile, 'install-1', () => {}, async (_, init) => {
      expect(new Headers(init?.headers).has('X-Link-Refresh-Attempt')).toBe(false);
      return Response.json({ ...token, memberId: 'member-9', workspaceId: 'ws-9', agentInstanceId: 'inst-9' });
    });
    await migrated.refresh();
    expect(migrated.current()?.bearer).toBe(token.accessToken);
    // Same key material → the pubkey the phone approved still proves this device.
    expect(new FileDeviceKeyStore(keyFile).load()).toEqual(seed);
    // Already-populated session → a stale env file is left untouched.
    writeFileSync(envFile, 'PAC_RELAY_AGENT_ACCESS_TOKEN=stale');
    expect(adoptLegacyConnectorSession(envFile, sessionFile, keyFile, 'install-1')).toBe(false);
    expect(existsSync(envFile)).toBe(true);
    // Incomplete env credentials are rejected without writing anything.
    expect(adoptLegacyConnectorSession(envFile, join(dir, 'other.json'),
      join(dir, 'other-key.json'), 'install-2')).toBe(false);
    expect(existsSync(join(dir, 'other.json'))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('re-enrolls over an expired session file but fences a live one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'member-relink-'));
  try {
    const file = join(dir, 'member-session.json');
    const session = (expiresAt: number) => JSON.stringify({
      origin, installationId: 'installation', sessionId: 'sess',
      memberId: 'member', workspaceId: 'workspace', instanceId: 'instance',
      bearer: 'access-token-fixture', refresh: 'refresh-token-fixture',
      expiresAt, refreshAt: expiresAt - 60_000,
    });
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/oauth/device')) return Response.json(device, { status: 201 });
      throw Error('Unexpected member call');
    };

    // Dead session → a fresh device flow may start (it replaces on approval).
    writeFileSync(file, session(Date.now() - 1000));
    chmodSync(file, 0o600);
    const member = new MemberEnrollment(file, 'installation', () => {}, fetcher);
    expect(member.status().state).toBe('expired');
    const pending = await member.begin(origin);
    expect(pending.userCode).toBe('ABCD-EFGH');

    // Live session → a parallel enrollment stays fenced.
    writeFileSync(file, session(Date.now() + 300_000));
    chmodSync(file, 0o600);
    const live = new MemberEnrollment(file, 'installation', () => {}, fetcher);
    await expect(live.begin(origin)).rejects.toMatchObject({ code: 'MEMBER_ALREADY_LINKED' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('redeems pair tickets under the bound session and cross-checks the triple', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'member-ticket-'));
  try {
    const file = join(dir, 'member-session.json');
    writeFileSync(file, JSON.stringify({
      origin, installationId: 'installation', sessionId: 'sess',
      memberId: 'member', workspaceId: 'workspace', instanceId: 'instance',
      bearer: 'bearer-fixture-1234567890', refresh: 'refresh-fixture-1234567890',
      expiresAt: Date.now() + 300_000, refreshAt: Date.now() + 240_000,
    }));
    chmodSync(file, 0o600);
    const ticket = 'pair-' + 'a'.repeat(43);
    const bearers: (string | null)[] = [];
    let instanceId = 'instance';
    let introspects = 0;
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/pair-tickets/introspect')) {
        introspects++;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        bearers.push(headers.Authorization ?? null);
        expect(JSON.parse(String(init?.body))).toEqual({ ticket });
        if (introspects === 1) return Response.json({ code: 'TOKEN_EXPIRED' }, { status: 401 });
        return Response.json({ schemaVersion: 'member-pair-ticket/1',
          memberId: 'member', workspaceId: 'workspace', instanceId, label: 'iPhone' });
      }
      if (url.pathname.endsWith('/oauth/token')) {
        // The 401 rotates the family — the retry must carry the new bearer.
        return Response.json({ ...token, sessionId: 'sess', accessToken: 'updated-access-fixture' });
      }
      throw Error('unexpected ' + url.pathname);
    };
    const member = new MemberEnrollment(file, 'installation', () => {}, fetcher);

    // refreshAt is in the future so refresh() no-ops — put it in the past
    // by rewriting the file so the 401 retry actually rotates.
    writeFileSync(file, JSON.stringify({
      origin, installationId: 'installation', sessionId: 'sess',
      memberId: 'member', workspaceId: 'workspace', instanceId: 'instance',
      bearer: 'bearer-fixture-1234567890', refresh: 'refresh-fixture-1234567890',
      expiresAt: Date.now() + 300_000, refreshAt: Date.now() - 1,
    }));
    chmodSync(file, 0o600);
    const rotated = new MemberEnrollment(file, 'installation', () => {}, fetcher);
    const proof = await rotated.introspectPairTicket(ticket);
    expect(proof).toMatchObject({ memberId: 'member', instanceId: 'instance', label: 'iPhone' });
    expect(bearers).toEqual([
      'Bearer bearer-fixture-1234567890', 'Bearer updated-access-fixture']);

    // A response naming another instance can never authorize this host.
    instanceId = 'other-device';
    bearers.length = 0;
    introspects = 1; // skip the 401 leg
    await expect(rotated.introspectPairTicket(ticket))
      .rejects.toMatchObject({ code: 'PAIR_TICKET_INVALID' });
    instanceId = 'instance';

    // Malformed tickets never reach the wire.
    await expect(rotated.introspectPairTicket('not-a-ticket'))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(rotated.introspectPairTicket('pair-' + 'a'.repeat(10)))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // No live session → the direct listener cannot attest anyone.
    const anonymous = new MemberEnrollment(join(dir, 'missing.json'), 'installation',
      () => {}, fetcher);
    await expect(anonymous.introspectPairTicket(ticket))
      .rejects.toMatchObject({ code: 'MEMBER_SESSION_REQUIRED' });
    rotated.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('rejects device verification that points at a different origin', async () => {
  const fetcher: typeof fetch = async () =>
    Response.json({ ...device, verificationUri: 'https://elsewhere.test/member/device?userCode=ABCD-EFGH' }, { status: 201 });
  const member = new MemberEnrollment('/dev/null', 'installation', () => {}, fetcher);
  await expect(member.begin(origin)).rejects.toMatchObject({ code: 'MEMBER_VERIFICATION_URL_INVALID' });
  expect(member.status()).toEqual({ state: 'signed_out' });
});

it('forwards only known verification failures without establishing a session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'verification-errors-'));
  try {
    const keys = new DeviceKeys(new FileDeviceKeyStore(join(dir, 'device.json')));
    const pacRelay = { personalHostId: 'host', storeId: 'store', certificateSha256: 'a'.repeat(64) };
    const path = join(dir, 'session.json');
    for (const code of ['EMAIL_CODE_TOO_SOON', 'EMAIL_CODE_DAILY_LIMIT', 'EMAIL_CODE_PAUSED',
      'EMAIL_CODE_DELIVERY_FAILED', 'UNEXPECTED_PROVIDER_ERROR']) {
      const member = new MemberEnrollment(path, 'installation', () => {},
        async () => Response.json({ code, message: 'not forwarded' }, { status: 429 }),
        { device: () => keys.identity(), pacRelay });
      await expect(member.begin(origin, false, { email: 'user@example.test' })).rejects.toMatchObject({
        code: code.startsWith('EMAIL_CODE_') ? code : 'MEMBER_DEVICE_REQUEST_REJECTED',
      });
      expect(existsSync(path)).toBe(false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('recovers an interrupted rotation across restart and never reuses the attempt for another grant', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-rotate-'));
  const file = join(dir, 'member-session.json');
  const reset = vi.fn();
  const attempts: (string | null)[] = [];
  const fetcher: typeof fetch = async (_, init) => {
    const attempt = new Headers(init?.headers).get('X-Link-Refresh-Attempt');
    attempts.push(attempt);
    if (attempts.length === 1) throw new TypeError('connection closed after commit');
    if (attempts.length === 2 && attempt && attempt === attempts[0]) {
      return Response.json({ ...token, accessToken: 'replacement-access-token', refreshToken: 'replacement-refresh-token' });
    }
    return Response.json({ code: 'invalid_grant' }, { status: 400 });
  };
  const open = () => new MemberEnrollment(file, 'installation', reset, fetcher);
  vi.useFakeTimers();
  try {
    writeFileSync(file, JSON.stringify({ ...token, origin, installationId: 'installation',
      instanceId: token.agentInstanceId, bearer: token.accessToken, refresh: token.refreshToken,
      expiresAt: Date.now() + 30000, refreshAt: Date.now() - 1 }), { mode: 0o600 });
    await expect(open().refresh()).rejects.toMatchObject({ code: 'MEMBER_ORIGIN_UNAVAILABLE' });
    const restarted = open();
    await restarted.refresh();
    expect(restarted.status().state).toBe('signed_in');
    expect(reset).not.toHaveBeenCalled();
    expect(attempts[0]).toMatch(/^session\.[0-9a-f]{64}$/);
    expect(attempts[1]).toBe(attempts[0]);
    expect(JSON.stringify(restarted.status())).not.toContain(attempts[0]!);
    vi.advanceTimersByTime(13000);
    await restarted.refresh();
    expect(attempts[2]).not.toBe(attempts[0]);
    expect(restarted.status().state).toBe('signed_out');
    expect(reset).toHaveBeenCalledOnce();
    expect(existsSync(file)).toBe(false);
  } finally {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps a completed rotation if an unrelated account switch was cancelled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-switch-'));
  const file = join(dir, 'member-session.json');
  let finish!: (value: Response) => void;
  const response = new Promise<Response>(resolve => { finish = resolve; });
  try {
    writeFileSync(file, JSON.stringify({ origin, installationId: 'installation',
      memberId: token.memberId, sessionId: token.sessionId, workspaceId: token.workspaceId,
      instanceId: token.agentInstanceId, bearer: token.accessToken, refresh: token.refreshToken,
      expiresAt: Date.now() + 30000, refreshAt: Date.now() - 1 }), { mode: 0o600 });
    const member = new MemberEnrollment(file, 'installation', vi.fn(), async url =>
      String(url).endsWith('/oauth/device') ? Response.json(device) : response);
    const rotation = member.refresh();
    const pending = await member.begin(origin, true);
    member.cancelEnrollment(pending.id);
    finish(Response.json({ ...token, accessToken: 'updated-access-fixture' }));
    await rotation;
    expect(member.current()?.bearer).toBe('updated-access-fixture');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('binds a replacement to one offered slot and keeps the exchange code and proof local', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-recovery-'));
  try {
    const keys = new DeviceKeys(new FileDeviceKeyStore(join(dir, 'device.json')));
    const pacRelay = {personalHostId:'host', storeId:'store', certificateSha256:'a'.repeat(64)};
    const fetcher: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/email-code')) return Response.json({deviceCode, codeId:'id', interval:1, expiresIn:60, resendAfter:1});
      if (path.endsWith('/recovery-list')) return Response.json({items:[{deviceId:'old', revision:2, name:'PC', extra:'hidden'}]});
      if (path.endsWith('/recovery-confirm')) {
        const signature = keys.identity().sign(Buffer.from(['link-replace-v1', deviceCode, 'old', '2'].join('\n')));
        expect(JSON.parse(String(init?.body))).toEqual({deviceCode, deviceId:'old', revision:2, signature});
        return Response.json({status:'approved'});
      }
      if (path.endsWith('/oauth/token')) return Response.json(token);
      throw Error('unexpected request');
    };
    const member = new MemberEnrollment(join(dir,'session.json'), 'new', () => {}, fetcher,
      {device:() => keys.identity(), pacRelay});
    const {id} = await member.begin(origin, false, {email:'user@example.test'});
    expect(await member.recoveryList(id,'123456')).toEqual({items:[
      {deviceId:'old', revision:2, name:'PC', platform:null, lastSeenAt:null}]});
    expect(member.status()).toEqual({state:'pending'});
    await expect(member.replaceDevice(id,'other',2)).rejects.toMatchObject({code:'MEMBER_ENROLLMENT_CHANGED'});
    await expect(member.replaceDevice(id,'old',1)).rejects.toMatchObject({code:'MEMBER_ENROLLMENT_CHANGED'});
    expect(await member.replaceDevice(id,'old',2)).toMatchObject({state:'signed_in'});
    member.stop();
  } finally { rmSync(dir,{recursive:true, force:true}); }
});
