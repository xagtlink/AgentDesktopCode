// Phone-side verification against a running sage-pi-link container.
// Replays the real pairing + launch contract: paste-invite → pairing-request →
// redeem → device token → local-tasks → options → preflight → launch →
// poll to SUCCEEDED → read output.
//
//   node verify.mjs [--invite FILE] [--origin URL]
//
// Defaults: reads the invite JSON from ./invite.json or $DATA_DIR/invite.json,
// or execs `docker exec sage-pi cat /data/invite.json` when CONTAINER is set.

import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // self-signed device cert

const sha256 = v => createHash('sha256').update(v).digest('hex');
const delay = ms => new Promise(r => setTimeout(r, ms));
const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined; };

let invite;
const container = process.env.CONTAINER;
const dockerExec = (argv, opts = {}) => execFileSync('docker', ['exec', container, ...argv], { encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' }, ...opts });
if (container) {
  // Invitations are single-use — mint a fresh one for every verification run.
  dockerExec(['node', '/app/mint-invite.mjs'], { stdio: ['ignore', 'pipe', 'inherit'] });
  invite = JSON.parse(dockerExec(['cat', '/data/invite.json']));
} else if (opt('invite') ?? existsSync('./invite.json')) {
  invite = JSON.parse(readFileSync(opt('invite') ?? './invite.json', 'utf8'));
} else {
  console.error('usage: node verify.mjs --invite <file> | CONTAINER=sage-pi node verify.mjs');
  process.exit(2);
}
const origin = opt('origin') ?? invite.origin.replace(/^https:\/\/[^:]+/, 'https://127.0.0.1');
console.log('[verify] invite', invite.inviteId, 'origin', origin);

const call = async (method, path, { token, body, idem } = {}) => {
  const r = await fetch(origin + path, {
    method,
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(idem ? { 'idempotency-key': idem } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const assert = (cond, msg) => { if (!cond) { console.error('[verify] FAIL', msg); process.exit(1); } };

// ── pairing request ──
const pollSecret = 'poll-' + randomBytes(16).toString('hex');
const pair = await call('POST', '/personal/v1/pairing-requests', {
  body: {
    pairingRequestId: 'pair-' + randomUUID(),
    inviteId: invite.inviteId,
    inviteSecret: invite.inviteSecret,
    installationId: 'verify-' + randomUUID(),
    label: 'Docker Verify',
    pollingSecretHash: sha256(pollSecret),
  },
});
assert(pair.status === 202, 'PAIR ' + JSON.stringify(pair.data).slice(0, 400));
const pairId = pair.data.pairingRequestId ?? pair.data.id;
console.log('[verify] pairing', pairId, pair.data.state);

// invite minted by a headless box self-approves; retry redemption in case a
// deployment requires owner approval and it arrives late.
let deviceToken;
let lastRedeem = '';
for (let i = 0; i < 40 && !deviceToken; i++) {
  const r = await call('POST', `/personal/v1/pairing-requests/${pairId}/redemptions`, {
    token: pollSecret, body: { redemptionId: 'redeem-' + randomUUID() },
  });
  lastRedeem = `${r.status} ${JSON.stringify(r.data).slice(0, 200)}`;
  if (r.status === 200) deviceToken = r.data.accessToken ?? r.data.device?.accessToken;
  else await delay(500);
}
assert(deviceToken, 'REDEEM ' + lastRedeem);
console.log('[verify] redeemed, device token issued');

// ── scope + launch ──
const tasks = await call('GET', '/personal/v1/local-tasks', { token: deviceToken });
assert(tasks.status === 200, 'LOCAL_TASKS ' + JSON.stringify(tasks.data).slice(0, 400));
const scopes = tasks.data.launchScopes ?? [];
assert(scopes.length > 0, 'NO_LAUNCH_SCOPES');
const scope = scopes.find(s => ['sage-pi', 'pi'].includes(s.engineId)) ?? scopes[0];
console.log('[verify] scope', scope.engineId + '@' + scope.projectId, 'store', scope.backendStoreId.slice(0, 12) + '…');

const options = await call('GET', `/personal/v1/local-tasks/${scope.backendStoreId}/options`, { token: deviceToken });
assert(options.status === 200, 'OPTIONS ' + JSON.stringify(options.data).slice(0, 400));
const engines = options.data.engines ?? [];
const engine = engines.find(e => e.engineId === scope.engineId) ?? engines.find(e => ['sage-pi', 'pi'].includes(e.engineId)) ?? engines[0];
assert(engine, 'ENGINE_MISSING ' + JSON.stringify(engines).slice(0, 300));
console.log('[verify] engine', engine.engineId, engine.engineVersion ?? '', engine.available !== false ? 'available' : 'UNAVAILABLE');

const preflight = await call('POST', `/personal/v1/local-tasks/${scope.backendStoreId}/task-preflights`, {
  token: deviceToken, body: { projectId: scope.projectId, engineId: engine.engineId },
});
assert(preflight.status === 200, 'PREFLIGHT ' + JSON.stringify(preflight.data).slice(0, 400));

const requestKey = 'verify-' + randomUUID();
const created = await call('POST', `/personal/v1/local-tasks/${scope.backendStoreId}/tasks`, {
  token: deviceToken, idem: requestKey,
  body: {
    requestKey, projectId: scope.projectId, engineId: engine.engineId,
    optionsRevision: preflight.data.optionsRevision,
    instruction: 'Reply with the marker text only. Do not modify files.',
  },
});
assert(created.status === 200, 'LAUNCH ' + JSON.stringify(created.data).slice(0, 400));
const taskId = created.data.taskId;
console.log('[verify] task', taskId, 'launched');

let detail;
const deadline = Date.now() + 120000;
while (Date.now() < deadline) {
  const r = await call('GET', `/personal/v1/local-tasks/${scope.backendStoreId}/tasks/${taskId}`, { token: deviceToken });
  assert(r.status === 200, 'READ ' + JSON.stringify(r.data).slice(0, 300));
  detail = r.data;
  if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'REJECTED', 'UNKNOWN'].includes(detail.state)) break;
  await delay(500);
}
assert(detail.state === 'SUCCEEDED', 'TERMINAL ' + JSON.stringify({ state: detail.state, reasonCode: detail.reasonCode }));

const output = await call('GET', `/personal/v1/local-tasks/${scope.backendStoreId}/tasks/${taskId}/output`, { token: deviceToken });
console.log('[verify] output', JSON.stringify((output.data?.text ?? output.data ?? '').toString().slice(0, 120)));

// ── follow-up on the quiesced task (exercises the completedSessionSeal →
// session-reopen path: on Linux this rides the OWNED_PROCESS_GROUP stop proof) ──
const facts = detail;
const pins = {};
for (const [pin, fact] of [['generation', 'generation'], ['nativeSessionId', 'nativeSessionId'], ['nativeTurnId', 'nativeTurnId'], ['targetCommandId', 'currentCommandId']]) {
  if (facts[fact] != null) pins[pin] = facts[fact];
}
const caps = facts.capabilities ?? {};
if (caps.followUp === true) {
  const followKey = 'verify-fu-' + randomUUID();
  const follow = await call('POST', `/personal/v1/local-tasks/${scope.backendStoreId}/tasks/${taskId}/messages`, {
    token: deviceToken, idem: followKey,
    body: { requestKey: followKey, kind: 'NATIVE_FOLLOW_UP', content: 'Reply with the marker text only.', ...pins },
  });
  assert(follow.status < 300, 'FOLLOW_UP ' + JSON.stringify(follow.data).slice(0, 400));
  const deadline2 = Date.now() + 120000;
  let d2;
  while (Date.now() < deadline2) {
    const r = await call('GET', `/personal/v1/local-tasks/${scope.backendStoreId}/tasks/${taskId}`, { token: deviceToken });
    assert(r.status === 200, 'READ2 ' + JSON.stringify(r.data).slice(0, 300));
    d2 = r.data;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(d2.state) && d2.nativeTurnId !== facts.nativeTurnId) break;
    await delay(500);
  }
  const out2 = await call('GET', `/personal/v1/local-tasks/${scope.backendStoreId}/tasks/${taskId}/output`, { token: deviceToken });
  console.log('[verify] follow-up state', d2?.state, 'output', JSON.stringify((out2.data?.text ?? out2.data ?? '').toString().slice(0, 120)));
} else {
  console.log('[verify] followUp capability absent — skipped (caps:', JSON.stringify(caps).slice(0, 200) + ')');
}

console.log('[verify] PASS —', JSON.stringify({ engine: engine.engineId, taskId }));
