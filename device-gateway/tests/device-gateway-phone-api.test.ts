/**
 * Phone + owner API tests — Java PersonalAccessServer route table against a
 * fake GatewayContext. Every assertion keys on the Java contract: status,
 * code, call order and argument shapes.
 */
import { describe, expect, it } from 'vitest';
import { fail, GatewayError } from '../src/protocol.js';
import type { Device } from '../src/protocol.js';
import type {
  AcsReply,
  GatewayAuth,
  GatewayContext,
  HttpRequest,
  JsonObject,
} from '../src/context.js';
import { handlePhoneRoute } from '../src/phone-api.js';
import { handleOwnerRoute, type OwnerCredentials } from '../src/owner-api.js';
import { attachRequestMeta } from '../src/request-meta.js';

// ---------------------------------------------------------------------------
// Fixtures.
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
  sessions: ['s1'],
  actions: ['OBSERVE', 'INTERACT', 'CONTROL', 'APPROVE', 'POLICY', 'ASSIGN', 'LAUNCH'],
  resources: [
    { kind: 'ACS_SESSION', backendStoreId: 'acs-1', sessionId: 's1' },
    { kind: 'WORKER_LOCAL', backendStoreId: 'local-1', taskId: 't1' },
  ],
  launchScopes: [{ backendStoreId: 'local-1', projectId: 'p1', engineId: 'macos' }],
});

const ISSUED = {
  deviceGrantId: 'dev-1',
  grantRevision: '7',
  accessToken: 'at',
  refreshToken: 'rt',
  accessExpiresAt: NOW + 300_000,
};

interface AcsCall {
  method: string; path: string; body: Uint8Array | undefined;
  key: string | undefined; binding: string | undefined; maxReply?: number;
}

const jsonReply = (status: number, body: unknown, contentType = 'application/json'): AcsReply => ({
  status,
  body: new Uint8Array(Buffer.from(JSON.stringify(body), 'utf8')),
  contentType,
});

interface Calls {
  auth: [string, ...unknown[]][];
  acs: AcsCall[];
  acsJson: unknown[][];
  remote: { token: string; method: string; path: string; body: unknown; key: string | null; query: string | null }[];
  client: { token: string; method: string; tail: string; body: unknown; key: string | null; query: string | null }[];
  refresh: number;
  validateOwner: [unknown, unknown][];
  transcription: [string, ...unknown[]][];
}

interface FakeCtx extends GatewayContext {
  calls: Calls;
  device: Device;
  /** Mutable: acs replies keyed by "METHOD path-prefix". */
  acsReplies: Map<string, AcsReply>;
  /** When set, authenticate() returns a device whose revision differs on the Nth call. */
  revisionAfter?: number;
}

const fakeCtx = (opts: {
  withLocalTasks?: boolean;
  withAcs?: boolean;
  withClient?: boolean;
  withTranscription?: boolean;
} = {}): FakeCtx => {
  const device = makeDevice();
  const calls: Calls = { auth: [], acs: [], acsJson: [], remote: [], client: [], refresh: 0, validateOwner: [], transcription: [] };
  let authCalls = 0;

  const auth: GatewayAuth = {
    request: (b) => { calls.auth.push(['request', b]); return { pairingRequestId: 'pr-1', state: 'PENDING', expiresAt: NOW + 300_000 }; },
    observePairing: (rid, poll) => { calls.auth.push(['observePairing', rid, poll]); return { pairingRequestId: rid, state: 'PENDING' }; },
    redeem: (rid, poll, redemptionId) => { calls.auth.push(['redeem', rid, poll, redemptionId]); return ISSUED; },
    refresh: (t, rid) => { calls.auth.push(['refresh', t, rid]); return ISSUED; },
    authenticate: (t) => {
      calls.auth.push(['authenticate', t]);
      authCalls += 1;
      if (t !== 'tok') fail('ACCESS_UNAUTHORIZED', 401);
      const current = fake.revisionAfter !== undefined && authCalls >= fake.revisionAfter
        ? { ...device, revision: device.revision + 1 }
        : device;
      return current;
    },
    authorize: (t, sid, action) => {
      calls.auth.push(['authorize', t, sid, action]);
      if (t !== 'tok' || !device.sessions!.includes(sid) || !device.actions!.includes(action)) {
        fail('DEVICE_SCOPE_DENIED', 403);
      }
      return device;
    },
    authorizeDevice: (did, sid, action) => {
      calls.auth.push(['authorizeDevice', did, sid, action]);
      if (did !== device.id || !device.sessions!.includes(sid) || !device.actions!.includes(action)) {
        fail('DEVICE_SCOPE_DENIED', 403);
      }
      return device;
    },
    authorizeLocal: (t, backend, taskId, action) => {
      calls.auth.push(['authorizeLocal', t, backend, taskId, action]);
      return device;
    },
    authorizeLocalDevice: () => device,
    authorizeLaunch: () => device,
    activeDevices: () => [device],
    activeDevice: () => device,
    revoke: (did) => { calls.auth.push(['revoke', did]); },
    appendLaunchedTask: () => {},
    appendCreatedSession: (did, expectedRevision, sid) => {
      calls.auth.push(['appendCreatedSession', did, expectedRevision, sid]);
    },
    authorizedScope: (d) => {
      calls.auth.push(['authorizedScope', d.id]);
      return {
        schemaVersion: 'authorized-scope/1',
        sessions: d.sessions ?? [],
        actions: d.actions ?? [],
      };
    },
    invitation: (rid, sessions, actions, fp) => {
      calls.auth.push(['invitation', rid, sessions, actions, fp]);
      return { id: 'inv-1', requestId: rid, sessions, actions, fingerprint: fp, expiresAt: NOW + 600_000 };
    },
    invitationResources: (rid, resources, launches, actions, fp) => {
      calls.auth.push(['invitationResources', rid, resources, launches, actions, fp]);
      return { id: 'inv-2', requestId: rid, resources, launchScopes: launches, actions, fingerprint: fp, expiresAt: NOW + 600_000 };
    },
    updateScope: (did, rid, rev, sessions, actions) => {
      calls.auth.push(['updateScope', did, rid, rev, sessions, actions]);
      return { deviceGrantId: did, grantRevision: '8' };
    },
    updateScopeResources: (did, rid, rev, resources, launches, actions) => {
      calls.auth.push(['updateScopeResources', did, rid, rev, resources, launches, actions]);
      return { deviceGrantId: did, grantRevision: '8' };
    },
    devices: () => [{ deviceGrantId: device.id }],
    requests: () => [{ pairingRequestId: 'pr-1', state: 'PENDING' }],
    ownerStatus: () => ({ enabled: true, personalHostId: 'host-1', storeId: 'acs-1', origin: 'https://gw:9443' }),
    host: (d, boot) => ({
      deviceGrantId: d.id,
      label: d.label,
      schemaVersion: 'personal-agent-access/1',
      personalHostId: 'host-1',
      storeId: 'acs-1',
      bootId: boot,
      capabilities: { observe: true, control: true },
    }),
    ensureHost: () => {},
  };
  // Java auth.decide is outside the fixed GatewayAuth — attach it like Devices does.
  (auth as GatewayAuth & { decide?: unknown }).decide = (rid: string, approve: boolean) => {
    calls.auth.push(['decide', rid, approve]);
    return { pairingRequestId: rid, state: approve ? 'APPROVED' : 'REJECTED' };
  };

  const fake: FakeCtx = {
    calls,
    device,
    acsReplies: new Map(),
    config: {
      // These route-contract fixtures deliberately omit the online rights service.
      allowUnlicensedDevelopment: true,
      storeId: 'store-1',
      acsStoreId: 'acs-1',
      bootId: 'boot-1',
      origin: 'https://gw:9443',
      certificateSha256: 'aa'.repeat(32),
      certificatePem: '-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n',
      certificateNotBefore: NOW - 1000,
      certificateNotAfter: NOW + 1000,
      certificateNames: [[2, 'gw.test']],
      bindAddress: '127.0.0.1',
      port: 9443,
      transcriptionReason: 'TRANSCRIPTION_NOT_CONFIGURED',
    },
    auth,
    inbox: {
      requestRefresh: () => { calls.refresh += 1; },
      scanAll: () => {},
      list: (d, cursor, limit) => {
        calls.auth.push(['inbox.list', d.id, cursor, limit]);
        return { schemaVersion: 'personal-inbox/1', items: [], nextCursor: null };
      },
      detail: (d, itemId) => {
        calls.auth.push(['inbox.detail', d.id, itemId]);
        return { itemId, kind: 'RESULT_READY' };
      },
    },
  };

  if (opts.withAcs !== false) {
    fake.acs = {
      call: (method, path, body, key, binding, maxReply) => {
        calls.acs.push({ method, path, body, key, binding, maxReply });
        const hit = fake.acsReplies.get(`${method} ${path}`) ?? fake.acsReplies.get(`${method} *`);
        if (hit !== undefined) return hit;
        // Device bindings register on first use (Java binding(device)); the
        // fixture answers 201 so tests can keep asserting binding tokens.
        if (method === 'POST' && path === '/api/v2/client-sessions') {
          return jsonReply(201, { clientSessionId: 'cs-1', clientSessionToken: 'binding-tok', remainingTtlMillis: 90000 });
        }
        return jsonReply(404, { code: 'NOT_FOUND' });
      },
      callJson: (device, method, path, body, key) => {
        calls.acsJson.push([device.id, method, path, body, key]);
        const hit = fake.acsReplies.get(`JSON ${method} ${path}`);
        if (hit !== undefined) return JSON.parse(Buffer.from(hit.body).toString('utf8'));
        fail('NOT_FOUND', 404);
      },
    };
  }
  if (opts.withLocalTasks) {
    fake.localTasks = {
      remote: (token, method, path, body, key, rawQuery) => {
        calls.remote.push({ token, method, path, body, key, query: rawQuery });
        return { status: 200, body: { ok: true, path } };
      },
      signal: () => fail('SOURCE_NOT_READY', 503),
      ownerCatalog: () => ({ available: true, backendStoreId: 'local-1' }),
      linkTargets: () => ({ schemaVersion: 'link-targets/2', targets: [] }),
      validateOwnerResources: (resources, launches) => { calls.validateOwner.push([resources, launches]); },
      verifyTaskEngine: () => {},
      recordedInput: () => false,
      nativeCall: () => fail('NOT_FOUND', 404),
      nativeCallBytes: () => fail('NOT_FOUND', 404),
      okNative: (result) => (result.body ?? {}) as Record<string, unknown>,
    };
  }
  if (opts.withClient) {
    fake.clientAccess = {
      handle: (token, method, tail, body, key, rawQuery) => {
        calls.client.push({ token, method, tail, body, key, query: rawQuery });
        return { ok: true };
      },
    };
  }
  if (opts.withTranscription) {
    fake.transcription = {
      submit: (token, requestId, sessionId, audioSha256, audio, language) => {
        calls.transcription.push(['submit', token, requestId, sessionId, audioSha256, audio.length, language]);
        return { requestKey: requestId, state: 'ACCEPTED' };
      },
      get: (token, requestId) => {
        calls.transcription.push(['get', token, requestId]);
        return { requestKey: requestId, state: 'DISPATCHED' };
      },
      cancel: (token, requestId) => {
        calls.transcription.push(['cancel', token, requestId]);
        return { requestKey: requestId, state: 'CANCELLED' };
      },
    };
  }
  return fake;
};

const req = (
  method: string, path: string, over: Partial<HttpRequest> = {},
): HttpRequest => ({
  method,
  path,
  query: new URLSearchParams(over.rawQuery ?? ''),
  rawQuery: over.rawQuery ?? null,
  clientIp: '203.0.113.9',
  ...over,
});

const jsonReq = (
  method: string, path: string, body: unknown, over: Partial<HttpRequest> = {},
): HttpRequest => req(method, path, {
  rawBody: new Uint8Array(Buffer.from(JSON.stringify(body), 'utf8')),
  ...over,
});

const authed = (over: Partial<HttpRequest> = {}): Partial<HttpRequest> => ({
  accessToken: 'tok',
  authorizationCount: 1,
  authorization: 'Bearer tok',
  ...over,
});

// ---------------------------------------------------------------------------
// Pairing + refresh (public surface, rate-limited).
// ---------------------------------------------------------------------------

describe('pairing routes', () => {
  const PAIR_BODY = {
    pairingRequestId: 'pr-1',
    inviteId: 'inv-1',
    inviteSecret: 'sec',
    installationId: 'inst-1',
    label: 'Pixel',
    pollingSecretHash: 'h'.repeat(64),
  };

  it('POST /personal/v1/pairing-requests → 202 + auth.request(raw body)', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', PAIR_BODY));
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ pairingRequestId: 'pr-1', state: 'PENDING' });
    expect(ctx.calls.auth[0]).toEqual(['request', PAIR_BODY]);
  });

  it('pairing body with extra key → 400 INVALID_REQUEST', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', { ...PAIR_BODY, extra: 1 }));
    expect(res.status).toBe(400);
    expect((res.body as JsonObject).code).toBe('INVALID_REQUEST');
  });

  it('GET /personal/v1/pairing-requests/{id} → auth.observePairing(id, bearer)', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/pairing-requests/pr-9', {
      accessToken: 'poll-9', authorization: 'Bearer poll-9', authorizationCount: 1,
    }));
    expect(res.status).toBe(200);
    expect(ctx.calls.auth[0]).toEqual(['observePairing', 'pr-9', 'poll-9']);
  });

  it('POST /pairing-requests/{id}/redemptions → auth.redeem(id, bearer, redemptionId)', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests/pr-9/redemptions',
      { redemptionId: 'rd-1' }, {
        accessToken: 'poll-9', authorization: 'Bearer poll-9', authorizationCount: 1,
      }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ deviceGrantId: 'dev-1', grantRevision: '7', accessToken: 'at' });
    expect(ctx.calls.auth[0]).toEqual(['redeem', 'pr-9', 'poll-9', 'rd-1']);
  });

  it('relay ingress + member body → auth.memberRequest with catalog scope', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    ctx.localTasks!.ownerCatalog = () => ({
      available: true, backendStoreId: 'local-1',
      projects: [{ projectId: 'p1' }, { projectId: 'p2' }],
      engines: [{ engineId: 'macos' }],
    });
    let seen: { body: unknown; scope: unknown } | undefined;
    ctx.auth.memberRequest = (body, scope) => {
      seen = { body, scope };
      return { pairingRequestId: 'pr-m', state: 'APPROVED' };
    };
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', {
      pairingRequestId: 'pr-m', member: true, installationId: 'inst-1',
      label: 'iPhone', pollingSecretHash: 'h'.repeat(64),
    }, { relayIngress: true }));
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ pairingRequestId: 'pr-m', state: 'APPROVED' });
    const scope = seen?.scope as { launchScopes: unknown[]; actions: string[] };
    expect(scope.launchScopes).toEqual([
      { backendStoreId: 'local-1', projectId: 'p1', engineId: 'macos' },
      { backendStoreId: 'local-1', projectId: 'p2', engineId: 'macos' },
    ]);
    expect(scope.actions).toContain('LAUNCH');
    expect(ctx.calls.auth.filter((c) => c[0] === 'request')).toEqual([]);
  });

  it.each(['relay', 'direct'])('pairs a fresh Link without workers over %s with observation only', async (route) => {
    const ctx = fakeCtx({ withLocalTasks: true });
    ctx.localTasks!.ownerCatalog = async () => fail('LOCAL_SOURCE_UNAVAILABLE', 503);
    const tickets: string[] = [];
    ctx.member = { introspectPairTicket: async (t: string) => { tickets.push(t); } } as unknown as import('../src/member-enrollment.js').MemberEnrollment;
    const granted: unknown[] = [];
    ctx.auth.memberRequest = (_, scope) => { granted.push(scope); return { state: 'APPROVED' }; };
    const ticket = 'pair-' + 'a'.repeat(43);
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', {
      pairingRequestId: 'pr-new', installationId: 'inst-1', label: 'phone', pollingSecretHash: 'h'.repeat(64),
      ...(route === 'direct' ? { memberPairTicket: ticket } : { member: true }),
    }, { relayIngress: route === 'relay' }));
    expect(res.status).toBe(202);
    expect(tickets).toEqual(route === 'direct' ? [ticket] : []);
    expect(granted).toEqual([{ resources: [], launchScopes: [], actions: ['OBSERVE'] }]);
  });

  it('does not treat an authorization denial as an empty catalog', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    ctx.localTasks!.ownerCatalog = () => fail('OPERATION_NOT_ALLOWED', 403);
    ctx.auth.memberRequest = () => { throw Error('unexpected grant'); };
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', {
      pairingRequestId: 'pr-x', installationId: 'inst-1', label: 'phone', member: true, pollingSecretHash: 'h'.repeat(64),
    }, { relayIngress: true }));
    expect(res.status).toBe(403);
  });

  it('member marker on the public listener → 400 INVALID_REQUEST', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', {
      pairingRequestId: 'pr-m', member: true, installationId: 'inst-1',
      label: 'iPhone', pollingSecretHash: 'h'.repeat(64),
    }));
    expect(res.status).toBe(400);
    expect((res.body as JsonObject).code).toBe('INVALID_REQUEST');
    expect(ctx.calls.auth).toEqual([]);
  });

  it('public listener + memberPairTicket → introspect then memberRequest APPROVED', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    ctx.localTasks!.ownerCatalog = () => ({
      available: true, backendStoreId: 'local-1', projects: [], engines: [],
    });
    const tickets: string[] = [];
    ctx.member = {
      introspectPairTicket: async (t: string) => { tickets.push(t); return { instanceId: 'i' }; },
    } as unknown as import('../src/member-enrollment.js').MemberEnrollment;
    let seen: unknown;
    ctx.auth.memberRequest = (body, scope) => { seen = { body, scope }; return { pairingRequestId: 'pr-t', state: 'APPROVED' }; };
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', {
      pairingRequestId: 'pr-t', memberPairTicket: 'pair-' + 'a'.repeat(43),
      installationId: 'inst-1', label: 'iPhone', pollingSecretHash: 'h'.repeat(64),
    }));
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ pairingRequestId: 'pr-t', state: 'APPROVED' });
    expect(tickets).toEqual(['pair-' + 'a'.repeat(43)]);
    expect(seen).toBeDefined();
  });

  it('memberPairTicket combines with nothing — relay/member/discovery/invite all 400', async () => {
    const base = {
      pairingRequestId: 'pr-t', memberPairTicket: 'pair-' + 'a'.repeat(43),
      installationId: 'inst-1', label: 'iPhone', pollingSecretHash: 'h'.repeat(64),
    };
    for (const [extra, ingress] of [
      [{}, true],
      [{ member: true }, undefined],
      [{ discovery: true }, undefined],
      [{ inviteId: 'iv-1' }, undefined],
      [{ inviteSecret: 's' }, undefined],
    ] as const) {
      const ctx = fakeCtx({ withLocalTasks: true });
      const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests',
        { ...base, ...extra },
        ingress === true ? { relayIngress: true } : undefined));
      expect(res.status).toBe(400);
      expect((res.body as JsonObject).code).toBe('INVALID_REQUEST');
      expect(ctx.calls.auth).toEqual([]);
    }
  });

  it('memberPairTicket without a member session → 403 OPERATION_NOT_ALLOWED', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', {
      pairingRequestId: 'pr-t', memberPairTicket: 'pair-' + 'a'.repeat(43),
      installationId: 'inst-1', label: 'iPhone', pollingSecretHash: 'h'.repeat(64),
    }));
    expect(res.status).toBe(403);
    expect((res.body as JsonObject).code).toBe('OPERATION_NOT_ALLOWED');
    expect(ctx.calls.auth).toEqual([]);
  });

  it('memberPairTicket replay: stored pairing skips a second introspection', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    ctx.localTasks!.ownerCatalog = () => ({
      available: true, backendStoreId: 'local-1', projects: [], engines: [],
    });
    let introspects = 0;
    ctx.member = {
      introspectPairTicket: async () => { introspects++; return {}; },
    } as unknown as import('../src/member-enrollment.js').MemberEnrollment;
    ctx.auth.memberRequestExists = () => true;   // consumed ticket already approved
    ctx.auth.memberRequest = () => ({ pairingRequestId: 'pr-t', state: 'APPROVED' });
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', {
      pairingRequestId: 'pr-t', memberPairTicket: 'pair-' + 'a'.repeat(43),
      installationId: 'inst-1', label: 'iPhone', pollingSecretHash: 'h'.repeat(64),
    }));
    expect(res.status).toBe(202);
    expect(introspects).toBe(0);
  });

  it('memberPairTicket introspect rejection → error propagates, no pairing', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    ctx.member = {
      introspectPairTicket: async () => fail('PAIR_TICKET_INVALID', 403),
    } as unknown as import('../src/member-enrollment.js').MemberEnrollment;
    ctx.auth.memberRequest = () => { throw new Error('must not be reached'); };
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', {
      pairingRequestId: 'pr-t', memberPairTicket: 'pair-' + 'a'.repeat(43),
      installationId: 'inst-1', label: 'iPhone', pollingSecretHash: 'h'.repeat(64),
    }));
    expect(res.status).toBe(403);
    expect((res.body as JsonObject).code).toBe('PAIR_TICKET_INVALID');
  });

  it('relay ingress without the member marker falls back to invite validation', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', {
      pairingRequestId: 'pr-m', installationId: 'inst-1',
      label: 'iPhone', pollingSecretHash: 'h'.repeat(64),
    }, { relayIngress: true }));
    expect(res.status).toBe(400);
    expect((res.body as JsonObject).code).toBe('INVALID_REQUEST');
  });

  it('invite-bearing body still takes the sealed path on relay ingress', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests',
      PAIR_BODY, { relayIngress: true }));
    expect(res.status).toBe(202);
    expect(ctx.calls.auth[0]).toEqual(['request', PAIR_BODY]);
  });

  it('passes a code proof to invitation pairing even without a local task catalog', async () => {
    const ctx = fakeCtx({ withLocalTasks: false });
    const body = { pairingRequestId: 'pr-d', discovery: true, installationId: 'inst-1',
      label: 'iPhone', pollingSecretHash: 'a'.repeat(64), pairingCodeProof: 'b'.repeat(64) };
    let seen: unknown;
    ctx.auth.discoveryRequest = input => {
      seen = input;
      return { pairingRequestId: 'pr-d', state: 'APPROVED' };
    };
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', body));
    expect(res.status).toBe(202);
    expect(seen).toEqual(body);
  });

  it('discovery marker on relay ingress → 400 INVALID_REQUEST', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', {
      pairingRequestId: 'pr-d', discovery: true, installationId: 'inst-1',
      label: 'iPhone', pollingSecretHash: 'h'.repeat(64),
    }, { relayIngress: true }));
    expect(res.status).toBe(400);
    expect((res.body as JsonObject).code).toBe('INVALID_REQUEST');
    expect(ctx.calls.auth).toEqual([]);
  });

  it('passes a nearby discovery request through to the gateway approval policy', async () => {
    const ctx = fakeCtx({ withLocalTasks: false });
    ctx.auth.discoveryRequest = () => ({ pairingRequestId: 'pr-d', state: 'PENDING' });
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', {
      pairingRequestId: 'pr-d', discovery: true, installationId: 'inst-1',
      label: 'iPhone', pollingSecretHash: 'h'.repeat(64),
    }));
    expect(res.status).toBe(202);
    expect((res.body as JsonObject).state).toBe('PENDING');
  });

  it('member pairing without local tasks → 409 LOCAL_SOURCE_NOT_CONFIGURED', async () => {
    const ctx = fakeCtx();
    ctx.auth.memberRequest = () => ({});
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', {
      pairingRequestId: 'pr-m', member: true, installationId: 'inst-1',
      label: 'iPhone', pollingSecretHash: 'h'.repeat(64),
    }, { relayIngress: true }));
    expect(res.status).toBe(409);
    expect((res.body as JsonObject).code).toBe('LOCAL_SOURCE_NOT_CONFIGURED');
  });

  it('other methods under /pairing-requests/{id} → 404 NOT_FOUND', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, req('DELETE', '/personal/v1/pairing-requests/pr-9', {
      accessToken: 'poll-9', authorization: 'Bearer poll-9', authorizationCount: 1,
    }));
    expect(res.status).toBe(404);
  });

  it('POST /personal/v1/access-sessions/refresh → auth.refresh(token, requestId)', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/access-sessions/refresh',
      { refreshToken: 'rt-1', refreshRequestId: 'rq-1' }));
    expect(res.status).toBe(200);
    expect(ctx.calls.auth[0]).toEqual(['refresh', 'rt-1', 'rq-1']);
  });

  it('rate limit: 21st attempt in window → 429 RATE_LIMITED', async () => {
    const ctx = fakeCtx();
    for (let i = 0; i < 20; i++) {
      await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', PAIR_BODY));
    }
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/pairing-requests', PAIR_BODY));
    expect(res.status).toBe(429);
    expect((res.body as JsonObject).code).toBe('RATE_LIMITED');
  });

  it('path guard: %/../ // → 400 INVALID_REQUEST', async () => {
    const ctx = fakeCtx();
    for (const p of ['/personal/v1/pairing%20', '/personal/v1/../v1', '/personal//v1/host']) {
      const res = await handlePhoneRoute(ctx, req('GET', p));
      expect(res.status).toBe(400);
    }
  });
});

// ---------------------------------------------------------------------------
// Authenticated routes.
// ---------------------------------------------------------------------------

describe('host + inbox + local-tasks', () => {
  it('checks an approval receipt by its original identity and rechecks the grant', async () => {
    const ctx = fakeCtx();
    ctx.approvals = {
      enabled: () => true,
      submit: () => ({}), poll: () => ({}), cancel: () => ({}), pending: () => ({}), list: () => ({}),
      decide: () => { throw new Error('receipt read must not submit a decision'); },
      lookup: (device, approvalId) => ({ approvalId, state: 'APPROVED', decision: 'APPROVED', decidedByThisDevice: device.id === 'dev-1' }),
    };
    const path = '/personal/v1/approvals/request-1';
    const result = await handlePhoneRoute(ctx, req('GET', path, authed()));
    expect(result).toMatchObject({ status: 200, body: { approvalId: 'request-1', decision: 'APPROVED', decidedByThisDevice: true } });
    const stale = fakeCtx();
    stale.approvals = ctx.approvals;
    stale.revisionAfter = 2;
    const changed = await handlePhoneRoute(stale, req('GET', path, authed()));
    expect(changed).toMatchObject({ status: 409 });
  });

  it('only measures the requested authenticated relay lane and omits absent lanes', async () => {
    const ctx = fakeCtx();
    const calls: string[] = [];
    ctx.memberRelay = {
      async probeNode(id: string) {
        calls.push(id);
        return id === 'node-1' ? 153 : undefined;
      },
    } as NonNullable<typeof ctx.memberRelay>;
    const read = (rawQuery: string | null, relayIngress = true) =>
      handlePhoneRoute(ctx, req('GET', '/personal/v1/host', authed({ rawQuery, relayIngress })));
    expect((await read(null)).body).not.toHaveProperty('relayMeasurement');
    expect((await read('measureRelay=node-1', false)).body).not.toHaveProperty('relayMeasurement');
    expect((await read('measureRelay=https%3A%2F%2Fexample.org')).status).toBe(400);
    expect(calls).toEqual([]);
    expect((await read('measureRelay=node-1')).body).toHaveProperty('relayMeasurement', { nodeId: 'node-1', latencyMs: 153 });
    expect((await read('measureRelay=missing')).body).not.toHaveProperty('relayMeasurement');
    expect(calls).toEqual(['node-1', 'missing']);
  });

  it('pages large grants within the phone budget and rejects stale or revoked continuations', async () => {
    const ctx = fakeCtx();
    const read = (rawQuery: string | null, relayIngress = true) =>
      handlePhoneRoute(ctx, req('GET', '/personal/v1/host', authed({ rawQuery, relayIngress })));
    expect((await read('scopePage=0')).body).toEqual((await read(null)).body);
    const launchScopes = Array.from({length: 16384}, (_, i) => ({
      backendStoreId: 's'.repeat(38), projectId: String(i).padStart(32, '0'), engineId: 'claude-desktop',
    }));
    const original = ctx.auth.host;
    ctx.auth.host = async (d, boot) => ({ ...await original(d, boot), grantRevision: String(d.revision),
      launchScopes, resources: d.resources, sessions: d.sessions, localScheduleTargets: launchScopes.slice(0, 128) });
    expect((await read(null)).body).toHaveProperty('launchScopes', launchScopes);
    const head = await read('scopePage=0');
    expect(head.status).toBe(200);
    expect(head.body).not.toHaveProperty('launchScopes');
    const { version, total } = (head.body as {scopePage: {version: string; total: number}}).scopePage;
    const chunks: Buffer[] = [];
    const query = (offset: number) => 'scopePage=' + offset + '&scopeVersion=' + version;
    for (let offset = 0; offset < total; offset += 131072) {
      const page = offset ? await read(query(offset), chunks.length % 2 === 0) : head;
      expect(page.status).toBe(200);
      expect(Buffer.byteLength(JSON.stringify(page.body))).toBeLessThan(262144);
      expect(page.body).toMatchObject({scopePage: { version, total, offset }});
      chunks.push(Buffer.from((page.body as {scopePage: {chunk: string}}).scopePage.chunk, 'base64'));
    }
    const bytes = Buffer.concat(chunks);
    expect(bytes.length).toBe(total);
    expect(JSON.parse(bytes.toString())).toEqual({personalHostId:'host-1',storeId:'acs-1',bootId:'boot-1',
      deviceGrantId:'dev-1',grantRevision:'7',launchScopes,resources:makeDevice().resources,
      sessions:makeDevice().sessions,localScheduleTargets:launchScopes.slice(0,128)});
    for (const bad of ['scopePage=1', 'scopePage=131072', 'scopePage=0&scopePage=0', query(0)])
      expect((await read(bad)).status).toBe(400);
    launchScopes.pop();
    expect((await read(query(131072))).status).toBe(409);
    ctx.auth.authenticate = () => fail('DEVICE_REVOKED', 401);
    expect((await read(query(131072))).status).toBe(401);
  });

  it('GET /personal/v1/host merges capabilities per Java', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/host', authed()));
    expect(res.status).toBe(200);
    const body = res.body as JsonObject;
    expect(body.bootId).toBe('boot-1');
    expect(body.capabilities).toMatchObject({
      executionPolicy: true,
      manageExecutionPolicy: true,
      localTasks: true,
      launch: true,
      inbox: true,
      notifications: false,
    });
  });

  it('advertises the member workspace catalog only while a launch-capable phone has a linked host', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    let linked = false;
    ctx.cloudLaunchWorkspaces = {
      available: () => linked,
      directory: async () => ({}), propose: async () => ({}), proposal: async () => ({}),
      proposals: async () => ({}), resolve: async () => ({}),
    };
    const caps = async () => {
      const result = await handlePhoneRoute(ctx, req('GET', '/personal/v1/host', authed()));
      return (result.body as JsonObject).capabilities;
    };
    expect(await caps()).toMatchObject({ launch: true, launchWorkspaces: false });
    linked = true;
    expect(await caps()).toMatchObject({ launchWorkspaces: true });
    ctx.device.actions = ['OBSERVE'];
    expect(await caps()).toMatchObject({ launchWorkspaces: false });
  });

  it('GET /personal/v1/host without POLICY/LAUNCH → merged flags false', async () => {
    const ctx = fakeCtx();
    ctx.device.actions = ['OBSERVE'];
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/host', authed()));
    expect(res.status).toBe(200);
    const caps = (res.body as JsonObject).capabilities as JsonObject;
    expect(caps.manageExecutionPolicy).toBe(false);
    expect(caps.localTasks).toBe(false);
    expect(caps.launch).toBe(false);
  });

  it('GET /personal/v1/inbox refreshes then lists with cursor+limit', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/inbox', authed({ rawQuery: 'cursor=c9&limit=15' })));
    expect(res.status).toBe(200);
    expect(ctx.calls.refresh).toBe(1);
    expect(ctx.calls.auth).toContainEqual(['inbox.list', 'dev-1', 'c9', 15]);
  });

  it('GET /personal/v1/inbox rejects unknown/large limit', async () => {
    const ctx = fakeCtx();
    const bad = await handlePhoneRoute(ctx, req('GET', '/personal/v1/inbox', authed({ rawQuery: 'limit=101' })));
    expect(bad.status).toBe(400);
    const unknown = await handlePhoneRoute(ctx, req('GET', '/personal/v1/inbox', authed({ rawQuery: 'bogus=1' })));
    expect(unknown.status).toBe(400);
  });

  it('GET /personal/v1/inbox revision change → 409 GRANT_REVISION_CHANGED', async () => {
    const ctx = fakeCtx();
    ctx.revisionAfter = 2; // authenticate at dispatch + recheck differs
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/inbox', authed()));
    expect(res.status).toBe(409);
    expect((res.body as JsonObject).code).toBe('GRANT_REVISION_CHANGED');
  });

  it('GET /personal/v1/inbox/{id} → inbox.detail', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/inbox/item-9', authed()));
    expect(res.status).toBe(200);
    expect(ctx.calls.auth).toContainEqual(['inbox.detail', 'dev-1', 'item-9']);
  });

  it('local-tasks absent → 409 LOCAL_SOURCE_NOT_CONFIGURED', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/local-tasks', authed()));
    expect(res.status).toBe(409);
    expect((res.body as JsonObject).code).toBe('LOCAL_SOURCE_NOT_CONFIGURED');
  });

  it('local-tasks present → remote() passthrough + re-authenticate', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/local-tasks/local-1/tasks/t1/messages',
      { text: 'hi' }, authed()));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, path: '/personal/v1/local-tasks/local-1/tasks/t1/messages' });
    const call = ctx.calls.remote[0];
    expect(call.token).toBe('tok');
    expect(call.key).toBeNull();
    const authCalls = ctx.calls.auth.filter(([n]) => n === 'authenticate');
    expect(authCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('local-tasks requestKey body requires exactly one Idempotency-Key', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    const missing = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/local-tasks/local-1/tasks/t1/messages',
      { requestKey: 'k1' }, authed()));
    expect(missing.status).toBe(400);
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/local-tasks/local-1/tasks/t1/messages',
      { requestKey: 'k1' }, authed({ idempotencyKey: 'k1', idempotencyKeyCount: 1 })));
    expect(res.status).toBe(200);
    expect(ctx.calls.remote[0].key).toBe('k1');
  });

  it('GET /personal/v1/usage → list passthrough + forceRefresh honored', async () => {
    const ctx = fakeCtx();
    let forced: boolean | undefined;
    ctx.usage = {
      list: (forceRefresh) => {
        forced = forceRefresh;
        return { schemaVersion: 'usage/1', fetchedAt: '2026-01-01T00:00:00Z', reports: [] };
      },
    };
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/usage', authed({ rawQuery: 'forceRefresh=1' })));
    expect(res.status).toBe(200);
    expect(forced).toBe(true);
    expect((res.body as JsonObject).schemaVersion).toBe('usage/1');
    const plain = await handlePhoneRoute(ctx, req('GET', '/personal/v1/usage', authed()));
    expect(plain.status).toBe(200);
    expect(forced).toBe(false);
  });

  it('GET /personal/v1/usage → 404 when unconfigured, 400 on bad forceRefresh', async () => {
    const ctx = fakeCtx();
    const missing = await handlePhoneRoute(ctx, req('GET', '/personal/v1/usage', authed()));
    expect(missing.status).toBe(404);
    ctx.usage = { list: () => ({ schemaVersion: 'usage/1', fetchedAt: '', reports: [] }) };
    const bad = await handlePhoneRoute(ctx, req('GET', '/personal/v1/usage', authed({ rawQuery: 'forceRefresh=maybe' })));
    expect(bad.status).toBe(400);
  });

  it('GET /personal/v1/host advertises usageReports only when wired', async () => {
    const ctx = fakeCtx();
    const without = await handlePhoneRoute(ctx, req('GET', '/personal/v1/host', authed()));
    expect(((without.body as JsonObject).capabilities as JsonObject).usageReports).toBeUndefined();
    ctx.usage = { list: () => ({ schemaVersion: 'usage/1', fetchedAt: '', reports: [] }) };
    const withUsage = await handlePhoneRoute(ctx, req('GET', '/personal/v1/host', authed()));
    expect(((withUsage.body as JsonObject).capabilities as JsonObject).usageReports).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Input capabilities + transcriptions.
// ---------------------------------------------------------------------------

describe('input capabilities + transcriptions', () => {
  it('GET /personal/v1/input-capabilities projects /api/v2/capabilities', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/capabilities', jsonReply(200, {
      operations: [{
        operation: 'session.message.send.image',
        availability: 'AVAILABLE',
        reasonCode: 'X',
        limits: { maxBytes: 1024 },
      }],
    }));
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/input-capabilities', authed()));
    expect(res.status).toBe(200);
    const body = res.body as JsonObject;
    expect(body.grantRevision).toBe('7');
    expect(body.images).toMatchObject({ available: true, reason: 'MODEL_SUPPORT_MUST_BE_CHECKED', limits: { maxBytes: 1024 } });
    expect(body.messageRequestMaxBytes).toBe(16 * 1024 * 1024);
    expect(body.transcription).toMatchObject({ available: false, reason: 'TRANSCRIPTION_NOT_CONFIGURED', mediaType: 'audio/wav', maxAudioBytes: 1920044 });
    const capCall = ctx.calls.acs.find((c) => c.path === '/api/v2/capabilities')!;
    expect(capCall.binding).toBe('binding-tok');
  });

  it('capabilities non-200 → 503 SOURCE_NOT_READY', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/capabilities', jsonReply(500, {}));
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/input-capabilities', authed()));
    expect(res.status).toBe(503);
    expect((res.body as JsonObject).code).toBe('SOURCE_NOT_READY');
  });

  it('POST /transcriptions without seam → 503 TRANSCRIPTION_NOT_CONFIGURED', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, req('POST', '/personal/v1/transcriptions', authed()));
    expect(res.status).toBe(503);
    expect((res.body as JsonObject).code).toBe('TRANSCRIPTION_NOT_CONFIGURED');
  });

  const wav = (): Uint8Array => {
    const b = Buffer.alloc(6500);
    b.write('RIFF', 0); b.writeUInt32LE(6492, 4); b.write('WAVE', 8); b.write('fmt ', 12);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
    b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
    b.write('data', 36); b.writeUInt32LE(6456, 40);
    return new Uint8Array(b);
  };

  const multipart = (metadata: unknown, audio: Uint8Array, boundary = 'BbAa09'): Uint8Array => {
    const head = `--${boundary}\r\ncontent-disposition: form-data; name="metadata"\r\n\r\n${JSON.stringify(metadata)}\r\n`
      + `--${boundary}\r\ncontent-disposition: form-data; name="audio"; filename="a.wav"\r\ncontent-type: audio/wav\r\n\r\n`;
    const tail = `\r\n--${boundary}--\r\n`;
    return new Uint8Array(Buffer.concat([Buffer.from(head, 'ascii'), Buffer.from(audio), Buffer.from(tail, 'ascii')]));
  };

  it('POST /transcriptions multipart → transcription.submit → 202', async () => {
    const ctx = fakeCtx({ withTranscription: true });
    const request = req('POST', '/personal/v1/transcriptions', authed({
      rawBody: multipart({ requestKey: 'rk-1', sessionId: 's1', audioSha256: 'h'.repeat(64), language: 'auto' }, wav()),
      idempotencyKey: 'rk-1',
      idempotencyKeyCount: 1,
    }));
    attachRequestMeta(request, { contentType: 'multipart/form-data; boundary=BbAa09' });
    const res = await handlePhoneRoute(ctx, request);
    expect(res.status).toBe(202);
    const call = ctx.calls.transcription[0];
    expect(call[0]).toBe('submit');
    expect(call.slice(1, 4)).toEqual(['tok', 'rk-1', 's1']);
    expect(call[5]).toBe(6500);
    expect(call[6]).toBe('auto');
  });

  it('multipart requestKey != Idempotency-Key → 400', async () => {
    const ctx = fakeCtx({ withTranscription: true });
    const request = req('POST', '/personal/v1/transcriptions', authed({
      rawBody: multipart({ requestKey: 'rk-1', sessionId: 's1', audioSha256: 'x' }, wav()),
      idempotencyKey: 'other',
      idempotencyKeyCount: 1,
    }));
    attachRequestMeta(request, { contentType: 'multipart/form-data; boundary=BbAa09' });
    const res = await handlePhoneRoute(ctx, request);
    expect(res.status).toBe(400);
  });

  it('non-multipart content type → 415 AUDIO_MULTIPART_REQUIRED', async () => {
    const ctx = fakeCtx({ withTranscription: true });
    const request = req('POST', '/personal/v1/transcriptions', authed({ rawBody: new Uint8Array(4) }));
    attachRequestMeta(request, { contentType: 'application/json' });
    const res = await handlePhoneRoute(ctx, request);
    expect(res.status).toBe(415);
    expect((res.body as JsonObject).code).toBe('AUDIO_MULTIPART_REQUIRED');
  });

  it('GET/POST cancel on /transcriptions/{id} → get/cancel; DELETE → 403', async () => {
    const ctx = fakeCtx({ withTranscription: true });
    const get = await handlePhoneRoute(ctx, req('GET', '/personal/v1/transcriptions/rk-1', authed()));
    expect(get.status).toBe(200);
    expect(ctx.calls.transcription[0]).toEqual(['get', 'tok', 'rk-1']);
    const cancel = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/transcriptions/rk-1/cancel', {}, authed()));
    expect(cancel.status).toBe(200);
    expect(ctx.calls.transcription[1]).toEqual(['cancel', 'tok', 'rk-1']);
    const del = await handlePhoneRoute(ctx, req('DELETE', '/personal/v1/transcriptions/rk-1', authed()));
    expect(del.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Device + sessions + execution policy + agent proxy.
// ---------------------------------------------------------------------------

describe('device + sessions + execution-policy', () => {
  it('DELETE /personal/v1/device → revoke + 204', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, req('DELETE', '/personal/v1/device', authed()));
    expect(res.status).toBe(204);
    expect(ctx.calls.auth).toContainEqual(['revoke', 'dev-1']);
  });

  it('GET /personal/v1/sessions merges foundation+summary+messages', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1/foundation', jsonReply(200, { sessionId: 's1', state: 'RUNNING' }));
    ctx.acsReplies.set('GET /api/v2/sessions/s1/summary', jsonReply(200, { title: 'T', sessionVersion: 'v3', updatedAt: 11 }));
    ctx.acsReplies.set('GET /api/v2/sessions/s1/messages?limit=30', jsonReply(200, {
      sessionId: 's1',
      hasOlder: true,
      items: [
        { id: 'm1', role: 'user', contentBytes: 5, content: 'hello', createdAt: 1 },
        { id: 'm2', role: 'tool', contentBytes: 9, content: 'x' },
        { id: 'm3', role: 'assistant', contentBytes: 3, contentPreview: 'done' },
      ],
    }));
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/sessions', authed()));
    expect(res.status).toBe(200);
    const rows = res.body as JsonObject[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: 's1', title: 'T', sessionVersion: 'v3', activityWindowLimited: true });
    const activity = rows[0].conversationActivity as JsonObject[];
    expect(activity).toHaveLength(2);
    expect(activity[0]).toMatchObject({ id: 'm1', role: 'user', preview: 'hello' });
    expect(activity[1]).toMatchObject({ id: 'm3', preview: 'done' });
  });

  it('sessions row skipped on foundation 404; other non-200 → 503', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1/foundation', jsonReply(404, {}));
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/sessions', authed()));
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);

    ctx.acsReplies.set('GET /api/v2/sessions/s1/foundation', jsonReply(500, {}));
    const bad = await handlePhoneRoute(ctx, req('GET', '/personal/v1/sessions', authed()));
    expect(bad.status).toBe(503);
    expect((bad.body as JsonObject).code).toBe('UPSTREAM_UNAVAILABLE');
  });

  it('execution-policy GET forwards and returns upstream body', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1/execution-policy', jsonReply(200, { revision: 3 }));
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/sessions/s1/execution-policy', authed()));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ revision: 3 });
    expect(ctx.calls.auth).toContainEqual(['authorize', 'tok', 's1', 'OBSERVE']);
  });

  it('execution-policy defaults resolves the project route', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1/execution-policy', jsonReply(200, { projectId: 'proj-9' }));
    ctx.acsReplies.set('GET /api/v2/projects/proj-9/execution-policy-defaults', jsonReply(200, { mode: 'STANDARD' }));
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/sessions/s1/execution-policy-defaults', authed()));
    expect(res.status).toBe(200);
    expect(ctx.calls.acs.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/v2/client-sessions',
      'GET /api/v2/sessions/s1/execution-policy',
      'GET /api/v2/projects/proj-9/execution-policy-defaults',
    ]);
  });

  it('execution-policy PUT validates and forwards stripped body', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('PUT /api/v2/sessions/s1/execution-policy', jsonReply(200, { applied: true }));
    const bad = await handlePhoneRoute(ctx, jsonReq('PUT', '/personal/v1/agent/sessions/s1/execution-policy',
      { expectedRevision: 0, requestedMode: 'NOPE', permissionSemanticsVersion: 1, pendingApprovalAction: 'X' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(bad.status).toBe(400);

    const res = await handlePhoneRoute(ctx, jsonReq('PUT', '/personal/v1/agent/sessions/s1/execution-policy',
      { expectedRevision: 2, requestedMode: 'AUTO_APPROVE', permissionSemanticsVersion: 2, pendingApprovalAction: 'RETAIN' },
      authed({ idempotencyKey: 'k-1', idempotencyKeyCount: 1 })));
    expect(res.status).toBe(200);
    const call = ctx.calls.acs.find((c) => c.method === 'PUT')!;
    expect(call.key).toBe('k-1');
    expect(JSON.parse(Buffer.from(call.body!).toString('utf8'))).toEqual({
      expectedRevision: 2, requestedMode: 'AUTO_APPROVE', permissionSemanticsVersion: 2, pendingApprovalAction: 'RETAIN',
    });
    expect(ctx.calls.auth).toContainEqual(['authorize', 'tok', 's1', 'POLICY']);
  });

  it('execution-policy PUT on session route forbids projectId', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, jsonReq('PUT', '/personal/v1/agent/sessions/s1/execution-policy',
      { expectedRevision: 2, requestedMode: 'STANDARD', permissionSemanticsVersion: 2, pendingApprovalAction: 'RETAIN', projectId: 'p1' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(res.status).toBe(400);
  });
});

describe('assignment-options + agent proxy', () => {
  it('GET assignment-options projects profiles+models (≤100)', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/agent-profiles', jsonReply(200, {
      profiles: [{ id: 'p1', name: 'n', description: 'd', revision: '1', extra: 'drop' }],
    }));
    ctx.acsReplies.set('GET /api/v2/model-catalog', jsonReply(200, {
      items: [
        { configured: true, availability: 'AVAILABLE', modelAlias: 'm1', providerDisplayName: 'P', drop: 1 },
        { configured: false, availability: 'AVAILABLE', modelAlias: 'm2' },
      ],
    }));
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/sessions/s1/assignment-options', authed()));
    expect(res.status).toBe(200);
    const body = res.body as JsonObject;
    expect(body.schemaVersion).toBe('personal-assignment-options/1');
    expect(body.profiles).toEqual([{ id: 'p1', name: 'n', description: 'd', revision: '1' }]);
    expect(body.models).toEqual([{ modelAlias: 'm1', providerDisplayName: 'P' }]);
  });

  it('POST /agent/sessions/{sid}/messages forwards raw body + idempotency + binding', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('POST /api/v2/sessions/s1/messages', jsonReply(200, { receipt: 'ok' }));
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/sessions/s1/messages',
      { content: 'hi' }, authed({ idempotencyKey: 'k-9', idempotencyKeyCount: 1 })));
    expect(res.status).toBe(200);
    const call = ctx.calls.acs.find((c) => c.method === 'POST' && c.path === '/api/v2/sessions/s1/messages')!;
    expect(call.key).toBe('k-9');
    expect(call.binding).toBe('binding-tok');
    expect(JSON.parse(Buffer.from(call.body!).toString('utf8'))).toEqual({ content: 'hi' });
    expect(ctx.calls.auth).toContainEqual(['authorize', 'tok', 's1', 'INTERACT']);
  });

  it('POST message without Idempotency-Key → 400', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/sessions/s1/messages',
      { content: 'hi' }, authed()));
    expect(res.status).toBe(400);
  });

  it('approvals decision: lookup binds session then forwards', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/approvals/a-1', jsonReply(200, { approvalId: 'a-1', sessionId: 's1' }));
    ctx.acsReplies.set('POST /api/v2/approvals/a-1/decisions', jsonReply(200, { decided: true }));
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/approvals/a-1/decisions',
      { expectedVersion: 1, fingerprint: 'fp-1', decision: 'APPROVE' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(res.status).toBe(200);
    expect(ctx.calls.acs.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/v2/client-sessions',
      'GET /api/v2/approvals/a-1',
      'POST /api/v2/approvals/a-1/decisions',
    ]);
    expect(ctx.calls.auth).toContainEqual(['authorize', 'tok', 's1', 'APPROVE']);
  });

  it('operations lookup POST forwards prepared body after session binding', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('POST /api/v2/operations/lookup', jsonReply(200, { found: true }));
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/operations/lookup',
      { operation: 'session.message', resourceId: 's1', idempotencyKey: 'key-1' },
      authed({ idempotencyKey: 'key-1', idempotencyKeyCount: 1 })));
    expect(res.status).toBe(200);
    const call = ctx.calls.acs.find((c) => c.method === 'POST' && c.path === '/api/v2/operations/lookup')!;
    expect(JSON.parse(Buffer.from(call.body!).toString('utf8')))
      .toEqual({ operation: 'session.message', resourceId: 's1', idempotencyKey: 'key-1' });
  });

  it('approval list enforces per-item session binding', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1/approvals', jsonReply(200, {
      items: [{ approvalId: 'a-1', sessionId: 's1' }, { approvalId: 'a-2', sessionId: 'other' }],
    }));
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/sessions/s1/approvals', authed()));
    expect(res.status).toBe(403);
    expect((res.body as JsonObject).code).toBe('APPROVAL_BINDING_MISMATCH');
  });

  it('attachment passes through upstream bytes + content type', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1/messages/m1/attachments/at1/bytes', {
      status: 200,
      body: new Uint8Array([1, 2, 3]),
      contentType: 'image/png',
    });
    const res = await handlePhoneRoute(ctx,
      req('GET', '/personal/v1/agent/sessions/s1/messages/m1/attachments/at1/bytes', authed()));
    expect(res.status).toBe(200);
    expect(res.contentType).toBe('image/png');
    expect(Buffer.from(res.bodyBytes!).equals(Buffer.from([1, 2, 3]))).toBe(true);
  });

  it('attachment with non-image content type → 415', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1/messages/m1/attachments/at1/bytes', {
      status: 200, body: new Uint8Array([1]), contentType: 'application/pdf',
    });
    const res = await handlePhoneRoute(ctx,
      req('GET', '/personal/v1/agent/sessions/s1/messages/m1/attachments/at1/bytes', authed()));
    expect(res.status).toBe(415);
    expect((res.body as JsonObject).code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('unknown /agent route → 403 OPERATION_NOT_ALLOWED; non-agent → 403', async () => {
    const ctx = fakeCtx();
    const a = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/secrets', authed()));
    expect(a.status).toBe(403);
    const b = await handlePhoneRoute(ctx, req('GET', '/personal/v1/whatever', authed()));
    expect(b.status).toBe(403);
    expect((b.body as JsonObject).code).toBe('OPERATION_NOT_ALLOWED');
  });

  it('GET proxy allows limit/cursor/before only', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1/messages?limit=5', jsonReply(200, { items: [] }));
    const ok = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/sessions/s1/messages', authed({ rawQuery: 'limit=5' })));
    expect(ok.status).toBe(200);
    const bad = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/sessions/s1/messages', authed({ rawQuery: 'bogus=1' })));
    expect(bad.status).toBe(400);
  });

  it('runs POST resolves session via GET run before dispatch', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/runs/r-1', jsonReply(200, { sessionId: 's1' }));
    ctx.acsReplies.set('POST /api/v2/runs/r-1/commands', jsonReply(200, { accepted: true }));
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/runs/r-1/commands',
      { intent: 'STOP' }, authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(res.status).toBe(200);
    expect(ctx.calls.acs.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/v2/client-sessions',
      'GET /api/v2/runs/r-1',
      'POST /api/v2/runs/r-1/commands',
    ]);
    expect(ctx.calls.auth).toContainEqual(['authorize', 'tok', 's1', 'CONTROL']);
  });
});

// ---------------------------------------------------------------------------
// M03 ports — sessions detail/patch/settings/controls/archive, runs
// continue + evidence reads, approval advance/controls, extended collab
// routes, auxiliary-list truncation, agentSessions/childMessages seams.
// ---------------------------------------------------------------------------

describe('agent proxy — ported v2 routes', () => {
  it('session detail GET forwards verbatim; unknown query fails', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1', jsonReply(200, { entityId: 's1' }));
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/sessions/s1', authed()));
    expect(res.status).toBe(200);
    expect(ctx.calls.acs.map((c) => `${c.method} ${c.path}`)).toContain('GET /api/v2/sessions/s1');

    const bad = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/sessions/s1',
      authed({ rawQuery: 'limit=1' })));
    expect(bad.status).toBe(400);
  });

  it('session PATCH enforces whitelist + expectedSessionVersion + Idempotency-Key', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('PATCH /api/v2/sessions/s1', jsonReply(200, { entityId: 's1' }));
    const ok = await handlePhoneRoute(ctx, jsonReq('PATCH', '/personal/v1/agent/sessions/s1',
      { expectedSessionVersion: 3, title: 'renamed' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(ok.status).toBe(200);
    const forwarded = ctx.calls.acs.find((c) => c.method === 'PATCH' && c.path === '/api/v2/sessions/s1')!;
    expect(JSON.parse(Buffer.from(forwarded.body!).toString('utf8')))
      .toEqual({ expectedSessionVersion: 3, title: 'renamed' });
    expect(ctx.calls.auth).toContainEqual(['authorize', 'tok', 's1', 'INTERACT']);

    const noKey = await handlePhoneRoute(ctx, jsonReq('PATCH', '/personal/v1/agent/sessions/s1',
      { expectedSessionVersion: 3 }, authed()));
    expect(noKey.status).toBe(400);

    const permissionMode = await handlePhoneRoute(ctx, jsonReq('PATCH', '/personal/v1/agent/sessions/s1',
      { expectedSessionVersion: 3, permissionMode: 'RELAXED' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(permissionMode.status).toBe(400);

    const noVersion = await handlePhoneRoute(ctx, jsonReq('PATCH', '/personal/v1/agent/sessions/s1',
      { title: 'x' }, authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(noVersion.status).toBe(400);
  });

  it('model-settings GET/PATCH forward; settings object + applyPolicy validated', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1/model-settings', jsonReply(200, { revision: 2 }));
    ctx.acsReplies.set('PATCH /api/v2/sessions/s1/model-settings', jsonReply(200, { revision: 3 }));
    const get = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/sessions/s1/model-settings', authed()));
    expect(get.status).toBe(200);
    const patch = await handlePhoneRoute(ctx, jsonReq('PATCH', '/personal/v1/agent/sessions/s1/model-settings',
      { expectedSettingsRevision: 2, settings: { modelAlias: 'm-1' } },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(patch.status).toBe(200);

    const noSettings = await handlePhoneRoute(ctx, jsonReq('PATCH', '/personal/v1/agent/sessions/s1/model-settings',
      { expectedSettingsRevision: 2 }, authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(noSettings.status).toBe(400);
    const badPolicy = await handlePhoneRoute(ctx, jsonReq('PATCH', '/personal/v1/agent/sessions/s1/model-settings',
      { expectedSettingsRevision: 2, applyPolicy: 'NOW', settings: {} },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(badPolicy.status).toBe(400);
  });

  it('automation-controls GET/POST + archive POST validate control bodies', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1/automation-controls', jsonReply(200, { version: 1 }));
    ctx.acsReplies.set('POST /api/v2/sessions/s1/automation-controls', jsonReply(200, { version: 2 }));
    ctx.acsReplies.set('POST /api/v2/sessions/s1/archive', jsonReply(200, { archived: true }));
    const get = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/sessions/s1/automation-controls', authed()));
    expect(get.status).toBe(200);
    const post = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/sessions/s1/automation-controls',
      { expectedVersion: 1, control: 'PAUSE_AUTOMATION' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(post.status).toBe(200);
    expect(ctx.calls.auth).toContainEqual(['authorize', 'tok', 's1', 'CONTROL']);

    const badControl = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/sessions/s1/automation-controls',
      { expectedVersion: 1, control: 'STOP' }, authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(badControl.status).toBe(400);

    const archive = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/sessions/s1/archive',
      { expectedSessionVersion: 2, reason: 'done' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(archive.status).toBe(200);
    const archiveNoVersion = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/sessions/s1/archive',
      {}, authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(archiveNoVersion.status).toBe(400);
  });

  it('run continue accepts empty or guarded body; unknown fields fail', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/runs/r-1', jsonReply(200, { sessionId: 's1' }));
    ctx.acsReplies.set('POST /api/v2/runs/r-1/continue', jsonReply(200, { state: 'RUNNING' }));
    const empty = await handlePhoneRoute(ctx, req('POST', '/personal/v1/agent/runs/r-1/continue',
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(empty.status).toBe(200);
    const guarded = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/runs/r-1/continue',
      { expectedStateVersion: 2, message: 'go' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(guarded.status).toBe(200);
    const bogus = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/runs/r-1/continue',
      { bogus: 1 }, authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(bogus.status).toBe(400);
  });

  it('run evidence GETs forward with per-surface query whitelists', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/runs/r-1', jsonReply(200, { sessionId: 's1' }));
    for (const surface of ['activities', 'reasoning', 'output', 'diff', 'review', 'workspace-conflicts']) {
      ctx.acsReplies.set(`GET /api/v2/runs/r-1/${surface}`, jsonReply(200, { surface }));
    }
    ctx.acsReplies.set('GET /api/v2/runs/r-1/activities?afterCursor=c9&limit=5', jsonReply(200, { surface: 'activities' }));
    ctx.acsReplies.set('GET /api/v2/runs/r-1/diff?page=1&pageSize=20', jsonReply(200, { surface: 'diff' }));
    const activities = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/runs/r-1/activities',
      authed({ rawQuery: 'afterCursor=c9&limit=5' })));
    expect(activities.status).toBe(200);
    const diff = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/runs/r-1/diff',
      authed({ rawQuery: 'page=1&pageSize=20' })));
    expect(diff.status).toBe(200);
    for (const surface of ['reasoning', 'output', 'review', 'workspace-conflicts']) {
      const res = await handlePhoneRoute(ctx, req('GET', `/personal/v1/agent/runs/r-1/${surface}`, authed()));
      expect(res.status).toBe(200);
    }
    const badDiff = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/runs/r-1/diff',
      authed({ rawQuery: 'limit=1' })));
    expect(badDiff.status).toBe(400);
    const badSurface = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/runs/r-1/reasoning',
      authed({ rawQuery: 'afterCursor=c' })));
    expect(badSurface.status).toBe(400);
  });

  it('approval advance/controls share the advance guard; CANCEL omits fingerprint', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/approvals/a-1', jsonReply(200, { approvalId: 'a-1', sessionId: 's1' }));
    ctx.acsReplies.set('POST /api/v2/approvals/a-1/advance', jsonReply(200, { advanced: true }));
    ctx.acsReplies.set('POST /api/v2/approvals/a-1/controls', jsonReply(200, { controlled: true }));
    const advance = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/approvals/a-1/advance',
      { expectedVersion: 1, fingerprint: 'fp-1', control: 'PROCEED' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(advance.status).toBe(200);
    const cancel = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/approvals/a-1/advance',
      { expectedVersion: 1, control: 'CANCEL' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(cancel.status).toBe(200);
    const noFp = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/approvals/a-1/advance',
      { expectedVersion: 1, control: 'PROCEED' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(noFp.status).toBe(400);
    const controls = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/approvals/a-1/controls',
      { expectedVersion: 1, fingerprint: 'fp-1', control: 'RETRY' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(controls.status).toBe(200);
  });

  it('collab routes upstream-implemented: rework/revisions/reviews/repairs/recover forward', async () => {
    const ctx = fakeCtx();
    // COLLABORATE/ADOPT grants beyond the stock fixture set.
    ctx.device.actions = [...ctx.device.actions!, 'COLLABORATE', 'ADOPT'];
    ctx.acsReplies.set('GET /api/v2/runs/r-1', jsonReply(200, { sessionId: 's1' }));
    ctx.acsReplies.set('GET /api/v2/runs/r-1/collaboration-groups/g-1', jsonReply(200, {
      entityId: 'g-1',
      children: [{ entityId: 'e-1', groupId: 'g-1' }],
      previews: [{ entityId: 'pv-1', groupId: 'g-1' }],
      reviews: [{ entityId: 'rv-1', groupId: 'g-1' }],
      adoptions: [{ entityId: 'ad-1', groupId: 'g-1' }],
      repairs: [{ entityId: 'rp-1', groupId: 'g-1' }],
    }));
    // Explicit per-path replies — a `POST *` wildcard would shadow the
    // client-sessions binding registration and break bindingFor().
    for (const tail of [
      'executions/e-1/rework',
      'previews/pv-1/revisions',
      'previews/pv-1/reviews',
      'adoptions/ad-1/repairs',
      'repairs/rp-1/recover',
    ]) {
      ctx.acsReplies.set(`POST /api/v2/runs/r-1/collaboration-groups/g-1/${tail}`, jsonReply(200, { ok: true }));
    }
    ctx.acsReplies.set('GET /api/v2/runs/r-1/collaboration-groups/g-1/reviews/rv-1', jsonReply(200, { ok: true }));

    const rework = await handlePhoneRoute(ctx, jsonReq('POST',
      '/personal/v1/agent/runs/r-1/collaboration-groups/g-1/executions/e-1/rework', {},
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(rework.status).toBe(200);
    const revision = await handlePhoneRoute(ctx, jsonReq('POST',
      '/personal/v1/agent/runs/r-1/collaboration-groups/g-1/previews/pv-1/revisions', {},
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(revision.status).toBe(200);
    const previewReview = await handlePhoneRoute(ctx, jsonReq('POST',
      '/personal/v1/agent/runs/r-1/collaboration-groups/g-1/previews/pv-1/reviews', {},
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(previewReview.status).toBe(200);
    const reviewRead = await handlePhoneRoute(ctx, req('GET',
      '/personal/v1/agent/runs/r-1/collaboration-groups/g-1/reviews/rv-1', authed()));
    expect(reviewRead.status).toBe(200);
    const repairs = await handlePhoneRoute(ctx, jsonReq('POST',
      '/personal/v1/agent/runs/r-1/collaboration-groups/g-1/adoptions/ad-1/repairs', {},
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(repairs.status).toBe(200);
    const recover = await handlePhoneRoute(ctx, jsonReq('POST',
      '/personal/v1/agent/runs/r-1/collaboration-groups/g-1/repairs/rp-1/recover', {},
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(recover.status).toBe(200);

    // Non-member entities stay bound to the group — DEVICE_SCOPE_DENIED.
    ctx.acsReplies.set('GET /api/v2/runs/r-1/collaboration-groups/g-1', jsonReply(200, {
      entityId: 'g-1', children: [], previews: [], reviews: [], adoptions: [], repairs: [],
    }));
    const stranger = await handlePhoneRoute(ctx, jsonReq('POST',
      '/personal/v1/agent/runs/r-1/collaboration-groups/g-1/executions/e-9/rework', {},
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(stranger.status).toBe(403);
  });

  it('collaboration-evidence family stays closed (Registered WORKER only)', async () => {
    const ctx = fakeCtx();
    for (const [method, tail] of [
      ['POST', 'collaboration-evidence'],
      ['GET', 'collaboration-evidence/ex-1'],
      ['GET', 'collaboration-evidence/ex-1/bytes'],
      ['POST', 'collaboration-evidence/ex-1/upload-ack'],
    ] as const) {
      const res = await handlePhoneRoute(ctx, method === 'GET'
        ? req('GET', `/personal/v1/agent/runs/r-1/${tail}`, authed())
        : jsonReq('POST', `/personal/v1/agent/runs/r-1/${tail}`, {},
          authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
      expect(res.status).toBe(403);
    }
  });

  it('auxiliary list GET truncates honestly with marker; non-limit query fails', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1/auxiliary-sessions?limit=2', jsonReply(200, {
      items: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }],
    }));
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/sessions/s1/auxiliary-sessions',
      authed({ rawQuery: 'limit=2' })));
    expect(res.status).toBe(200);
    const body = JSON.parse(Buffer.from(res.bodyBytes!).toString('utf8')) as JsonObject;
    expect((body.items as unknown[]).length).toBe(2);
    expect(body.truncated).toBe(true);

    const bad = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/sessions/s1/auxiliary-sessions',
      authed({ rawQuery: 'cursor=x' })));
    expect(bad.status).toBe(400);
  });

  it('agentSessions seam: create/session-requests/deliver/material-uploads delegate', async () => {
    const ctx = fakeCtx();
    const seen: [string, ...unknown[]][] = [];
    ctx.agentSessions = {
      createSession: (token, body, key) => { seen.push(['create', token, body, key]); return { status: 202, body: { state: 'DISPATCHED' } }; },
      sessionRequest: (token, key) => { seen.push(['request', token, key]); return { status: 200, body: { state: 'OBSERVED' } }; },
      deliver: (token, sid, tid, body, key) => { seen.push(['deliver', token, sid, tid, body, key]); return { status: 200, body: { state: 'OBSERVED' } }; },
      materialUpload: (token, project, tail, method, body, key) => {
        seen.push(['material', token, project, tail, method, body, key]);
        return { status: 200, body: { uploadKey: 'u-1' } };
      },
    };
    const create = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/agent/sessions',
      { requestKey: 'rk-1', title: 't' }, authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(create.status).toBe(202);
    const request = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/session-requests/rk-1', authed()));
    expect(request.status).toBe(200);
    const deliver = await handlePhoneRoute(ctx, jsonReq('POST',
      '/personal/v1/agent/sessions/aux-1/auxiliary-turns/turn-1/deliver', { answer: 'yes' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(deliver.status).toBe(200);
    const upload = await handlePhoneRoute(ctx, jsonReq('POST',
      '/personal/v1/agent/projects/p1/material-uploads', { displayName: 'a.png' },
      authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(upload.status).toBe(200);
    expect(seen.map((s) => s[0])).toEqual(['create', 'request', 'deliver', 'material']);
    expect(seen[3]![2]).toBe('p1');
    expect(seen[3]![3]).toEqual([]);

    const noSeam = fakeCtx();
    const res = await handlePhoneRoute(noSeam, jsonReq('POST', '/personal/v1/agent/sessions',
      { requestKey: 'rk-1' }, authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(res.status).toBe(503);
  });

  it('childMessages seam: group execution messages delegate with raw query', async () => {
    const ctx = fakeCtx();
    const seen: [string, ...unknown[]][] = [];
    ctx.childMessages = {
      messages: (token, runId, groupId, childId, rawQuery) => {
        seen.push(['messages', token, runId, groupId, childId, rawQuery]);
        return { status: 200, body: { schemaVersion: 'child-messages/1' } };
      },
    };
    const res = await handlePhoneRoute(ctx, req('GET',
      '/personal/v1/agent/runs/r-1/collaboration-groups/g-1/executions/e-1/messages',
      authed({ rawQuery: 'limit=25' })));
    expect(res.status).toBe(200);
    expect(seen).toEqual([['messages', 'tok', 'r-1', 'g-1', 'e-1', 'limit=25']]);

    const noSeam = fakeCtx();
    const missing = await handlePhoneRoute(noSeam, req('GET',
      '/personal/v1/agent/runs/r-1/collaboration-groups/g-1/executions/e-1/messages', authed()));
    expect(missing.status).toBe(503);
  });

  it('authorized-scope returns the picker with revision check; model-options projects catalog', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/authorized-scope', authed()));
    expect(res.status).toBe(200);
    expect((res.body as JsonObject).schemaVersion).toBe('authorized-scope/1');

    // No sessionId → CREATE grant required (device lacks it).
    const denied = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/model-options', authed()));
    expect(denied.status).toBe(403);

    ctx.acsReplies.set('GET /api/v2/model-catalog', jsonReply(200, {
      catalogRevision: 'r7',
      defaultModel: 'm-1',
      items: [
        { providerId: 'p1', modelAlias: 'm-1', providerDisplayName: 'P One', configured: true, availability: 'AVAILABLE' },
        { providerId: 'p2', modelAlias: 'm-2', configured: false, availability: 'AVAILABLE' },
        { providerId: 'p3', modelAlias: 'm-3', configured: true, availability: 'DISABLED' },
      ],
    }));
    const options = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/model-options',
      authed({ rawQuery: 'sessionId=s1' })));
    expect(options.status).toBe(200);
    const body = options.body as JsonObject;
    expect(body.schemaVersion).toBe('acs-model-options/1');
    expect((body.items as JsonObject[]).map((m) => m.modelAlias)).toEqual(['m-1']);
    expect(body.defaultSelection).toEqual({ providerId: 'p1', modelAlias: 'm-1' });

    const badQuery = await handlePhoneRoute(ctx, req('GET', '/personal/v1/agent/model-options',
      authed({ rawQuery: 'bogus=1' })));
    expect(badQuery.status).toBe(400);
  });
});

describe('client access', () => {
  it('production refuses relay-ingress mutations before forwarding when rights are unconfigured', async () => {
    const ctx = fakeCtx({ withClient: true });
    delete ctx.config.allowUnlicensedDevelopment;
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/client/conversations/c1.x/messages',
      { requestId: 'r1' }, { ...authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 }), relayIngress: true }));
    expect(res.status).toBe(503);
    expect(ctx.calls.client).toHaveLength(0);
    expect(ctx.calls.acs).toHaveLength(0);
  });
  it('LAN-ingress mutations ride the free lane when rights are unconfigured', async () => {
    const ctx = fakeCtx({ withClient: true });
    delete ctx.config.allowUnlicensedDevelopment;
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/client/conversations/c1.x/messages',
      { requestId: 'r1' }, authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(res.status).toBe(202);
    expect(ctx.calls.client).toHaveLength(1);
  });
  it('voice submit stays member-gated even on LAN ingress', async () => {
    const ctx = fakeCtx({ withClient: true });
    delete ctx.config.allowUnlicensedDevelopment;
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/transcriptions',
      { sessionId: 'c1.x' }, authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(res.status).toBe(503);
    expect(ctx.calls.client).toHaveLength(0);
  });
  it('POST delegates to clientAccess.handle → 202', async () => {
    const ctx = fakeCtx({ withClient: true });
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/client/conversations/c1.x/messages',
      { requestId: 'r1' }, authed({ idempotencyKey: 'k', idempotencyKeyCount: 1 })));
    expect(res.status).toBe(202);
    const call = ctx.calls.client[0];
    expect(call.token).toBe('tok');
    expect(call.tail).toBe('/conversations/c1.x/messages');
    expect(call.body).toEqual({ requestId: 'r1' });
    expect(call.key).toBe('k');
  });

  it('POST /receipts/lookup → 200 (Java exception)', async () => {
    const ctx = fakeCtx({ withClient: true });
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/client/receipts/lookup', {}, authed()));
    expect(res.status).toBe(200);
  });

  it('wrong X-Client-Access-Version → 409 PROTOCOL_VERSION_UNSUPPORTED (envelope)', async () => {
    const ctx = fakeCtx({ withClient: true });
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/client/manifest', authed({ clientAccessVersion: 'x' })));
    expect(res.status).toBe(409);
    expect(((res.body as JsonObject).error as JsonObject).code).toBe('PROTOCOL_VERSION_UNSUPPORTED');
  });

  it('malformed POST JSON → 422 INVALID_REQUEST (wire codec, not body())', async () => {
    const ctx = fakeCtx({ withClient: true });
    const res = await handlePhoneRoute(ctx, req('POST', '/personal/v1/client/receipts/lookup', authed({
      rawBody: new Uint8Array(Buffer.from('{bad', 'utf8')),
    })));
    expect(res.status).toBe(422);
    const err = (res.body as JsonObject).error as JsonObject;
    expect(err.code).toBe('INVALID_REQUEST');
  });

  it('client errors remap to the envelope shape', async () => {
    const ctx = fakeCtx({ withClient: true });
    ctx.clientAccess = { handle: () => fail('IDEMPOTENCY_KEY_REUSED', 409) };
    const res = await handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/client/receipts/lookup', {}, authed()));
    expect(res.status).toBe(409);
    const err = (res.body as JsonObject).error as JsonObject;
    expect(err.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(err.sourceCode).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(err.retryable).toBe(false);
    expect(err.requestId).toBeTypeOf('string');
  });

  it('absent seam → 503 SOURCE_NOT_CONFIGURED (envelope)', async () => {
    const ctx = fakeCtx();
    const res = await handlePhoneRoute(ctx, req('GET', '/personal/v1/client/manifest', authed()));
    expect(res.status).toBe(503);
    expect(((res.body as JsonObject).error as JsonObject).code).toBe('SOURCE_NOT_CONFIGURED');
  });
});

// ---------------------------------------------------------------------------
// Owner API — Java ownerHandler under /api/v2/personal-access.
// ---------------------------------------------------------------------------

const creds: OwnerCredentials = { ownerToken: 'owner-tok', ownerClientToken: 'client-tok' };

const ownerReq = (
  method: string, path: string, over: Partial<HttpRequest> = {},
): HttpRequest => req(method, path, {
  clientIp: '127.0.0.1',
  authorization: 'Bearer owner-tok',
  authorizationCount: 1,
  clientSessionHeader: 'client-tok',
  ...over,
});

describe('owner gate', () => {
  it('admits complete large owner grant bodies only on scope routes', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    const root = '/api/v2/personal-access/';
    const launchScopes = Array.from({length: 1000}, (_, i) => ({
      backendStoreId: 'local-1', projectId: 'project-' + i, engineId: 'claude-desktop',
    }));
    const send = (path: string, body: JsonObject, method = 'PUT') => {
      const rawBody = Buffer.from(JSON.stringify(body));
      expect(rawBody.length).toBeGreaterThan(65536);
      return handleOwnerRoute(ctx, ownerReq(method, root + path, { rawBody }), creds);
    };
    ctx.localSchedules = {} as NonNullable<typeof ctx.localSchedules>;
    Object.assign(ctx.auth, { setLocalScheduleGrant: (id: string, body: JsonObject) => ({id, ...body}) });
    const grant = { expectedRevision: 0, launchScopes };
    const saved = await send('devices/dev-1/local-schedule-grant', grant);
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({id: 'dev-1', ...grant});
    const scope = {requestId:'scope-1',resources:[],launchScopes,actions:['OBSERVE','LAUNCH']};
    expect((await send('pairing-invitations', scope, 'POST')).status).toBe(201);
    expect((await send('devices/dev-1/scope', {...scope, expectedGrantRevision:'7'})).status).toBe(200);
    expect((await send('pairing-requests/pr-1/decisions', grant, 'POST')).status).toBe(413);
  });
  it('non-loopback peer → 403 LOCAL_OWNER_REQUIRED', async () => {
    const res = await handleOwnerRoute(fakeCtx(), ownerReq('GET', '/api/v2/personal-access/devices', { clientIp: '10.0.0.5' }), creds);
    expect(res.status).toBe(403);
    expect((res.body as JsonObject).code).toBe('LOCAL_OWNER_REQUIRED');
  });

  it('wrong bearer → 401 UNAUTHORIZED', async () => {
    const res = await handleOwnerRoute(fakeCtx(), ownerReq('GET', '/api/v2/personal-access/devices', { authorization: 'Bearer nope' }), creds);
    expect(res.status).toBe(401);
  });

  it('missing client session → 401 UNAUTHORIZED', async () => {
    const res = await handleOwnerRoute(fakeCtx(), ownerReq('GET', '/api/v2/personal-access/devices', { clientSessionHeader: undefined }), creds);
    expect(res.status).toBe(401);
  });
});

describe('owner routes', () => {
  it('exposes member account details to the Windows owner without enabling GUI credential access', async () => {
    const ctx = fakeCtx();
    const account = { memberId: 'member-1', email: 'owner@example.test', planTitle: 'Standard' };
    ctx.member = { accountDetails: async () => account } as unknown as import('../src/member-enrollment.js').MemberEnrollment;
    const path = '/api/v2/personal-access/member-session';
    expect((await handleOwnerRoute(ctx, ownerReq('GET', `${path}/account`), creds)).status).toBe(404);

    ctx.windowsMemberAccount = true;
    const result = await handleOwnerRoute(ctx, ownerReq('GET', `${path}/account`), creds);
    expect(result.status).toBe(200);
    expect(result.body).toEqual(account);
    expect((await handleOwnerRoute(ctx, ownerReq('GET', `${path}/account`, { clientSessionHeader: undefined }), creds)).status).toBe(401);
    expect((await handleOwnerRoute(ctx, ownerReq('GET', `${path}/access`), creds)).status).toBe(404);
  });

  it.each(['zh-Hant-TW', 'en-GB', 'fr-FR'])('forwards the Mac email locale %s', async (lang) => {
    const ctx = fakeCtx();
    const email = 'owner@example.test';
    const origin = 'https://member.test';
    const calls: unknown[][] = [];
    ctx.member = {
      begin: async (...args: unknown[]) => {
        calls.push(args);
        return { id: 'enrollment' };
      },
    } as unknown as import('../src/member-enrollment.js').MemberEnrollment;
    const res = await handleOwnerRoute(ctx, ownerReq('POST', '/api/v2/personal-access/member-session/email-code', {
      rawBody: new Uint8Array(Buffer.from(JSON.stringify({ email, origin, lang }), 'utf8')),
    }), creds);
    expect(res.status).toBe(200);
    expect(calls).toEqual([[origin, false, { email, lang }]]);
  });

  it('GET capabilities → ownerStatus + certificate + actions view', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    const res = await handleOwnerRoute(ctx, ownerReq('GET', '/api/v2/personal-access/capabilities'), creds);
    expect(res.status).toBe(200);
    const body = res.body as JsonObject;
    expect(body.personalHostId).toBe('host-1');
    expect(body.certificateSha256).toBe('aa'.repeat(32));
    expect(body.certificateNames).toEqual([[2, 'gw.test']]);
    expect(body.bindAddress).toBe('127.0.0.1');
    expect(body.supportedActions).toContain('LAUNCH');
    expect(body.resourceScopeVersion).toBe(2);
    expect(body.localSource).toMatchObject({ available: true });
  });

  it('POST pairing-invitations sessions form → probes + invitation + pem', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1', jsonReply(200, {}));
    const res = await handleOwnerRoute(ctx, ownerReq('POST', '/api/v2/personal-access/pairing-invitations', {
      rawBody: new Uint8Array(Buffer.from(JSON.stringify({
        requestId: 'rq-1', sessions: ['s1'], actions: ['OBSERVE', 'CONTROL'],
      }), 'utf8')),
    }), creds);
    expect(res.status).toBe(201);
    const body = res.body as JsonObject;
    expect(body.certificatePem).toContain('BEGIN CERTIFICATE');
    expect(ctx.calls.auth[0]).toEqual(['invitation', 'rq-1', ['s1'], ['CONTROL', 'OBSERVE'], 'aa'.repeat(32)]);
  });

  it('sessions probe non-200 → 409 SOURCE_NOT_READY', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1', jsonReply(500, {}));
    const res = await handleOwnerRoute(ctx, ownerReq('POST', '/api/v2/personal-access/pairing-invitations', {
      rawBody: new Uint8Array(Buffer.from(JSON.stringify({ requestId: 'rq', sessions: ['s1'], actions: ['OBSERVE'] }), 'utf8')),
    }), creds);
    expect(res.status).toBe(409);
    expect((res.body as JsonObject).code).toBe('SOURCE_NOT_READY');
  });

  it('resources + sessions together → 400 INVALID_SCOPE', async () => {
    const ctx = fakeCtx();
    const res = await handleOwnerRoute(ctx, ownerReq('POST', '/api/v2/personal-access/pairing-invitations', {
      rawBody: new Uint8Array(Buffer.from(JSON.stringify({
        requestId: 'rq', sessions: ['s1'],
        resources: [{ kind: 'ACS_SESSION', backendStoreId: 'acs-1', sessionId: 's1' }],
        actions: ['OBSERVE'],
      }), 'utf8')),
    }), creds);
    expect(res.status).toBe(400);
    expect((res.body as JsonObject).code).toBe('INVALID_SCOPE');
  });

  it('resources form validates owner scopes then invitationResources', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    ctx.acsReplies.set('GET /api/v2/sessions/s1', jsonReply(200, {}));
    const res = await handleOwnerRoute(ctx, ownerReq('POST', '/api/v2/personal-access/pairing-invitations', {
      rawBody: new Uint8Array(Buffer.from(JSON.stringify({
        requestId: 'rq-2',
        resources: [
          { kind: 'ACS_SESSION', backendStoreId: 'acs-1', sessionId: 's1' },
          { kind: 'WORKER_LOCAL', backendStoreId: 'local-1', taskId: 't1' },
        ],
        launchScopes: [{ backendStoreId: 'local-1', projectId: 'p1', engineId: 'macos' }],
        actions: ['OBSERVE', 'LAUNCH'],
      }), 'utf8')),
    }), creds);
    expect(res.status).toBe(201);
    expect(ctx.calls.validateOwner).toHaveLength(1);
    const call = ctx.calls.auth.find(([n]) => n === 'invitationResources')!;
    expect(call[1]).toBe('rq-2');
  });

  it('GET pairing-requests + devices → auth lists', async () => {
    const ctx = fakeCtx();
    const a = await handleOwnerRoute(ctx, ownerReq('GET', '/api/v2/personal-access/pairing-requests'), creds);
    expect(a.status).toBe(200);
    expect(a.body).toEqual([{ pairingRequestId: 'pr-1', state: 'PENDING' }]);
    const b = await handleOwnerRoute(ctx, ownerReq('GET', '/api/v2/personal-access/devices'), creds);
    expect(b.body).toEqual([{ deviceGrantId: 'dev-1' }]);
  });

  it('POST decisions → auth.decide(rid, approve)', async () => {
    const ctx = fakeCtx();
    const res = await handleOwnerRoute(ctx, ownerReq('POST', '/api/v2/personal-access/pairing-requests/pr-1/decisions', {
      rawBody: new Uint8Array(Buffer.from(JSON.stringify({ approve: true }), 'utf8')),
    }), creds);
    expect(res.status).toBe(200);
    expect(ctx.calls.auth).toContainEqual(['decide', 'pr-1', true]);
    const bad = await handleOwnerRoute(ctx, ownerReq('POST', '/api/v2/personal-access/pairing-requests/pr-1/decisions', {
      rawBody: new Uint8Array(Buffer.from(JSON.stringify({ approve: 'yes' }), 'utf8')),
    }), creds);
    expect(bad.status).toBe(400);
  });

  it('PUT devices/{id}/scope sessions form → probes + updateScope', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1', jsonReply(200, {}));
    const res = await handleOwnerRoute(ctx, ownerReq('PUT', '/api/v2/personal-access/devices/dev-1/scope', {
      rawBody: new Uint8Array(Buffer.from(JSON.stringify({
        requestId: 'rq', expectedGrantRevision: '7', sessions: ['s1'], actions: ['OBSERVE'],
      }), 'utf8')),
    }), creds);
    expect(res.status).toBe(200);
    expect(ctx.calls.auth).toContainEqual(['updateScope', 'dev-1', 'rq', '7', ['s1'], ['OBSERVE']]);
  });

  it('PUT devices/{id}/scope resources form → updateScopeResources', async () => {
    const ctx = fakeCtx();
    ctx.acsReplies.set('GET /api/v2/sessions/s1', jsonReply(200, {}));
    const res = await handleOwnerRoute(ctx, ownerReq('PUT', '/api/v2/personal-access/devices/dev-1/scope', {
      rawBody: new Uint8Array(Buffer.from(JSON.stringify({
        requestId: 'rq', expectedGrantRevision: '7',
        resources: [{ kind: 'ACS_SESSION', backendStoreId: 'acs-1', sessionId: 's1' }],
        actions: ['OBSERVE'],
      }), 'utf8')),
    }), creds);
    expect(res.status).toBe(200);
    const call = ctx.calls.auth.find(([n]) => n === 'updateScopeResources')!;
    expect(call[1]).toBe('dev-1');
    expect(call[2]).toBe('rq');
  });

  it('preserves an offline task during a launch-scope switch and validates newly granted tasks', async () => {
    const ctx = fakeCtx({ withLocalTasks: true });
    const retained = { kind: 'WORKER_LOCAL', backendStoreId: 'offline', taskId: 'old-task' };
    const added = { kind: 'WORKER_LOCAL', backendStoreId: 'current', taskId: 'new-task' };
    const scope = { backendStoreId: 'current', projectId: 'project', engineId: 'sage-pi' };
    ctx.auth.devices = () => [{
      deviceGrantId: 'dev-1', state: 'ACTIVE', grantRevision: '7',
      resources: [retained], actions: ['OBSERVE'],
    }];
    const res = await handleOwnerRoute(ctx, ownerReq('PUT', '/api/v2/personal-access/devices/dev-1/scope', {
      rawBody: Buffer.from(JSON.stringify({
        requestId: 'switch', expectedGrantRevision: '7',
        resources: [retained, added], launchScopes: [scope], actions: ['LAUNCH', 'OBSERVE'],
      })),
    }), creds);
    expect(res.status).toBe(200);
    expect(ctx.calls.validateOwner).toEqual([[[added], [scope]]]);
    const call = ctx.calls.auth.find(([name]) => name === 'updateScopeResources');
    expect(call?.[4]).toEqual(expect.arrayContaining([retained, added]));
  });

  it('DELETE devices/{id} → revoke + 204', async () => {
    const ctx = fakeCtx();
    const res = await handleOwnerRoute(ctx, ownerReq('DELETE', '/api/v2/personal-access/devices/dev-1'), creds);
    expect(res.status).toBe(204);
    expect(ctx.calls.auth).toContainEqual(['revoke', 'dev-1']);
  });

  it('unknown owner path → 404 NOT_FOUND', async () => {
    const res = await handleOwnerRoute(fakeCtx(), ownerReq('GET', '/api/v2/personal-access/nope'), creds);
    expect(res.status).toBe(404);
    expect((res.body as JsonObject).code).toBe('NOT_FOUND');
  });
});

it('reserves workspace edits and grants for the owner even for paired phones', async () => {
  const ctx = fakeCtx();
  for (const path of ['/personal/v1/workspace-groups', '/personal/v1/launch-workspaces/proposals']) {
    expect((await handlePhoneRoute(ctx, jsonReq('POST', path, {}))).status).toBe(401);
    expect((await handlePhoneRoute(ctx, jsonReq('POST', path, {}, authed()))).status).toBe(403);
  }
  const pending = await handleOwnerRoute(ctx, ownerReq('GET', '/api/v2/personal-access/workspace-groups'), creds);
  expect(pending.body).toMatchObject({requests: []});
});

it('includes shared route hints only in owner workspace polling', async () => {
  const ctx = fakeCtx({withLocalTasks:true});
  ctx.localTasks!.workspaceHistory = () => ({codex:['workspace-1234567890']});
  const out = await handleOwnerRoute(ctx,ownerReq('GET','/api/v2/personal-access/workspace-groups'),creds);
  expect(out.body).toMatchObject({historyRoutes:{codex:['workspace-1234567890']}});
});

it('allows only device-specific delegated groups and keeps the owner in charge of launch scopes',async()=>{
  const fs=await import('node:fs');
  const {join}=await import('node:path');
  const folder=fs.realpathSync(fs.mkdtempSync(join((await import('node:os')).tmpdir(),'groups-')));
  const original=process.env.DEVICE_GATEWAY_PHONE_GROUPS;
  const file=join(folder,'groups.json');
  try {
    const ctx=fakeCtx();
    process.env.DEVICE_GATEWAY_PHONE_GROUPS=file;
    const path='/personal/v1/workspace-groups';
    const root=join(folder,'code');
    const project=join(root,'DailyServer');
    fs.mkdirSync(project,{recursive:true});
    const policy=[{path:root,engines:['codex'],exclude:[],system:false,create:false}];
    const request=(fields:JsonObject)=>handlePhoneRoute(ctx,jsonReq('POST',path,fields,authed()));
    const search={operation:'browse',query:'Daily'};
    fs.writeFileSync(file+'.roots.json',JSON.stringify({other:policy}));
    expect((await request(search)).status).toBe(403);
    fs.writeFileSync(file+'.roots.json',JSON.stringify({'dev-1':policy}));
    expect((await request(search)).body).toMatchObject({items:[{path:project}]});
    const oldActions=ctx.device.actions, oldScopes=ctx.device.launchScopes;
    ctx.device.actions=['OBSERVE'];
    ctx.device.launchScopes=[];
    expect((await request(search)).status).toBe(403);
    ctx.device.actions=['OBSERVE','INTERACT'];
    expect((await request(search)).body).toMatchObject({items:[{path:project}]});
    ctx.device.actions=oldActions;
    ctx.device.launchScopes=oldScopes;
    expect((await request({operation:'mkdir',path:root,name:'extra'})).status).toBe(403);
    const save={operation:'save',paths:[project],name:'Daily',engines:['codex'],requestId:'r',group:'g'};
    expect((await request({...save,paths:[folder]})).status).toBe(403);
    expect((await request({...save,engines:['claude']})).status).toBe(403);
    expect((await request(save)).body).toMatchObject({state:'PENDING'});
    expect(ctx.device.launchScopes).toEqual(makeDevice().launchScopes);
    const pending=await handleOwnerRoute(ctx,ownerReq('GET','/api/v2/personal-access/workspace-groups'),creds);
    expect(pending.body).toMatchObject({requests:[{delegated:true,request:save}]});
    fs.unlinkSync(file+'.roots.json');
    const revoked=await handleOwnerRoute(ctx,ownerReq('GET','/api/v2/personal-access/workspace-groups'),creds);
    expect(revoked.body).toMatchObject({requests:[]});
  } finally {
    if(original===undefined) delete process.env.DEVICE_GATEWAY_PHONE_GROUPS;
    else process.env.DEVICE_GATEWAY_PHONE_GROUPS=original;
    fs.rmSync(folder,{recursive:true,force:true});
  }
});

it('advertises member recovery and authenticates enrollment separately from recovery', async () => {
  const ctx = fakeCtx();
  ctx.auth.sealBinding = (token, body) => {
    expect(token).toBe('tok');
    expect(body.binding).toBe('slot');
    return { envelope: 'sealed' };
  };
  ctx.auth.recoverBinding = body => ({ deviceGrantId: body.binding });
  const host = await handlePhoneRoute(ctx, req('GET', '/personal/v1/host', authed()));
  expect((host.body as JsonObject).capabilities).toMatchObject({ memberBindingRecovery: true });
  const base = '/personal/v1/access-sessions/';
  const enrolled = await handlePhoneRoute(ctx, jsonReq('POST', base + 'binding',
    { binding: 'slot', proofHash: 'digest', refreshToken: 'rt' }, authed()));
  expect(enrolled.body).toEqual({ envelope: 'sealed' });
  const recovered = await handlePhoneRoute(ctx, jsonReq('POST', base + 'recover',
    { binding: 'slot', envelope: 'sealed', proof: 'fixture', requestId: 'r' }));
  expect(recovered.body).toEqual({ deviceGrantId: 'slot' });
});

it('uses launch access for a listed workspace without granting task control or mkdir',async()=>{
  const fs=await import('node:fs');
  const {join}=await import('node:path');
  const dir=fs.realpathSync(fs.mkdtempSync(join((await import('node:os')).tmpdir(),'workspace-')));
  const original=process.env.DEVICE_GATEWAY_PHONE_GROUPS;
  try {
    const ctx=fakeCtx(), file=join(dir,'groups'), root=join(dir,'repos'), child=join(root,'app');
    fs.mkdirSync(child,{recursive:true});
    process.env.DEVICE_GATEWAY_PHONE_GROUPS=file;
    fs.writeFileSync(file,JSON.stringify({restricted:['default']}));
    const policy={path:root,queryOnly:true,system:false,engines:[],create:false,exclude:[]};
    fs.writeFileSync(file+'.roots.json',JSON.stringify({'dev-1':[policy]}));
    ctx.device.actions=['OBSERVE','LAUNCH'];
    ctx.device.launchScopes=[{backendStoreId:'local-1',projectId:'default',engineId:'codex'}];
    const {workspaceOwner}=await import('../src/workspace-groups.js');
    workspaceOwner(ctx.auth,{catalogs:{},onDemand:true});
    const request=(body:JsonObject)=>handlePhoneRoute(ctx,jsonReq('POST','/personal/v1/workspace-groups',body,authed()));
    expect((await request({operation:'browse',path:root})).body).toMatchObject({items:[{path:child}]});
    expect((await request({operation:'mkdir',path:root,name:'extra'})).status).toBe(403);
    const group={operation:'organize',requestId:'save',group:'app',name:'App',paths:[child],engines:[]};
    const saved=await request(group);
    expect(saved.status).toBe(200);
    workspaceOwner(ctx.auth,{device:'dev-1',id:(saved.body as JsonObject).id,state:'APPLIED'});
    workspaceOwner(ctx.auth,{catalogs:{'dev-1':[{...group,ready:true}]},onDemand:true,synced:true});
    const prepare={...group,operation:'prepare',requestId:'run',engines:['codex']};
    expect((await request({...prepare,engines:['claude']})).status).toBe(403);
    expect((await request({...prepare,paths:[dir]})).status).toBe(403);
    ctx.device.engineControlBlocks=[{engineId:'codex',backendStoreIds:['local-1']}];
    expect((await request(prepare)).status).toBe(403);
    ctx.device.engineControlBlocks=[];
    expect((await request(prepare)).status).toBe(200);
    expect(ctx.device.actions).toEqual(['OBSERVE','LAUNCH']);
  } finally {
    if(original===undefined) delete process.env.DEVICE_GATEWAY_PHONE_GROUPS;
    else process.env.DEVICE_GATEWAY_PHONE_GROUPS=original;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

it('limits a PC workspace choice to its published phone, path and Agent',async()=>{
  const ctx=fakeCtx();
  const {workspaceOwner}=await import('../src/workspace-groups.js');
  const group={group:'pc-agent-test',name:'App',operation:'organize',paths:['/repos/App'],engines:[],
    delegated:false,availableByPath:{'/repos/App':['codex']}};
  const request=(engine='codex',path='/repos/App')=>handlePhoneRoute(ctx,jsonReq('POST','/personal/v1/workspace-groups',
    {...group,operation:'prepare',requestId:'run',engines:[engine],paths:[path]},authed()));
  ctx.device.actions=['LAUNCH','INTERACT'];
  ctx.device.launchScopes=['codex','claude'].map(engineId=>({backendStoreId:'local-1',projectId:'base',engineId}));
  workspaceOwner(ctx.auth,{catalogs:{'dev-2':[group]},onDemand:true});
  expect((await request()).status).toBe(403);
  workspaceOwner(ctx.auth,{catalogs:{'dev-1':[group]},onDemand:true});
  expect((await request('claude')).status).toBe(403);
  expect((await request('codex','/repos/Other')).status).toBe(403);
  ctx.device.engineControlBlocks=[{engineId:'codex',backendStoreIds:['local-1']}];
  expect((await request()).status).toBe(403);
  ctx.device.engineControlBlocks=[];
  expect((await request()).status).toBe(200);
});

it('keeps the existing Agent grant requirement outside listed folders',async()=>{
  const ctx=fakeCtx();
  const {workspaceOwner}=await import('../src/workspace-groups.js');
  const group={group:'g',name:'App',operation:'organize',paths:['/repos/App'],engines:[],delegated:true};
  workspaceOwner(ctx.auth,{catalogs:{'dev-1':[group]},onDemand:true});
  const prepare={...group,operation:'prepare',requestId:'run',engines:['codex']};
  const request=()=>handlePhoneRoute(ctx,jsonReq('POST','/personal/v1/workspace-groups',prepare,authed()));
  expect((await request()).status).toBe(403);
  ctx.device.launchScopes=[{backendStoreId:'local-1',projectId:'base',engineId:'codex'}];
  ctx.device.actions=['LAUNCH','INTERACT'];
  expect((await request()).status).toBe(403);
  ctx.device.actions=['LAUNCH','INTERACT','CONTROL'];
  ctx.device.engineControlBlocks=[{engineId:'codex',backendStoreIds:['local-1']}];
  expect((await request()).status).toBe(403);
  ctx.device.engineControlBlocks=[];
  expect((await request()).status).toBe(200);
  expect(ctx.device.launchScopes).toHaveLength(1);
});

describe('host terminal', () => {
  const root = '/personal/v1/terminals';
  const create = { mode: 'pty', cols: 80, rows: 24, requestKey: 'create-1' };
  const auth = authed({ idempotencyKey: 'create-1' });
  function setup() {
    const ctx = fakeCtx();
    ctx.device.resources = [];
    ctx.device.launchScopes = [];
    ctx.device.actions = ['OBSERVE'];
    ctx.device.memberPaired = true;
    ctx.hostTerminal = {
      start() {}, busy: () => false,
      handle: (method, path, body, query) => ({ method, path, body, owner: query.get('principal'), since: query.get('since') }),
    };
    return ctx;
  }

  it('creates and resumes on a paired host without an engine, worker or project', async () => {
    const ctx = setup();
    expect(ctx.localTasks).toBeUndefined();
    const post = await handlePhoneRoute(ctx, jsonReq('POST', root, create, auth));
    expect(post).toMatchObject({ status: 200, body: { path: [], body: create } });
    const owner = (post.body as Record<string, unknown>).owner;
    expect(owner).toMatch(/^[a-f0-9]{64}$/);
    const events = req('GET', root + '/term-123/events', authed({ rawQuery: 'since=8' }));
    expect(await handlePhoneRoute(ctx, events)).toMatchObject({
      status: 200, body: { path: ['term-123', 'events'], owner, since: '8' },
    });
    ctx.device.id = 'second-phone';
    expect((await handlePhoneRoute(ctx, events)).body).not.toMatchObject({ owner });
    expect(ctx.calls.remote).toEqual([]);
  });

  it('does not grant a shell to read-only devices or unverified launch-only invites', async () => {
    const ctx = setup();
    delete ctx.device.memberPaired;
    expect((await handlePhoneRoute(ctx, req('GET', root, authed()))).status).toBe(403);
    ctx.device.actions = ['OBSERVE', 'LAUNCH'];
    expect((await handlePhoneRoute(ctx, jsonReq('POST', root, create, auth))).status).toBe(403);
    expect((await handlePhoneRoute(ctx, req('GET', root))).status).toBe(401);
  });

  it('keeps the attested legacy phone working with no worker and checks the exact owner', async () => {
    const ctx = setup();
    delete ctx.device.memberPaired;
    const identity = { origin: 'test', memberId: 'first', workspaceId: 'org', instanceId: 'host' };
    ctx.member = { current: () => identity } as unknown as GatewayContext['member'];
    const { createHash } = await import('node:crypto');
    ctx.device.terminalOwner = createHash('sha256').update(JSON.stringify(Object.values(identity))).digest('hex');
    expect((await handlePhoneRoute(ctx, req('GET', root, authed()))).status).toBe(200);
    ctx.device.ownerDefaults = false;
    expect((await handlePhoneRoute(ctx, req('GET', root, authed()))).status).toBe(403);
    delete ctx.device.ownerDefaults;
    identity.memberId = 'second';
    expect((await handlePhoneRoute(ctx, req('GET', root, authed()))).status).toBe(403);
  });

  it('rejects client routing, custom shell, missing creation keys and unsequenced input', async () => {
    const ctx = setup();
    for (const request of [
      req('GET', root, authed({ rawQuery: 'principal=other' })),
      jsonReq('POST', root, { ...create, cwd: '/tmp' }, auth),
      jsonReq('POST', root, { ...create, shell: 'other' }, auth),
      jsonReq('POST', root, create, authed()),
      jsonReq('POST', root + '/term-123/input', { data: 'x' }, auth),
    ]) expect((await handlePhoneRoute(ctx, request)).status).toBe(400);
  });
});

it('allows screen input and keep-awake independently of agent actions for verified phones only', async () => {
  const ctx = fakeCtx();
  ctx.device.actions = ['OBSERVE'];
  delete ctx.config.screenUrl;
  for (const action of ['awake','input']) {
    const post = () => handlePhoneRoute(ctx, jsonReq('POST', '/personal/v1/screen/' + action, {}, authed()));
    delete ctx.device.ownerPhone;
    expect((await post()).status).toBe(403);
    ctx.device.ownerPhone = true;
    // An authorized request reaches the screen provider even without any task.
    expect((await post()).status).toBe(503);
  }
  ctx.config.screenUrl = 'http://127.0.0.1:9876';
  expect((await handlePhoneRoute(ctx, req('GET','/personal/v1/host',authed()))).body)
    .toMatchObject({capabilities:{ownerPhone:true,screen:true,screenInput:true,screenAwake:true}});
});
