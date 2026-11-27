import { createPublicKey, verify } from 'node:crypto';
import { expect, it } from 'vitest';
import { DeviceKeys, type DeviceIdentity } from '../src/device-keys';
import { PacMemberBinding, type MemberRequest } from '../src/pac-member';
import { GatewayError } from '../src/protocol';

const trust = { personalHostId: 'host-1', storeId: 'store-1',
  certificateSha256: 'a'.repeat(64) };

const memKeys = (): { device: DeviceIdentity; raw: Buffer } => {
  const device = new DeviceKeys({ load: () => undefined, save: () => {}, clear: () => {} }).identity();
  return { device, raw: Buffer.from(device.publicKey, 'base64') };
};

const fakeRequest = (answers: Record<string, unknown>) => {
  const calls: { method: string; path: string; body: unknown; key?: string }[] = [];
  const request: MemberRequest = async (method, path, body, key) => {
    calls.push({ method, path, body, key });
    const answer = answers[path];
    if (answer === undefined) throw new Error(`unexpected member call ${path}`);
    return answer as Record<string, unknown>;
  };
  return { calls, request };
};

const challenge = { challengeId: 'ch-1', nonce: 'nonce-1', expiresAt: 1735689600 };
const proofs = (over: object = {}) => ({
  relayServiceId: 'svc-1', relayTarget: { ...trust }, ...over });

it('proves the device key with a canonically signed payload and adopts the consent-registered service', async () => {
  const { device, raw } = memKeys();
  const { calls, request } = fakeRequest({
    '/member/relay/devices/challenges': challenge,
    '/member/relay/devices/proofs': proofs(),
    '/member/relay/assignments': { assignmentId: 'asg-1' },
  });
  const binding = new PacMemberBinding(request, device.sign, device.publicKey,
    'member-1', 'ws-1', 'inst-1', trust);
  const prepared = await binding.prepareDevice();
  expect(prepared).toEqual({ instanceId: 'inst-1', assignmentId: 'asg-1', serviceId: 'svc-1' });

  const [challengeCall, proofCall, assignmentCall] = calls;
  expect(challengeCall!.body).toMatchObject({ instanceId: 'inst-1', publicKey: device.publicKey });
  expect(challengeCall!.key).toBeUndefined(); // proofs family is not idempotent
  // The signature covers exactly the sorted-keys compact JSON Center verifies.
  const payload = Buffer.from(JSON.stringify({
    audience: 'relay-device-proof', expiresAt: challenge.expiresAt,
    instanceId: 'inst-1', memberId: 'member-1', nonce: challenge.nonce,
    publicKey: device.publicKey, workspaceId: 'ws-1',
  }));
  const publicKey = createPublicKey({ key: Buffer.concat([
    Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' });
  expect(verify(null, payload, publicKey,
    Buffer.from(String((proofCall!.body as Record<string, unknown>).signature), 'base64'))).toBe(true);
  expect(assignmentCall!.body).toEqual({ connectorInstanceId: 'inst-1' });
  expect(assignmentCall!.key).toMatch(/^pac-relay-/);

  const ticketCallsBefore = calls.length;
  await expect(binding.ticket()).rejects.toThrow();
  expect(calls.length).toBe(ticketCallsBefore + 1);
  const ticketBody = calls[ticketCallsBefore]!.body as Record<string, unknown>;
  expect(ticketBody).toMatchObject({ assignmentId: 'asg-1', role: 'connector', instanceId: 'inst-1' });
  expect(ticketBody.operations).toEqual(['pac.read', 'pac.write']);
});

it('rejects a proof result whose relayTarget drifts from the declared trust', async () => {
  const { device } = memKeys();
  const { request } = fakeRequest({
    '/member/relay/devices/challenges': challenge,
    '/member/relay/devices/proofs': proofs({ relayTarget: { ...trust, storeId: 'elsewhere' } }),
  });
  const binding = new PacMemberBinding(request, device.sign, device.publicKey,
    'member-1', 'ws-1', 'inst-1', trust);
  await expect(binding.proveDevice()).rejects.toMatchObject({ code: 'PAC_RELAY_BINDING_MISMATCH' });
  expect(binding.serviceId).toBeUndefined();
});

it('rejects a relayTarget carrying undeclared extra keys — python dict equality', async () => {
  const { device } = memKeys();
  const { request } = fakeRequest({
    '/member/relay/devices/challenges': challenge,
    '/member/relay/devices/proofs': proofs({ relayTarget: { ...trust, extra: 'x' } }),
  });
  const binding = new PacMemberBinding(request, device.sign, device.publicKey,
    'member-1', 'ws-1', 'inst-1', trust);
  await expect(binding.proveDevice()).rejects.toMatchObject({ code: 'PAC_RELAY_BINDING_MISMATCH' });
});

it('bind() falls back to the manage seam only when consent registration is absent', async () => {
  const { device } = memKeys();
  const manageCalls: string[] = [];
  const manage: MemberRequest = async (_m, path) => {
    manageCalls.push(path);
    return { serviceId: 'svc-managed' };
  };
  const { request } = fakeRequest({
    '/member/relay/devices/challenges': challenge,
    '/member/relay/devices/proofs': { ok: true },   // no relayServiceId — needs manage registration
    '/member/relay/assignments': { assignmentId: 'asg-2' },
  });
  const binding = new PacMemberBinding(request, device.sign, device.publicKey,
    'member-1', 'ws-1', 'inst-1', trust, manage);
  const bound = await binding.bind();
  expect(bound).toEqual({ serviceId: 'svc-managed', assignmentId: 'asg-2' });
  expect(manageCalls).toEqual(['/member/relay/services']);
});

it('ticket() before any assignment is a local protocol error', async () => {
  const { device } = memKeys();
  const { request } = fakeRequest({});
  const binding = new PacMemberBinding(request, device.sign, device.publicKey,
    'member-1', 'ws-1', 'inst-1', trust);
  await expect(binding.ticket()).rejects.toMatchObject({ code: 'RELAY_ASSIGNMENT_REQUIRED' });
});

it('rejects malformed proof prerequisites and assignment replies', async () => {
  const device = new DeviceKeys({ load: () => undefined, save: () => {}, clear: () => {} }).identity();
  const bad = new PacMemberBinding(async () => ({}), device.sign,
    Buffer.from('short').toString('base64'), 'm', 'w', 'i', trust);
  await expect(bad.proveDevice()).rejects.toMatchObject({ code: 'RELAY_DEVICE_PROOF_REQUIRED' });

  const { request } = fakeRequest({
    '/member/relay/devices/challenges': challenge,
    '/member/relay/devices/proofs': proofs(),
    '/member/relay/assignments': {},
  });
  const binding = new PacMemberBinding(request, device.sign, device.publicKey,
    'member-1', 'ws-1', 'inst-1', trust);
  await expect(binding.prepareDevice()).rejects.toMatchObject({ code: 'MEMBER_CLUSTER_UNAVAILABLE' });
});
