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

import { request } from 'node:https';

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
const pin = invite.certificateSha256;
if (!/^[a-f0-9]{64}$/i.test(pin ?? '') || new URL(origin).protocol !== 'https:') {
  throw Error('Expected an HTTPS invite with a certificate fingerprint');
}

// An invitation pins the self-signed leaf. Do not send the invitation secret,
// polling token or device credential until this connection has been checked.
const call = (method, path, { token, body, idem } = {}) => new Promise((resolve, reject) => {
  const req = request(origin + path, {
    method, agent: false, rejectUnauthorized: false,
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(idem ? { 'idempotency-key': idem } : {}),
    },
  }, response => {
    const chunks = [];
    response.on('error', reject);
    response.on('data', chunk => chunks.push(chunk));
    response.on('end', () => {
      try { resolve({ status: response.statusCode, data: JSON.parse(Buffer.concat(chunks).toString()) }); }
      catch { reject(Error('Non-JSON gateway response')); }
    });
  });
  req.on('error', reject);
  req.setTimeout(15000, () => req.destroy(Error('Gateway timeout')));
  req.on('socket', socket => socket.once('secureConnect', () => {
    const cert = socket.getPeerCertificate()?.raw;
    if (!cert || sha256(cert) !== pin.toLowerCase()) {
      req.destroy(Error('Gateway certificate fingerprint mismatch'));
      return;
    }
    req.end(body ? JSON.stringify(body) : undefined);
  }));
});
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
assert(pair.status === 202, 'PAIR ' + pair.status);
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
  lastRedeem = String(r.status);
  if (r.status === 200) deviceToken = r.data.accessToken ?? r.data.device?.accessToken;
  else await delay(500);
}
assert(deviceToken, 'REDEEM ' + lastRedeem);
console.log('[verify] redeemed, device token issued');

// ── scope + launch ──
const tasks = await call('GET', '/personal/v1/local-tasks', { token: deviceToken });
assert(tasks.status === 200, 'LOCAL_TASKS ' + tasks.status);
const scopes = tasks.data.launchScopes ?? [];
assert(scopes.length > 0, 'NO_LAUNCH_SCOPES');
const scope = scopes.find(s => ['sage-pi', 'pi'].includes(s.engineId)) ?? scopes[0];
console.log('[verify] scope', scope.engineId + '@' + scope.projectId, 'store', scope.backendStoreId.slice(0, 12) + '…');

const options = await call('GET', `/personal/v1/local-tasks/${scope.backendStoreId}/options`, { token: deviceToken });
assert(options.status === 200, 'OPTIONS ' + options.status);
const engines = options.data.engines ?? [];
const engine = engines.find(e => e.engineId === scope.engineId) ?? engines.find(e => ['sage-pi', 'pi'].includes(e.engineId)) ?? engines[0];
assert(engine, 'ENGINE_MISSING');
console.log('[verify] engine', engine.engineId, engine.engineVersion ?? '', engine.available !== false ? 'available' : 'UNAVAILABLE');

const preflight = await call('POST', `/personal/v1/local-tasks/${scope.backendStoreId}/task-preflights`, {
  token: deviceToken, body: { projectId: scope.projectId, engineId: engine.engineId },
});
assert(preflight.status === 200, 'PREFLIGHT ' + preflight.status);

const requestKey = 'verify-' + randomUUID();
const created = await call('POST', `/personal/v1/local-tasks/${scope.backendStoreId}/tasks`, {
  token: deviceToken, idem: requestKey,
  body: {
    requestKey, projectId: scope.projectId, engineId: engine.engineId,
    optionsRevision: preflight.data.optionsRevision,
    instruction: 'Reply with the marker text only. Do not modify files.',
  },
});
assert(created.status === 200, 'LAUNCH ' + created.status);
const taskId = created.data.taskId;
console.log('[verify] task', taskId, 'launched');

// A newly launched turn may briefly be UNKNOWN. Pi need not expose a
// nativeTurnId, so also check its command and segment before accepting a
// terminal state. Never accept the previous turn's success after a follow-up.
async function completedTurn(previous) {
  const route = `/personal/v1/local-tasks/${scope.backendStoreId}/tasks/${taskId}`;
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const { status, data } = await call('GET', route, { token: deviceToken });
    assert(status === 200, 'READ ' + status);
    const changed = !previous || ['currentCommandId', 'nativeTurnId', 'segmentId'].some(
      key => data[key] != null && data[key] !== previous[key]);
    if (changed && ['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'REJECTED'].includes(data.state)) {
      assert(data.state === 'SUCCEEDED', 'TERMINAL ' + data.state);
      const output = await call('GET', route + '/output', { token: deviceToken });
      assert(output.status === 200 && String(output.data?.text ?? '').trim(), 'MISSING_OUTPUT');
      return data;
    }
    await delay(500);
  }
  throw Error(previous ? 'FOLLOW_UP_TIMEOUT' : 'TASK_TIMEOUT');
}
const detail = await completedTurn();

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
  assert(follow.status < 300, 'FOLLOW_UP ' + follow.status);
  const next = await completedTurn(detail);
  console.log('[verify] follow-up state', next.state);
} else {
  console.log('[verify] followUp capability absent — skipped (caps:', JSON.stringify(caps).slice(0, 200) + ')');
}

console.log('[verify] PASS —', JSON.stringify({ engine: engine.engineId, taskId }));
