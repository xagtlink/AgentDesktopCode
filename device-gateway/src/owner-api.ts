import { privateWorkspaceIds, workspaceOwner } from './workspace-groups.js';
/**
 * Owner API — Java ownerHandler() ported under /api/v2/personal-access on a
 * dedicated loopback listener:
 *
 *   GET  /api/v2/personal-access/capabilities
 *   POST /api/v2/personal-access/pairing-invitations          → 201 invitation
 *   GET  /api/v2/personal-access/pairing-invitations/{id}     → original invitation (read-only)
 *   GET  /api/v2/personal-access/pairing-requests             → requests()
 *   GET  /api/v2/personal-access/devices                      → devices()
 *   POST /api/v2/personal-access/pairing-requests/{id}/decisions  exact{approve}
 *   PUT  /api/v2/personal-access/devices/{id}/scope           sessions|resources form
 *   GET|PUT /api/v2/personal-access/devices/{id}/local-schedule-grant
 *   DELETE /api/v2/personal-access/devices/{id}               revoke + release → 204
 *   POST /api/v2/personal-access/mcp-readers                  → mint xagt reader grant (+token once)
 *   GET  /api/v2/personal-access/mcp-readers                  → list grants (no tokens)
 *   DELETE /api/v2/personal-access/mcp-readers/{id}           → revoke grant → 204
 *   POST /api/v2/personal-access/xagt-peers                   → register/update peer Link
 *   GET  /api/v2/personal-access/xagt-peers                   → list peers (no tokens)
 *   DELETE /api/v2/personal-access/xagt-peers/{id}            → remove peer → 204
 *   POST /api/v2/personal-access/xagt-materials               → explicit material entry
 *   GET  /api/v2/personal-access/xagt-materials               → list entries
 *   DELETE /api/v2/personal-access/xagt-materials/{id}        → remove entry → 204
 *   POST /api/xagt/v1/read                                    → fixed read RPC (reader cred)
 *   else → NOT_FOUND 404
 *
 * Gate (Java order): loopback peer → Authorization == 'Bearer '+ownerToken
 * (constant-time) → client-session token required (Java
 * registry.validateTokenWithRemainingTtl). X-Client-Session carries the
 * configured owner client token; X-CodeAgent-Client-Token (Java's wire name)
 * is accepted as an alias by the listener.
 */
import {workbenchMember} from './workbench-member.js';
import { constantEqual, exact, fail, GatewayError, id, isRecord, launchScopeKey, resourceKey, text } from './protocol.js';
import type { LaunchScope, LocalScheduleGrant, Resource } from './protocol.js';
import { MAX_LAUNCH_SCOPES, checkedLaunchScopes, checkedResources } from './scope.js';
import type {
  GatewayAuth,
  GatewayContext,
  HttpRequest,
  HttpResponse,
  JsonObject,
  MaybePromise,
} from './context.js';
import { releaseBinding } from './bindings.js';

/**
 * Java auth.decide(rid, approve) — Devices implements it; the fixed
 * GatewayAuth contract in context.ts omits the member, so it is accessed
 * through a narrow structural seam (undefined → PERSONAL_ACCESS_FAILURE).
 */
type OwnerAuth = GatewayAuth & {
  agentAccess?(): JsonObject[];
  setAgentControl?(deviceId: string, body: JsonObject): JsonObject;
  decide?(rid: string, approve: boolean): MaybePromise<JsonObject>;
  pairingApprovalRequired?(): boolean;
  setPairingApprovalRequired?(required: boolean): void;
  localScheduleGrant?(deviceId: string): LocalScheduleGrant;
  setLocalScheduleGrant?(deviceId: string, body: JsonObject): LocalScheduleGrant;
};

const ROOT = '/api/v2/personal-access';

const OWNER_ACTIONS = [
  'OBSERVE', 'CONTROL', 'INTERACT', 'APPROVE', 'POLICY', 'ASSIGN', 'COLLABORATE', 'ADOPT',
];

export interface OwnerCredentials {
  /** Authorization == 'Bearer '+ownerToken. */
  ownerToken: string;
  /** Required X-Client-Session value (registry-token analogue). */
  ownerClientToken: string;
}

const isLoopback = (ip: string): boolean => {
  const v = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  return v === '127.0.0.1' || v === '::1' || v === 'localhost'
    || (v.startsWith('127.') && v.split('.').every((p) => /^\d{1,3}$/.test(p)));
};

const secureEquals = (a: string, b: string | undefined): boolean =>
  b !== undefined && b.length === a.length && constantEqual(a, b);

const javaSplit = (path: string): string[] => {
  const parts = path.split('/');
  while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
};

// Only full grant replacements may approach the HTTP listener's 16 MiB ceiling.
const GRANT_BODY_BYTES = 16 * 1024 * 1024;
const jsonBody = (req: HttpRequest, limit = 65_536): JsonObject => {
  if (req.bodyError === 'BODY_TOO_LARGE') fail('BODY_TOO_LARGE', 413);
  if (req.rawBody !== undefined) {
    if (req.rawBody.length > limit) fail('BODY_TOO_LARGE', 413);
    let parsed: unknown;
    try {
      parsed = req.rawBody.length === 0 ? null : JSON.parse(Buffer.from(req.rawBody).toString('utf8'));
    } catch {
      fail('INVALID_REQUEST', 400);
    }
    if (!isRecord(parsed)) fail('INVALID_REQUEST', 400);
    return parsed;
  }
  if (req.body === undefined || !isRecord(req.body)) fail('INVALID_REQUEST', 400);
  return req.body;
};

/** Java strings(): required array of text values. */
const strings = (value: unknown): string[] => {
  if (!Array.isArray(value)) fail('INVALID_REQUEST', 400);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') fail('INVALID_REQUEST', 400);
    out.push(item);
  }
  return out;
};

/** TreeSet equivalent: dedupe + sorted. */
const sortedSet = (values: string[]): string[] => [...new Set(values)].sort();

/** Java resourceRefs(): array of exact {kind,backendStoreId,sessionId,taskId}. */
const resourceRefs = async (ctx: GatewayContext, value: unknown, carryingTasks = false): Promise<Resource[]> => {
  if (!Array.isArray(value) || value.length > MAX_LAUNCH_SCOPES) fail('INVALID_SCOPE', 400);
  const refs: Resource[] = [];
  for (const item of value) {
    if (item === null) fail('INVALID_SCOPE', 400);
    exact(item, 'kind', 'backendStoreId', 'sessionId', 'taskId');
    refs.push(item as Resource);
  }
  // Java binds ACS_SESSION resources to auth.ownerStatus().storeId — here the
  // configured ACS store id (same value when the gateway hosts its own ACS).
  const store = String((await ctx.auth.ownerStatus()).storeId ?? ctx.config.acsStoreId);
  return checkedResources(store, refs, carryingTasks);
};

/** Java launchScopes(): optional array of exact {backendStoreId,projectId,engineId}.
 * Node extension: the literal string "detected" expands to every
 * (project × engine) pair in the live localSource catalog — the
 * "grant all detected CLIs" owner-facing convenience for the OC-G free
 * path. Explicit arrays keep the Java contract unchanged. */
const launchScopes = async (ctx: GatewayContext, value: unknown): Promise<LaunchScope[]> => {
  if (value === 'detected') {
    if (ctx.localTasks === undefined) fail('LOCAL_SOURCE_NOT_CONFIGURED', 409);
    const catalog = await ctx.localTasks.ownerCatalog();
    // ownerCatalog() mirrors the top-level backend inside backends[] — dedupe
    // by backendStoreId or checkedLaunchScopes rejects the double entry.
    const seen = new Set<string>();
    const catalogs = [catalog,
      ...(Array.isArray(catalog.backends) ? catalog.backends.filter(isRecord) : [])]
      .filter((c) => {
        const b = typeof c.backendStoreId === 'string' ? c.backendStoreId : '';
        return b !== '' && !seen.has(b) && seen.add(b);
      });
    const refs: LaunchScope[] = [];
    for (const c of catalogs) {
      const backend = typeof c.backendStoreId === 'string' ? c.backendStoreId : undefined;
      if (backend === undefined) continue;
      for (const p of Array.isArray(c.projects) ? c.projects : []) {
        if (!isRecord(p) || typeof p.projectId !== 'string') continue;
        for (const e of Array.isArray(c.engines) ? c.engines : []) {
          if (!isRecord(e) || typeof e.engineId !== 'string') continue;
          refs.push({ backendStoreId: backend, projectId: p.projectId, engineId: e.engineId });
        }
      }
    }
    const restricted = privateWorkspaceIds();
    return checkedLaunchScopes(refs.filter(r=>!restricted.has(r.projectId)));
  }
  const refs: LaunchScope[] = [];
  if (value !== undefined && value !== null) {
    if (!Array.isArray(value) || value.length > MAX_LAUNCH_SCOPES) fail('INVALID_SCOPE', 400);
    for (const item of value) {
      if (item === null) fail('INVALID_SCOPE', 400);
      exact(item, 'backendStoreId', 'projectId', 'engineId');
      refs.push(item as LaunchScope);
    }
  }
  return checkedLaunchScopes(refs);
};

/** Java verifyOwnerScopes(): ACS sessions probe upstream; native scope validates locally. */
const verifyOwnerScopes = async (
  ctx: GatewayContext, refs: Resource[], launches: LaunchScope[],
): Promise<void> => {
  let nativeScope = launches.length > 0;
  for (const r of refs) {
    if (r.kind === 'ACS_SESSION') {
      await acsSessionProbe(ctx, r.sessionId!);
    } else {
      nativeScope = true;
    }
  }
  if (nativeScope) {
    if (ctx.localTasks === undefined) fail('LOCAL_SOURCE_NOT_CONFIGURED', 409);
    await ctx.localTasks.validateOwnerResources(refs, launches);
  }
};

/** Java: GET /api/v2/sessions/{sid} must return 200, else SOURCE_NOT_READY 409. */
const acsSessionProbe = async (ctx: GatewayContext, sessionId: string): Promise<void> => {
  if (ctx.acs === undefined) fail('SOURCE_NOT_READY', 409);
  const reply = await ctx.acs.call('GET', `/api/v2/sessions/${sessionId}`, undefined, undefined, undefined);
  if (reply.status !== 200) fail('SOURCE_NOT_READY', 409);
};

// ---------------------------------------------------------------------------
// Route dispatch — Java ownerHandler().
// ---------------------------------------------------------------------------

export async function handleOwnerRoute(
  ctx: GatewayContext,
  req: HttpRequest,
  creds: OwnerCredentials,
): Promise<HttpResponse> {
  let finish: (() => void) | undefined;
  try {
    if (!isLoopback(req.clientIp)) fail('LOCAL_OWNER_REQUIRED', 403);
    const startup = ctx.startupUpdate;
    if (startup && (req.method !== 'GET' || req.path !== `${ROOT}/update-preparation`)) {
      fail('UPDATE_IN_PROGRESS', 503);
    }
    // xagt read RPC — its own reader credential domain, reached by the local
    // MCP stdio adapter without owner auth. Loopback-only by position in the
    // gate (the same route on the phone listener serves peer Links).
    if (req.path === '/api/xagt/v1/link-query' && req.method === 'POST') {
      if (!ctx.linkQuery) fail('OPERATION_NOT_ALLOWED',403);
      return {status:200,body:await ctx.linkQuery.rpc(req.accessToken,jsonBody(req))};
    }
    if (req.path === '/api/xagt/v1/read' && req.method === 'POST') {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      return await ctx.xagt.read(req, true);
    }
    if (req.path === '/api/xagt/v1/interact' && req.method === 'POST') {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      return await ctx.xagt.interact(req, true);
    }
    if (req.path === '/api/xagt/v1/delegations' && req.method === 'POST') {
      if (!ctx.xagtOfflineOrigin) fail('OPERATION_NOT_ALLOWED', 403);
      if ((req.rawBody?.length ?? 0) > 64 * 1024 || req.bodyError === 'BODY_TOO_LARGE') fail('INVALID_REQUEST', 413);
      return { status: 200, body: await ctx.xagtOfflineOrigin.rpc(req.accessToken, jsonBody(req)) };
    }
    if (req.path === '/api/xagt/v1/handoff' && req.method === 'POST') {
      if (!ctx.xagtHandoff) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 200, body: await ctx.xagtHandoff.rpc(req.accessToken, jsonBody(req)) };
    }
    if (req.path === '/api/xagt/v1/control' && req.method === 'POST') {
      if (!ctx.xagtControl) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 200, body: await ctx.xagtControl.rpc(req.accessToken, jsonBody(req)) };
    }
    if (req.path === '/api/xagt/v1/bot-tasks' && req.method === 'POST') {
      if (!ctx.botTasks) fail('NOT_FOUND', 404);
      finish = ctx.updatePreparation?.admit();
      return { status: 200, body: { ok: true, result: await ctx.botTasks.rpc(req.accessToken, jsonBody(req)) } };
    }
    if (req.path === '/api/xagt/v1/workgroup' && req.method === 'POST') {
      if (!ctx.workgroups) fail('OPERATION_NOT_ALLOWED', 403);
      finish = ctx.updatePreparation?.admit();
      return { status: 200, body: { ok: true, result: await ctx.workgroups.rpc(req.accessToken, jsonBody(req)) } };
    }
    if (!secureEquals(`Bearer ${creds.ownerToken}`, req.authorization)) fail('UNAUTHORIZED', 401);
    // Java registry.validateTokenWithRemainingTtl(LOCAL_OWNER_PRINCIPAL, ...)
    if (!secureEquals(creds.ownerClientToken, req.clientSessionHeader)) fail('UNAUTHORIZED', 401);

    const { path, method } = req;
    const parts = javaSplit(path);
    if (ctx.updatePreparation && path === `${ROOT}/update-preparation` && method === 'GET') {
      if (startup) {
        const identity = startup.ready ? await ctx.auth.ownerStatus() : undefined;
        return { status: 200, body: { state: 'starting', ...startup, bootId: ctx.config.bootId,
          ...(identity ? { personalHostId: identity.personalHostId, storeId: identity.storeId,
            deviceCount: (await ctx.auth.devices()).length } : {}),
        } };
      }
      return { status: 200, body: ctx.updatePreparation.status() };
    }
    if (ctx.updatePreparation && method === 'POST' &&
        (path === `${ROOT}/update-preparation` || path === `${ROOT}/update-preparation/release`)) {
      const operationId = text(jsonBody(req), 'operationId');
      const body = path.endsWith('/release') ? await ctx.updatePreparation.release(operationId)
        : await ctx.updatePreparation.prepare(operationId);
      return { status: 200, body };
    }
    if (method !== 'GET') finish = ctx.updatePreparation?.admit();
    if (ctx.workgroups && method === 'GET' && path === `${ROOT}/workgroup-tree`) {
      return { status: 200, body: ctx.workgroups.workspaceTree() };
    }
    if (ctx.linkQuery && path === `${ROOT}/link-query`) {
      if (method === 'GET') return {status:200,body:ctx.linkQuery.settings()};
      if (method === 'POST') return {status:200,body:ctx.linkQuery.settings(jsonBody(req))};
    }
    if (ctx.workgroups && path === `${ROOT}/workgroups`) {
      if (method === 'GET') return { status: 200, body: await ctx.workgroups.list() };
      if (method === 'POST') return { status: 201, body: await ctx.workgroups.bind(jsonBody(req)) };
    }
    if (ctx.workgroups && path === `${ROOT}/workgroup-installation` && method === 'POST') {
      return { status: 201, body: ctx.workgroups.issue() };
    }
    if (ctx.workgroups && method === 'DELETE' && parts.length === 6 && parts[4] === 'workgroups') {
      ctx.workgroups.remove(parts[5]!);
      return { status: 204, body: undefined };
    }
    if (method === 'POST' && path === `${ROOT}/xagt-delegation-sources`) {
      if (!ctx.xagtOfflineOrigin) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 201, body: await ctx.xagtOfflineOrigin.create(jsonBody(req)) };
    }
    if (method === 'DELETE' && parts.length === 6 && parts[4] === 'xagt-delegation-sources') {
      if (!ctx.xagtOfflineOrigin) fail('OPERATION_NOT_ALLOWED', 403);
      ctx.xagtOfflineOrigin.revoke(parts[5]);
      return { status: 204, body: null };
    }
    if (method === 'POST' && path === `${ROOT}/mcp-offline-targets`) {
      if (!ctx.xagtOfflineTarget) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 201, body: await ctx.xagtOfflineTarget.create(jsonBody(req)) };
    }
    if (method === 'DELETE' && parts.length === 6 && parts[4] === 'mcp-offline-targets') {
      if (!ctx.xagtOfflineTarget) fail('OPERATION_NOT_ALLOWED', 403);
      await ctx.xagtOfflineTarget.revoke(parts[5]);
      return { status: 204, body: null };
    }
    if (method === 'POST' && path === `${ROOT}/mcp-handoff-origins`) {
      if (!ctx.xagtOrigins) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 201, body: await ctx.xagtOrigins.create(jsonBody(req)) };
    }
    if (method === 'DELETE' && parts.length === 6 && parts[4] === 'mcp-handoff-origins') {
      if (!ctx.xagtOrigins) fail('OPERATION_NOT_ALLOWED', 403);
      id(parts[5]);
      ctx.xagtOrigins.remove(parts[5]);
      return { status: 204, body: null };
    }
    if (method === 'POST' && path === `${ROOT}/mcp-handoff-actions`) {
      if (!ctx.xagtHandoff) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 201, body: await ctx.xagtHandoff.issue(jsonBody(req)) };
    }
    if (method === 'POST' && path === `${ROOT}/mcp-controls`) {
      if (!ctx.xagtControl) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 201, body: await ctx.xagtControl.issue(jsonBody(req)) };
    }
    if (parts[4] === 'mcp-controls' && ((method === 'DELETE' && parts.length === 6)
      || (method === 'PUT' && parts.length === 7 && parts[6] === 'credentials'))) {
      if (!ctx.xagtControl) fail('OPERATION_NOT_ALLOWED', 403);
      id(parts[5]);
      if (method === 'PUT') return { status: 200, body: await ctx.xagtControl.renew(parts[5], jsonBody(req)) };
      ctx.xagtControl.revoke(parts[5]);
      return { status: 204, body: null };
    }
    if (method === 'PUT' && parts.length === 7 && parts[4] === 'mcp-handoff-actions' && parts[6] === 'credentials') {
      if (!ctx.xagtHandoff) fail('OPERATION_NOT_ALLOWED', 403);
      id(parts[5]);
      return { status: 200, body: await ctx.xagtHandoff.renew(parts[5], jsonBody(req)) };
    }
    if (method === 'DELETE' && parts.length === 6 && parts[4] === 'mcp-handoff-actions') {
      if (!ctx.xagtHandoff) fail('OPERATION_NOT_ALLOWED', 403);
      id(parts[5]);
      ctx.xagtHandoff.revoke(parts[5]);
      return { status: 204, body: null };
    }
    if (method === 'GET' && path === `${ROOT}/work-handoffs/signing-key`) {
      if ((!ctx.nativeLocalHandoffs && !ctx.acsHandoffBridge) || !ctx.workHandoffs) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 200, body: {
        ...(await ctx.workHandoffs.publicSigningKey()), peerHostRef: (await ctx.auth.ownerStatus()).personalHostId,
      } };
    }
    if (path === `${ROOT}/work-handoffs/trusted-peer-keys`) {
      if ((!ctx.nativeLocalHandoffs && !ctx.acsHandoffBridge) || !ctx.workHandoffs) fail('OPERATION_NOT_ALLOWED', 403);
      if (method === 'GET') return { status: 200, body: await ctx.workHandoffs.listPeers() };
      if (method === 'PUT') return { status: 200, body: await ctx.workHandoffs.registerPeer(jsonBody(req)) };
    }
    if (path === `${ROOT}/work-handoffs/recovery-grants`) {
      if ((!ctx.nativeLocalHandoffs && !ctx.acsHandoffBridge) || !ctx.workHandoffs) fail('OPERATION_NOT_ALLOWED', 403);
      if (method === 'GET' && ctx.workHandoffs.recoveryOptions) return { status: 200, body: {
        ...(await ctx.workHandoffs.recoveryOptions()), devices: await ctx.auth.devices(),
      } };
      if (method === 'PUT' && ctx.workHandoffs.setRecovery) {
        return { status: 200, body: await ctx.workHandoffs.setRecovery(jsonBody(req)) };
      }
    }

    if ((ctx.guiMemberAccess || ctx.windowsMemberAccount) && ctx.member && path === `${ROOT}/member-session/account` && method === 'GET') {
      return { status: 200, body: await ctx.member.accountDetails() };
    }
    if (ctx.memberRelay && path === `${ROOT}/relay-nodes`) {
      if (method === 'GET') return { status: 200, body: await ctx.memberRelay.catalog() };
      if (method === 'POST') {
        const finish = ctx.updatePreparation?.admit();
        try { return { status: 200, body: await ctx.memberRelay.selectNode(jsonBody(req).nodeId) }; }
        finally { finish?.(); }
      }
    }
    if (ctx.memberRelay && path === `${ROOT}/relay-nodes/measure` && method === 'GET') {
      return { status: 200, body: await ctx.memberRelay.measure() };
    }
    if (ctx.member && ctx.memberRelay && path === `${ROOT}/relay-endpoints` && method === 'GET') {
      return { status: 200, body: { endpoints: ctx.memberRelay.endpoints() } };
    }
    if (ctx.guiMemberAccess && ctx.member && path === `${ROOT}/member-session/access` && method === 'GET') {
      await ctx.member.refresh();
      const identity = ctx.member.current();
      if (identity === undefined) fail('MEMBER_LOGIN_REQUIRED', 401);
      // Authenticated loopback owner. Only the scoped access half leaves the
      // gateway, so the GUI cannot rotate or fork the refresh-token family.
      return { status: 200, body: { origin: identity.origin,
        memberId: identity.memberId, agentInstanceId: identity.instanceId,
        accessToken: identity.bearer } };
    }

    if (ctx.member && (path === `${ROOT}/member-session` ||
        path === `${ROOT}/member-session/login` || path === `${ROOT}/member-session/poll` ||
        path === `${ROOT}/member-session/email-code` || path === `${ROOT}/member-session/email-confirm` ||
        path === `${ROOT}/member-session/recovery-list` || path === `${ROOT}/member-session/recovery-confirm` ||
        path === `${ROOT}/member-session/cancel`)) {
      const finish = method !== 'GET' ? ctx.updatePreparation?.admit() : undefined;
      try {
        if (path === `${ROOT}/member-session`) {
          if (method === 'GET') {
            const body = ctx.member.status();
            const relay = ctx.memberRelay?.status();
            return { status: 200, body: relay === undefined ? body : { ...body, relay } };
          }
          if (method === 'DELETE') return { status: 200, body: await ctx.member.logout() };
        }
        if (method === 'POST' && path.endsWith('/login')) {
          const body = jsonBody(req);
          return { status: 200, body: await ctx.member.begin(body.origin, body.switchAccount === true) };
        }
        if (method === 'POST' && path.endsWith('/email-code')) {
          const body = jsonBody(req);
          if (typeof body.email !== 'string' || body.email.length > 160 ||
              typeof body.lang !== 'string' ||
              !/^[a-z]{2,8}(?:[-_][a-z0-9]{1,8}){0,6}$/i.test(body.lang)) fail('VALIDATION', 400);
          return { status: 200, body: await ctx.member.begin(body.origin, body.switchAccount === true,
            { email: body.email, lang: body.lang }) };
        }
        if (method === 'POST' && path.endsWith('/recovery-list')) {
          const body = jsonBody(req);
          return { status: 200, body: await ctx.member.recoveryList(body.id, body.code) };
        }
        if (method === 'POST' && path.endsWith('/recovery-confirm')) {
          const body = jsonBody(req);
          return { status: 200, body: await ctx.member.replaceDevice(body.id, body.deviceId, body.revision) };
        }
        if (method === 'POST' && path.endsWith('/email-confirm')) {
          const body = jsonBody(req);
          return { status: 200, body: await ctx.member.confirmEmail(body.id, body.code) };
        }
        if (method === 'POST' && path.endsWith('/cancel')) {
          ctx.member.cancelEnrollment(jsonBody(req).id);
          return { status: 200, body: { ok: true } };
        }
        if (method === 'POST' && path.endsWith('/poll')) {
          return { status: 200, body: await ctx.member.poll(jsonBody(req).id) };
        }
      } finally { finish?.(); }
    }

    // Session-sync owner surface (PAC-003): status, cloud blob list, pin,
    // key-request approval seam and fetch-for-import.
    if (ctx.sessionSync && path.startsWith(`${ROOT}/session-sync`)) {
      const sync = ctx.sessionSync;
      if (path === `${ROOT}/session-sync` && method === 'GET') {
        return { status: 200, body: sync.status() };
      }
      if (path === `${ROOT}/session-sync/blobs` && method === 'GET') {
        return { status: 200, body: { blobs: await sync.listBlobs() } };
      }
      if (path === `${ROOT}/session-sync/flush` && method === 'POST') {
        return { status: 200, body: await sync.flush() };
      }
      if (path === `${ROOT}/session-sync/key-requests` && method === 'GET') {
        return { status: 200, body: { requests: await sync.pendingKeyRequests() } };
      }
      const sub = path.slice(ROOT.length);
      let m = sub.match(/^\/session-sync\/key-requests\/([^/]+)\/grant$/);
      if (m && method === 'POST') {
        const out = await sync.grantKeyRequest(decodeURIComponent(m[1]));
        if (out === undefined) fail('OPERATION_NOT_ALLOWED', 403);
        return { status: 200, body: out };
      }
      if ((m = sub.match(/^\/session-sync\/blobs\/([^/]+)\/pin$/)) && method === 'POST') {
        const body = jsonBody(req);
        if (typeof body.pinned !== 'boolean') fail('INVALID_REQUEST', 400);
        await sync.setPinned(decodeURIComponent(m[1]), body.pinned);
        return { status: 200, body: { ok: true } };
      }
      if ((m = sub.match(/^\/session-sync\/blobs\/([^/]+)$/)) && method === 'GET') {
        const out = await sync.download(decodeURIComponent(m[1]));
        if (out === undefined) fail('NOT_FOUND', 404);
        return { status: 200, body: out };
      }
      if ((m = sub.match(/^\/session-sync\/blobs\/([^/]+)$/)) && method === 'DELETE') {
        await sync.remove(decodeURIComponent(m[1]));
        return { status: 200, body: { ok: true } };
      }
      fail('NOT_FOUND', 404);
    }

    if (ctx.cloudLaunchGrant && path === `${ROOT}/cloud-launch-grant` && (method === 'GET' || method === 'PUT')) {
      const finished = method === 'PUT' ? ctx.updatePreparation?.admit() : undefined;
      try {
        return { status: 200, body: await ctx.cloudLaunchGrant(method === 'PUT' ? jsonBody(req) : undefined) };
      } finally { finished?.(); }
    }

    // Computer-side decision seam for phone workspace proposals ("mac 需要
    // 电脑点击授权"): the desktop lists pending rows and approves/rejects.
    if (ctx.cloudLaunchWorkspaces && path === `${ROOT}/cloud-launch-proposals` && method === 'GET') {
      return { status: 200, body: await ctx.cloudLaunchWorkspaces.proposals() };
    }
    if (ctx.cloudLaunchWorkspaces && path.startsWith(`${ROOT}/cloud-launch-proposals/`)
        && path.endsWith('/decision') && method === 'POST') {
      const proposalId = path.slice(`${ROOT}/cloud-launch-proposals/`.length, -'/decision'.length);
      if (proposalId.includes('/')) fail('NOT_FOUND', 404);
      const finished = ctx.updatePreparation?.admit();
      try {
        const b = jsonBody(req);
        if (typeof b?.['approve'] !== 'boolean') fail('INVALID_REQUEST', 400);
        return { status: 200, body: await ctx.cloudLaunchWorkspaces.resolve(proposalId, b['approve']) };
      } finally { finished?.(); }
    }

    if (method === 'GET' && path === `${ROOT}/local-pi-model` && ctx.localPiModel) {
      return {status:200,body:await ctx.localPiModel.catalog()};
    }
    if (method === 'GET' && path === `${ROOT}/workbench-member` && ctx.member) {
      await ctx.member.refresh();
      return {status:200,body:await workbenchMember(()=>ctx.member!.current())};
    }
    if (method === 'GET' && path === `${ROOT}/account-usage` && ctx.usage) {
      return { status:200, body: ctx.desktopUsage ? await ctx.desktopUsage() : await ctx.usage.list(false) };
    }
    if (ctx.botTasks && path === `${ROOT}/workbench-bots`) {
      if (method === 'GET') return { status:200, body:ctx.botTasks.ownerDirectory() };
      if (method === 'POST') {
        const { deviceId, request } = exact(jsonBody(req), 'deviceId','request');
        if (typeof deviceId !== 'string') fail('INVALID_REQUEST',400);
        id(deviceId);
        const finish = ctx.updatePreparation?.admit();
        try { return { status:201, body:await ctx.botTasks.create({deviceId}, request) }; }
        finally { finish?.(); }
      }
    }
    const scheduleRoot = `${ROOT}/local-schedules`;
    const scheduler = ctx.localSchedules;
    if (ctx.scheduleOwnershipDirectory && path === `${ROOT}/schedule-ownership` && method === 'GET') {
      return { status: 200, body: await ctx.scheduleOwnershipDirectory() };
    }
    if (ctx.scheduleOwnership && parts.length === 6 && parts[4] === 'schedule-ownership' && method === 'POST') {
      const finish = ctx.updatePreparation?.admit();
      try {
        return { status: 200, body: await ctx.scheduleOwnership(parts[5], jsonBody(req)) };
      } finally { finish?.(); }
    }
    if (method === 'GET' && path === `${ROOT}/agent-access`) {
      const auth = ctx.auth as OwnerAuth;
      if (!auth.agentAccess) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 200, body: auth.agentAccess() };
    }
    if (method === 'PUT' && parts.length === 7 && parts[4] === 'devices' && parts[6] === 'agent-control') {
      const auth = ctx.auth as OwnerAuth;
      if (!auth.setAgentControl) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 200, body: auth.setAgentControl(parts[5], jsonBody(req)) };
    }
    if (scheduler && parts.length === 7 && parts[4] === 'devices' && parts[6] === 'local-schedule-grant') {
      const auth = ctx.auth as OwnerAuth;
      if (method === 'GET' && auth.localScheduleGrant) {
        return { status: 200, body: auth.localScheduleGrant(parts[5]) };
      }
      if (method === 'PUT' && auth.setLocalScheduleGrant) {
        return { status: 200, body: auth.setLocalScheduleGrant(parts[5], jsonBody(req, GRANT_BODY_BYTES)) };
      }
    }
    if (scheduler && path === scheduleRoot) {
      if (method === 'GET') return { status: 200, body: scheduler.list() };
      if (method === 'POST') return { status: 201, body: await scheduler.create(jsonBody(req)) };
    }
    if (scheduler && path.startsWith(scheduleRoot + '/')) {
      const [ruleId, action, extra] = path.slice(scheduleRoot.length + 1).split('/');
      if (ruleId && extra === undefined) {
        if (method === 'GET' && action === undefined) return { status: 200, body: scheduler.get(ruleId) };
        if (method === 'GET' && action === 'occurrences') return { status: 200, body: scheduler.occurrences(ruleId) };
        if (method === 'PUT' && action === undefined) {
          return { status: 200, body: await scheduler.update(ruleId, jsonBody(req)) };
        }
        if (method === 'POST' && action === 'remove') {
          return { status: 200, body: await scheduler.update(ruleId, jsonBody(req), true) };
        }
      }
    }

    if (method === 'GET' && path === `${ROOT}/capabilities`) {
      const out: JsonObject = { ...(await ctx.auth.ownerStatus()) };
      out.acsSessionCreate = ctx.agentSessions !== undefined;
      out.nativeLocalHandoffs = ctx.nativeLocalHandoffs === true;
      out.localSchedules = ctx.localSchedules !== undefined;
      out.scheduleOwnership = ctx.scheduleOwnership !== undefined;
      // The tray's member-center entry reads this same field on the owner
      // surface — phone-api already publishes it (MC-R06).
      out.dailyOrigin = ctx.commercial?.dailyOrigin ?? null;
      out.certificateSha256 = ctx.config.certificateSha256;
      out.certificateNotBefore = ctx.config.certificateNotBefore;
      out.certificateNotAfter = ctx.config.certificateNotAfter;
      out.bindAddress = ctx.config.bindAddress;
      out.port = ctx.config.port;
      out.certificateNames = ctx.config.certificateNames ?? [];
      const actions = [...OWNER_ACTIONS];
      if (ctx.localTasks !== undefined) actions.push('LAUNCH');
      out.supportedActions = actions;
      out.resourceScopeVersion = 2;
      if (ctx.localTasks !== undefined) {
        try {
          const catalog = await ctx.localTasks.ownerCatalog();
          out.localSource = catalog;
          // One catalog read feeds both views — a second ownerCatalog() call
          // could observe a different backend set mid-flap.
          const linkTargets = ctx.localTasks.linkTargets(catalog);
          out.linkTargets = linkTargets;
        } catch (unavailable) {
          const reasonCode = unavailable instanceof GatewayError
            ? unavailable.code : 'LOCAL_SOURCE_UNAVAILABLE';
          out.localSource = { available: false, reasonCode };
          out.linkTargets = { schemaVersion: 'link-targets/2', targets: [], reasonCode };
        }
      }
      if (ctx.acs !== undefined) {
        const catalog = isRecord(out.linkTargets) ? out.linkTargets : {};
        const native = Array.isArray(catalog.targets) ? catalog.targets : [];
        let projects: JsonObject[] = [];
        try { projects = await ctx.ownerCloudAcsTargets?.() ?? []; } catch { /* keep native targets available */ }
        out.linkTargets = { schemaVersion: 'link-targets/2', targets: [
          ...native, ...projects,
          { sourceKind: 'ACS', backendId: ctx.config.acsStoreId, capabilityRevision: 'agent-sessions/1' },
        ] };
      }
      return { status: 200, body: out };
    }

    if (method === 'GET' && parts.length === 6 && parts[4] === 'pairing-invitations') {
      const lookup = ctx.auth.invitationById;
      if (lookup === undefined) fail('INVITATION_RECOVERY_UNSUPPORTED', 503);
      id(parts[5]);
      const invitation = await lookup.call(ctx.auth, parts[5]!);
      invitation.certificatePem = ctx.config.certificatePem;
      return { status: 200, body: invitation };
    }

    if (method === 'POST' && path === `${ROOT}/pairing-invitations`) {
      const b = exact(jsonBody(req, GRANT_BODY_BYTES), 'requestId', 'sessions', 'resources', 'launchScopes', 'actions');
      const rid = text(b, 'requestId');
      if (b.resources !== undefined) {
        if (b.sessions !== undefined) fail('INVALID_SCOPE', 400);
        const resources = await resourceRefs(ctx, b.resources);
        const launches = await launchScopes(ctx, b.launchScopes);
        await verifyOwnerScopes(ctx, resources, launches);
        const invitation = await ctx.auth.invitationResources(
          rid, resources, launches, sortedSet(strings(b.actions)), ctx.config.certificateSha256 ?? '');
        invitation.certificatePem = ctx.config.certificatePem;
        return { status: 201, body: invitation };
      }
      if (b.launchScopes !== undefined) fail('INVALID_SCOPE', 400);
      const sessions = strings(b.sessions);
      const actions = sortedSet(strings(b.actions));
      // Confirm source existence before producing an owner-visible invitation.
      for (const sid of sessions) {
        id(sid);
        await acsSessionProbe(ctx, sid);
      }
      const invitation = await ctx.auth.invitation(rid, sessions, actions, ctx.config.certificateSha256 ?? '');
      invitation.certificatePem = ctx.config.certificatePem;
      return { status: 201, body: invitation };
    }

    // Worker self-registration: the owner mints a one-shot secret here and a
    // reachable worker host redeems it through the public listener — the
    // same trust shape as device pairing invitations.
    if (method === 'POST' && path === `${ROOT}/worker-invitations`) {
      const b = exact(jsonBody(req), 'requestId');
      if (ctx.workers === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 201, body: await ctx.workers.mint(text(b, 'requestId')) };
    }

    // Loopback-direct worker rows — owner-token auth IS the consent, so the
    // supervisor reconciles agent registrations without a service restart.
    if (method === 'POST' && path === `${ROOT}/worker-registrations`) {
      const b = exact(jsonBody(req), 'connectionId', 'url', 'token', 'displayName');
      if (ctx.workers === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 202, body: await ctx.workers.registerDirect(b) };
    }
    if (method === 'DELETE' && parts.length === 6 && parts[4] === 'worker-registrations') {
      id(parts[5]);
      if (ctx.workers === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      await ctx.workers.remove(parts[5]);
      return { status: 204, body: null };
    }

    // Master connect switch — closes/reopens the phone listener while the
    // owner loopback keeps serving so the UI can still read state.
    if (method === 'GET' && path === `${ROOT}/link-state`) {
      if (ctx.link === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 200, body: { enabled: ctx.link.phoneEnabled() } };
    }
    if (method === 'POST' && path === `${ROOT}/link-state`) {
      const b = exact(jsonBody(req), 'enabled');
      if (ctx.link === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      if (typeof b.enabled !== 'boolean') fail('INVALID_REQUEST', 400);
      await ctx.link.setPhoneEnabled(b.enabled);
      return { status: 200, body: { enabled: ctx.link.phoneEnabled() } };
    }

    // Pairing approval mode — owner-visible toggle for whether invite/discovery
    // requests land PENDING (required=true) or auto-approve (default). Runtime
    // switch like link-state; the boot default stays the env var.
    if (method === 'GET' && path === `${ROOT}/pairing-approval`) {
      const auth = ctx.auth as OwnerAuth;
      if (auth.pairingApprovalRequired === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 200, body: { required: auth.pairingApprovalRequired() } };
    }
    if (method === 'POST' && path === `${ROOT}/pairing-approval`) {
      const b = exact(jsonBody(req), 'required');
      const auth = ctx.auth as OwnerAuth;
      if (auth.setPairingApprovalRequired === undefined || auth.pairingApprovalRequired === undefined)
        fail('OPERATION_NOT_ALLOWED', 403);
      if (typeof b.required !== 'boolean') fail('INVALID_REQUEST', 400);
      auth.setPairingApprovalRequired(b.required);
      return { status: 200, body: { required: auth.pairingApprovalRequired() } };
    }

    if (path === `${ROOT}/workspace-groups` && (method === 'GET' || method === 'POST')) {
      const body = workspaceOwner(ctx.auth,method === 'POST' ? jsonBody(req) : undefined);
      return {status:200,body:method === 'GET' && ctx.localTasks?.workspaceHistory
        ? {...body,historyRoutes:ctx.localTasks.workspaceHistory()} : body};
    }
    if (method === 'GET' && path === `${ROOT}/bot-workspace-requests` && ctx.botTasks) {
      return { status: 200, body: await ctx.botTasks.pendingWorkspaces() };
    }
    if (method === 'POST' && parts.length === 7 && parts[4] === 'bot-workspace-requests' && parts[6] === 'decision' && ctx.botTasks) {
      return { status: 200, body: await ctx.botTasks.decideWorkspace(parts[5], jsonBody(req)) };
    }
    if (method === 'GET' && path === `${ROOT}/pairing-requests`) {
      return { status: 200, body: await ctx.auth.requests() };
    }
    if (method === 'GET' && path === `${ROOT}/devices`) {
      const rows = await ctx.auth.devices();
      return { status: 200, body: rows.map(row => {
        if (typeof row.deviceGrantId !== 'string') return row;
        const recentHostHistory = ctx.localTasks?.recentHostHistory?.(row.deviceGrantId);
        return { ...row, ...(recentHostHistory && { recentHostHistory }),
          ...(ctx.botTasks?.selectsWorkspaces(row.deviceGrantId) && { botWorkspaceSelection: true }) };
      }) };
    }

    if (parts.length === 7 && parts[4] === 'pairing-requests' && parts[6] === 'decisions' && method === 'POST') {
      const b = exact(jsonBody(req), 'approve');
      if (typeof b.approve !== 'boolean') fail('INVALID_REQUEST', 400);
      const decide = (ctx.auth as OwnerAuth).decide;
      if (decide === undefined) fail('PERSONAL_ACCESS_FAILURE', 503);
      return { status: 200, body: await decide.call(ctx.auth, parts[5], b.approve) };
    }

    if (parts.length === 7 && parts[4] === 'devices' && parts[6] === 'scope' && method === 'PUT') {
      const b = exact(jsonBody(req, GRANT_BODY_BYTES),
        'requestId', 'expectedGrantRevision', 'sessions', 'resources', 'launchScopes', 'actions');
      if (b.resources !== undefined) {
        if (b.sessions !== undefined) fail('INVALID_SCOPE', 400);
        const resources = await resourceRefs(ctx, b.resources, true);
        const launches = await launchScopes(ctx, b.launchScopes);
        const revision = text(b, 'expectedGrantRevision');
        const actions = sortedSet(strings(b.actions));
        // A scope update can carry forward existing task grants even when their
        // Worker is offline. New resources still need a live binding check.
        const current = (await ctx.auth.devices()).find(row =>
          row.deviceGrantId === parts[5] && row.state === 'ACTIVE' && row.grantRevision === revision);
        const keepsResourceActions = actions.every(action =>
          action === 'LAUNCH' || (Array.isArray(current?.actions) && current.actions.includes(action)));
        const retained = new Set((keepsResourceActions && Array.isArray(current?.resources)
          ? current.resources as Resource[] : []).filter(resource => resource.kind === 'WORKER_LOCAL').map(resourceKey));
        const existingLaunches = keepsResourceActions && Array.isArray(current?.launchScopes)
          && Array.isArray(current.actions) && current.actions.includes('LAUNCH') ? current.launchScopes as LaunchScope[] : [];
        const retainedLaunches = new Set(existingLaunches.map(launchScopeKey));
        await verifyOwnerScopes(ctx, resources.filter(resource => !retained.has(resourceKey(resource))),
          launches.filter(scope => !retainedLaunches.has(launchScopeKey(scope))));
        if (text(b, 'requestId').startsWith('scope-sync-')) ctx.botTasks?.checkWorkspaceSync(parts[5], launches);
        return {
          status: 200,
          body: await ctx.auth.updateScopeResources(parts[5], text(b, 'requestId'),
            revision, resources, launches, actions),
        };
      }
      if (b.launchScopes !== undefined) fail('INVALID_SCOPE', 400);
      const sessions = strings(b.sessions);
      for (const sid of sessions) {
        id(sid);
        await acsSessionProbe(ctx, sid);
      }
      return {
        status: 200,
        body: await ctx.auth.updateScope(parts[5], text(b, 'requestId'),
          text(b, 'expectedGrantRevision'), sessions, sortedSet(strings(b.actions))),
      };
    }

    if (parts.length === 6 && parts[4] === 'devices' && method === 'DELETE') {
      await ctx.auth.revoke(parts[5]);
      await releaseBinding(ctx, parts[5]);
      ctx.notices?.revokeDevice(parts[5]);
      return { status: 204, body: null };
    }

    // xagt reader grants — the MCP read credential domain (design §5.1).
    if (method === 'POST' && path === `${ROOT}/mcp-reader-choices` && ctx.xagt?.readerChoices) {
      const body = exact(jsonBody(req), 'query');
      if (typeof body.query !== 'string' || body.query.length > 160) fail('INVALID_REQUEST',400);
      return {status:200,body:await ctx.xagt.readerChoices(body.query)};
    }
    if (method === 'POST' && path === `${ROOT}/mcp-readers`) {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      const b = exact(jsonBody(req), 'requestId', 'name', 'expiresInDays',
        'backends', 'projects', 'tasks', 'vendorSessions', 'allVendorSessions',
        'peers', 'materials', 'clusterInstances', 'actions', 'sharePolicy');
      text(b, 'requestId');
      return { status: 201, body: await ctx.xagt.createReader(b) };
    }
    if (method === 'GET' && path === `${ROOT}/mcp-readers`) {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 200, body: await ctx.xagt.listReaders() };
    }
    if (method === 'DELETE' && parts.length === 6 && parts[4] === 'mcp-readers') {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      id(parts[5]);
      await ctx.xagt.revokeReader(parts[5]);
      return { status: 204, body: null };
    }
    if (method === 'POST' && path === `${ROOT}/mcp-drafts`) {
      if (!ctx.xagt?.draftOwner) fail('OPERATION_NOT_ALLOWED',403);
      const b = exact(jsonBody(req),'operation','profile','taskId','backendStoreId','interactId','checksum');
      return {status:200,body:await ctx.xagt.draftOwner(b,ctx.member?.current()?.instanceId)};
    }
    if (method === 'POST' && path === `${ROOT}/mcp-interacts`) {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      const b = exact(jsonBody(req), 'requestId', 'readerId', 'callerInstanceId', 'sessionRef', 'expectedStateRef', 'expiresInDays');
      text(b, 'requestId');
      return { status: 201, body: await ctx.xagt.createInteract(b) };
    }
    if (method === 'DELETE' && parts.length === 6 && parts[4] === 'mcp-interacts') {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      id(parts[5]);
      await ctx.xagt.revokeInteract(parts[5]);
      return { status: 204, body: null };
    }

    // Peer Link records — explicit origin + pinned leaf fingerprint + the
    // reader credential the SOURCE Link minted (design §5.2).
    if (method === 'POST' && path === `${ROOT}/xagt-peers`) {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      const b = exact(jsonBody(req), 'requestId', 'peerId', 'name', 'origin', 'certSha256', 'token', 'sourceReaderId');
      text(b, 'requestId');
      return { status: 201, body: await ctx.xagt.upsertPeer(b) };
    }
    if (method === 'GET' && path === `${ROOT}/xagt-peers`) {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 200, body: await ctx.xagt.listPeers() };
    }
    if (method === 'DELETE' && parts.length === 6 && parts[4] === 'xagt-peers') {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      id(parts[5]);
      await ctx.xagt.removePeer(parts[5]);
      return { status: 204, body: null };
    }

    // Explicit material entries — owner-confirmed {root,files} lists bound to
    // a session for provenance (design §11.1).
    if (method === 'POST' && path === `${ROOT}/xagt-materials`) {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      const b = exact(jsonBody(req), 'requestId', 'name', 'root', 'files', 'session', 'selectedOnly');
      text(b, 'requestId');
      return { status: 201, body: await ctx.xagt.createMaterial(b) };
    }
    if (method === 'GET' && path === `${ROOT}/xagt-materials`) {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      return { status: 200, body: await ctx.xagt.listMaterials() };
    }
    if (method === 'DELETE' && parts.length === 6 && parts[4] === 'xagt-materials') {
      if (ctx.xagt === undefined) fail('OPERATION_NOT_ALLOWED', 403);
      id(parts[5]);
      await ctx.xagt.removeMaterial(parts[5]);
      return { status: 204, body: null };
    }

    return fail('NOT_FOUND', 404);
  } catch (error) {
    if (error instanceof GatewayError) {
      const detail = 'detail' in error && typeof (error as { detail?: unknown }).detail === 'string'
        ? (error as { detail: string }).detail : error.code;
      return { status: error.httpStatus, body: { code: error.code, detail } };
    }
    // Java ownerHandler: unexpected Exception → PERSONAL_ACCESS_FAILURE 503.
    console.error('device-gateway: unexpected owner-api error:', error);
    return { status: 503, body: { code: 'PERSONAL_ACCESS_FAILURE', detail: 'PERSONAL_ACCESS_FAILURE' } };
  } finally {
    finish?.();
  }
}
