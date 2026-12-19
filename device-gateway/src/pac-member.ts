/**
 * Device binding and short-ticket renewal using existing Member APIs —
 * TypeScript port of daily_relay/pac_member.py.
 *
 * No credentials are stored here. The caller supplies its member-session
 * request, Ed25519 signer and existing approved instance identity.
 */
import { createHash, randomBytes } from 'node:crypto';
import { fail, isRecord } from './protocol.js';
import type { PacRelayDeclaration } from './member-enrollment.js';

type Json = Record<string, unknown>;

/** (method, member-relative path, body, idempotencyKey?) → parsed JSON.
 *  The member bearer and /api/daily/v1 prefix live in the caller's seam. */
export type MemberRequest =
  (method: string, path: string, body: Json | undefined, idempotencyKey?: string) => Promise<Json>;

const idemKey = () => 'pac-relay-' + randomBytes(16).toString('hex');

export class PacMemberBinding {
  serviceId?: string;
  assignmentId?: string;
  private proved = false;

  constructor(
    private readonly request: MemberRequest,
    private readonly sign: (payload: Uint8Array) => string,
    private readonly publicKey: string,
    private readonly memberId: string,
    private readonly workspaceId: string,
    private readonly instanceId: string,
    private readonly targetSummary: PacRelayDeclaration,
    // Agent-kind sessions have relay:connect, not relay:manage. Catalog
    // registration uses the member's separately authorized manage session
    // when provided — otherwise consent-based delegated registration is
    // the only path (the common case after pac_relay_approval).
    private readonly manageRequest?: MemberRequest,
  ) {}

  private post(path: string, body: Json, opts: { idempotent?: boolean; manage?: boolean } = {}) {
    const key = opts.idempotent === false ? undefined : idemKey();
    const request = opts.manage === true && this.manageRequest ? this.manageRequest : this.request;
    return request('POST', '/member/relay' + path, body, key);
  }

  async proveDevice(): Promise<Json> {
    const raw = Buffer.from(this.publicKey, 'base64');
    if (raw.length !== 32) fail('RELAY_DEVICE_PROOF_REQUIRED', 502);
    const challenge = await this.post('/devices/challenges', {
      instanceId: this.instanceId, publicKey: this.publicKey,
      keyFingerprint: createHash('sha256').update(raw).digest('hex'),
    }, { idempotent: false });
    // Canonical signed payload: compact JSON, sorted keys — byte-identical
    // to the Python reference (json.dumps(sort_keys, separators)).
    const payload = Buffer.from(JSON.stringify({
      audience: 'relay-device-proof', expiresAt: challenge.expiresAt,
      instanceId: this.instanceId, memberId: this.memberId,
      nonce: challenge.nonce, publicKey: this.publicKey,
      workspaceId: this.workspaceId,
    }), 'utf8');
    const result = await this.post('/devices/proofs', {
      challengeId: challenge.challengeId, instanceId: this.instanceId,
      signature: this.sign(payload),
    }, { idempotent: false });
    if (typeof result.relayServiceId === 'string' && result.relayServiceId) {
      // The center must echo exactly the declared trust triple — python's
      // dict equality tolerates no extra keys either.
      const target = result.relayTarget;
      if (!isRecord(target) || Object.keys(target).length !== 3
          || target.personalHostId !== this.targetSummary.personalHostId
          || target.storeId !== this.targetSummary.storeId
          || target.certificateSha256 !== this.targetSummary.certificateSha256) {
        fail('PAC_RELAY_BINDING_MISMATCH', 502);
      }
      this.serviceId = result.relayServiceId;
    }
    return result;
  }

  /** Agent-only half: phone retains its management session throughout. */
  async prepareDevice(): Promise<Json> {
    if (!this.proved) {
      await this.proveDevice();
      this.proved = true;
    }
    const assignment = await this.post('/assignments', { connectorInstanceId: this.instanceId });
    if (typeof assignment.assignmentId !== 'string' || !assignment.assignmentId) {
      fail('MEMBER_CLUSTER_UNAVAILABLE', 503);
    }
    this.assignmentId = assignment.assignmentId;
    return { instanceId: this.instanceId, assignmentId: this.assignmentId,
      ...(this.serviceId !== undefined ? { serviceId: this.serviceId } : {}) };
  }

  async bind(): Promise<Json> {
    await this.proveDevice();
    if (this.serviceId === undefined) {
      const service = await this.post('/services', {
        instanceId: this.instanceId, serviceType: 'pac',
        allowedOperations: ['pac.read', 'pac.write'],
        targetSummary: { ...this.targetSummary }, protocolVersion: 'service-relay-1',
      }, { manage: true });
      if (typeof service.serviceId !== 'string' || !service.serviceId) {
        fail('MEMBER_CLUSTER_UNAVAILABLE', 503);
      }
      this.serviceId = service.serviceId;
    }
    const assignment = await this.post('/assignments', { connectorInstanceId: this.instanceId });
    if (typeof assignment.assignmentId !== 'string' || !assignment.assignmentId) {
      fail('MEMBER_CLUSTER_UNAVAILABLE', 503);
    }
    this.assignmentId = assignment.assignmentId;
    return { serviceId: this.serviceId, assignmentId: this.assignmentId };
  }

  /** Directory origins refresh — the control plane is free, so every
   *  member's service row carries the live dial candidates the phone
   *  probes direct before paying for the relay data plane. */
  async pushOrigins(origins: string[]): Promise<Json> {
    if (this.serviceId === undefined) fail('RELAY_SERVICE_UNAVAILABLE', 503);
    return this.request('PUT', `/member/relay/services/${this.serviceId}/origins`,
      { origins }, idemKey());
  }

  async parallelAssignment(nodeId: string): Promise<string> {
    const assignment = await this.post('/assignments', { connectorInstanceId: this.instanceId, parallelNodeId: nodeId });
    if (typeof assignment.assignmentId !== 'string' || assignment.parallelNodeId !== nodeId) fail('INVALID_RESPONSE', 502);
    return assignment.assignmentId;
  }

  async ticket(assignmentId = this.assignmentId): Promise<Json> {
    if (assignmentId === undefined) {
      fail('RELAY_ASSIGNMENT_REQUIRED', 409);
    }
    // A new one-time ticket on every connection; never persist or replay.
    return this.post('/tickets', {
      assignmentId, role: 'connector',
      instanceId: this.instanceId,
      operations: ['pac.read', 'pac.write'],
    });
  }
}
