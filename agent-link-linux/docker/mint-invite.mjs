// Mints a fresh phone pairing invitation via the loopback owner API and
// writes it to /data/invite.json. Run inside the container:
//   docker exec sage-pi node /app/mint-invite.mjs
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const dataDir = process.env.DATA_DIR ?? '/data';
const env = JSON.parse(readFileSync(dataDir + '/owner-env.json', 'utf8'));
const ownerToken = readFileSync(dataDir + '/owner-token', 'utf8').trim();
const ownerClient = readFileSync(dataDir + '/owner-client-token', 'utf8').trim();

const r = await fetch(`http://127.0.0.1:${env.ownerPort}/api/v2/personal-access/pairing-invitations`, {
  method: 'POST',
  headers: {
    authorization: 'Bearer ' + ownerToken,
    'x-client-session': ownerClient,
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    requestId: 'inv-' + randomBytes(12).toString('hex'),
    resources: [],
    launchScopes: [{ backendStoreId: env.piStore, projectId: env.projectId, engineId: 'sage-pi' }],
    actions: (process.env.INVITE_ACTIONS ?? 'OBSERVE,CONTROL,INTERACT,LAUNCH').split(','),
  }),
});
const data = await r.json();
if (r.status !== 201) {
  console.error('mint failed', r.status, JSON.stringify(data).slice(0, 400));
  process.exit(1);
}
writeFileSync(dataDir + '/invite.json', JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
console.log(data.inviteId, '→', dataDir + '/invite.json', 'code', data.pairingCode);
