/**
 * Session blob sync worker (PAC-003) — the "changed sessions only" mirror:
 * every tick it diffs local session stamps, serializes changed ones into a
 * versioned envelope, gzips, encrypts with the member sync key (MSK) and
 * PUTs one blob per session. The cloud copy is a bridge, not a home —
 * retrieval lands on another device as a NEW session and never writes back.
 *
 * Zero-knowledge keying: the MSK is a random 32B AES key that never leaves
 * devices in plaintext. A device without it posts a key request carrying an
 * ephemeral X25519 key; a trusted device seals the MSK to that key and signs
 * the grant. A lone device that waits out the grant window mints its own.
 */

import {
  createHash, generateKeyPairSync, diffieHellman, hkdfSync,
  randomBytes, createCipheriv, createDecipheriv,
  createPrivateKey, createPublicKey,
} from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

const ROUTE = '/api/daily/v1/member';
const TICK_MS = 60_000;
const GRANT_WAIT_MS = 10 * 60_000;      // ask devices for MSK, then self-mint
const MAX_BLOB_BYTES = 2 * 1024 * 1024; // client-side cap: skip, never truncate
const KEY_INFO = 'member-sync-key/1';

// Raw 32-byte X25519 keys on the wire; DER only inside local state.
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const rawPub = (key: import('node:crypto').KeyObject): Buffer =>
  Buffer.from(key.export({ format: 'der', type: 'spki' }).subarray(-32));
const pubFromRaw = (raw: Buffer) => createPublicKey({
  key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });

type Json = Record<string, unknown>;

export interface SyncSourceSession { id: string; stamp: string }

export interface SessionSyncOpts {
  /** Signed-in member seam — undefined session means the worker idles. */
  member: { current(): { origin: string; bearer: string; memberId: string } | undefined };
  file: string;
  fetcher?: typeof fetch;
  tickMs?: number;
  /** Local sessions eligible for sync (id + monotone change stamp). */
  sessionsSource?: () => Promise<SyncSourceSession[]>;
  /** Serialize one session into the plain envelope (unencrypted). */
  envelopeBuilder?: (sessionId: string) => Promise<Json>;
  /** Trusted-device identity for granting other devices' key requests —
   * id = the device's row in link_file_devices, sign = its Ed25519 signer. */
  linkDevice?: { id: string; sign(payload: Buffer): string };
}

interface SyncState {
  msk?: string;
  keyId?: string;
  pendingRequest?: { requestKey: string; agreementPriv: string; createdAt: number };
  synced: Record<string, { stamp: string; version: number; pinned: boolean }>;
}

export class SessionSync {
  private state: SyncState = { synced: {} };
  private timer?: ReturnType<typeof setInterval>;
  private flushing = false;

  constructor(private readonly opts: SessionSyncOpts) {
    try {
      if (existsSync(opts.file)) {
        const raw = JSON.parse(readFileSync(opts.file, 'utf8'));
        if (raw && typeof raw === 'object') {
          this.state = { ...raw, synced: raw.synced ?? {} };
        }
      }
    } catch { /* corrupt state restarts empty — blobs survive server-side */ }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.opts.file), { recursive: true });
      writeFileSync(this.opts.file, JSON.stringify(this.state));
    } catch { /* persistence loss only re-uploads on next tick */ }
  }

  status(): Json {
    return {
      armed: this.timer !== undefined,
      hasKey: this.state.msk !== undefined,
      keyId: this.state.keyId ?? null,
      pendingKeyRequest: this.state.pendingRequest !== undefined,
      syncedCount: Object.keys(this.state.synced).length,
      pinned: Object.values(this.state.synced).filter(s => s.pinned).length,
    };
  }

  // ---------------- member API seam ----------------

  private async call<T>(method: string, path: string, body?: Json): Promise<T | undefined> {
    const member = this.opts.member.current();
    if (!member) return undefined;
    const fetcher = this.opts.fetcher ?? fetch;
    const response = await fetcher(member.origin + ROUTE + path, {
      method,
      headers: { Authorization: `Bearer ${member.bearer}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 204) return undefined;
    const value = await response.json().catch(() => undefined) as Json | undefined;
    if (!response.ok) {
      const code = typeof value?.code === 'string' ? value.code : String(response.status);
      throw new SyncApiError(code, response.status);
    }
    return value as T;
  }

  // ---------------- crypto ----------------

  private msk(): Buffer | undefined {
    return this.state.msk ? Buffer.from(this.state.msk, 'base64') : undefined;
  }

  private mintMsk(): void {
    const key = randomBytes(32);
    this.state.msk = key.toString('base64');
    this.state.keyId = createHash('sha256').update(key).digest('hex').slice(0, 16);
    this.save();
  }

  /** AES-256-GCM over gzip — nonce‖ct‖tag as one base64 blob. */
  private seal(plain: Buffer): string {
    const key = this.msk();
    if (!key) throw new Error('no MSK');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64');
  }

  private open(blob: string): Buffer {
    const key = this.msk();
    if (!key) throw new Error('no MSK');
    const raw = Buffer.from(blob, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]);
  }

  // ---------------- blob ops ----------------

  async listBlobs(): Promise<Json[]> {
    const out = await this.call<{ blobs?: Json[] }>('GET', '/session-blobs');
    return out?.blobs ?? [];
  }

  /** Upload one serialized session. `pinned` keeps an existing pin. */
  async upload(sessionId: string, envelope: Json, pinned?: boolean): Promise<Json | undefined> {
    const payload = this.seal(gzipSync(JSON.stringify(envelope)));
    if (Buffer.byteLength(payload) > MAX_BLOB_BYTES) return undefined; // 本机专享
    const prior = this.state.synced[sessionId];
    try {
      return await this.call<Json>('PUT', `/session-blobs/${encodeURIComponent(sessionId)}`, {
        payload, keyId: this.state.keyId ?? undefined,
        mediaType: 'application/vnd.steercrew.session.v1+gzip+enc',
        ...(prior?.version ? { expectedVersion: prior.version } : {}),
        ...(pinned === undefined ? {} : { pinned }),
      });
    } catch (e) {
      // Another writer won — drop our stamp so next tick re-reads server truth.
      if (e instanceof SyncApiError && e.code === 'CONFLICT') delete this.state.synced[sessionId];
      throw e;
    }
  }

  /** Download + decrypt one blob → the plain envelope (caller imports). */
  async download(blobKey: string): Promise<{ envelope: Json; pinned: boolean; pinReleased: boolean } | undefined> {
    const row = await this.call<Json>('GET', `/session-blobs/${encodeURIComponent(blobKey)}`);
    if (!row || typeof row.payload !== 'string') return undefined;
    const envelope = JSON.parse(gunzipSync(this.open(row.payload)).toString('utf8')) as Json;
    return { envelope, pinned: row.pinned === true, pinReleased: row.pinReleased === true };
  }

  async setPinned(blobKey: string, pinned: boolean): Promise<void> {
    await this.call('POST', `/session-blobs/${encodeURIComponent(blobKey)}/pin`, { pinned });
    const entry = this.state.synced[blobKey];
    if (entry) { entry.pinned = pinned; this.save(); }
  }

  async remove(blobKey: string): Promise<void> {
    await this.call('DELETE', `/session-blobs/${encodeURIComponent(blobKey)}`);
    delete this.state.synced[blobKey];
    this.save();
  }

  // ---------------- key distribution ----------------

  /** Ensure an MSK exists: ask paired devices first, self-mint as fallback. */
  async ensureKey(): Promise<boolean> {
    if (this.state.msk) return true;
    let req = this.state.pendingRequest;
    if (!req) {
      const kp = generateKeyPairSync('x25519');
      req = {
        requestKey: `kr-${randomBytes(8).toString('hex')}`,
        agreementPriv: kp.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
        createdAt: Date.now(),
      };
      await this.call('POST', '/session-sync/key-requests', {
        requestKey: req.requestKey,
        agreementKey: rawPub(kp.publicKey).toString('base64'),
      });
      this.state.pendingRequest = req;
      this.save();
      return false;
    }
    const row = await this.call<Json>('GET', `/session-sync/key-requests/${req.requestKey}`);
    const envelope = row?.envelope as Json | undefined;
    if (envelope && typeof envelope.encapsulatedKey === 'string'
      && typeof envelope.sealedKeys === 'string') {
      const msk = this.unwrap(req.agreementPriv, envelope);
      this.state.msk = msk.key;
      this.state.keyId = typeof envelope.keyId === 'string' ? envelope.keyId : msk.keyId;
      this.state.pendingRequest = undefined;
      this.save();
      return true;
    }
    if (Date.now() - req.createdAt > GRANT_WAIT_MS) {
      this.mintMsk();                       // lone device: nothing to wait for
      this.state.pendingRequest = undefined;
      this.save();
      return true;
    }
    return false;
  }

  /** X25519 DH → HKDF → AES-GCM unwrap of the sealed MSK envelope. */
  private unwrap(agreementPrivB64: string, envelope: Json): { key: string; keyId: string } {
    const shared = diffieHellman({
      privateKey: createPrivateKey({ key: Buffer.from(agreementPrivB64, 'base64'), format: 'der', type: 'pkcs8' }),
      publicKey: pubFromRaw(Buffer.from(envelope.encapsulatedKey as string, 'base64')),
    });
    const wrap = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.from(KEY_INFO), 32));
    const sealed = Buffer.from(envelope.sealedKeys as string, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', wrap, sealed.subarray(0, 12));
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    const inner = JSON.parse(Buffer.concat([
      decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final(),
    ]).toString('utf8')) as { msk: string; keyId?: string };
    return { key: inner.msk, keyId: inner.keyId ?? createHash('sha256')
      .update(Buffer.from(inner.msk, 'base64')).digest('hex').slice(0, 16) };
  }

  /** Grantor view: pending key requests awaiting a trusted signature. */
  async pendingKeyRequests(): Promise<Json[]> {
    const out = await this.call<{ requests?: Json[] }>('GET', '/session-sync/key-requests');
    return out?.requests ?? [];
  }

  /** Seal the local MSK to a requester's agreement key and sign the grant. */
  async grantKeyRequest(requestKey: string): Promise<Json | undefined> {
    const device = this.opts.linkDevice;
    const key = this.msk();
    if (!device || !key) return undefined;
    const list = await this.pendingKeyRequests();
    const target = list.find(r => r.requestKey === requestKey);
    if (!target || typeof target.agreementKey !== 'string') return undefined;

    const ephemeral = generateKeyPairSync('x25519');
    const shared = diffieHellman({
      privateKey: ephemeral.privateKey,
      publicKey: pubFromRaw(Buffer.from(target.agreementKey as string, 'base64')),
    });
    const wrap = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.from(KEY_INFO), 32));
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', wrap, nonce);
    const inner = Buffer.from(JSON.stringify({ msk: this.state.msk, keyId: this.state.keyId }));
    const ct = Buffer.concat([cipher.update(inner), cipher.final()]);
    const envelope = {
      encapsulatedKey: rawPub(ephemeral.publicKey).toString('base64'),
      sealedKeys: Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64'),
      keyId: this.state.keyId,
    };
    const member = this.opts.member.current();
    const binding = Buffer.from(JSON.stringify({
      memberId: member?.memberId, requestKey,
      agreementKey: target.agreementKey, envelope,
    }));
    const signature = device.sign(binding);
    return this.call<Json>('PUT', `/session-sync/key-requests/${requestKey}/grant`,
      { grantorDeviceId: device.id, envelope, signature });
  }

  // ---------------- worker loop ----------------

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.opts.tickMs ?? TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One flush pass: key first, then upload changed sessions. */
  async flush(): Promise<{ uploaded: number; skipped: number }> {
    if (this.flushing) return { uploaded: 0, skipped: 0 };
    this.flushing = true;
    try {
      if (!this.opts.member.current()) return { uploaded: 0, skipped: 0 };
      // Key acquisition runs even with nothing dirty — a pending grant
      // must be picked up promptly, not gated on local session churn.
      if (!(await this.ensureKey())) return { uploaded: 0, skipped: 0 };
      if (!this.opts.sessionsSource || !this.opts.envelopeBuilder) {
        return { uploaded: 0, skipped: 0 };
      }
      let uploaded = 0, skipped = 0;
      for (const session of await this.opts.sessionsSource()) {
        const prior = this.state.synced[session.id];
        if (prior && prior.stamp === session.stamp) { skipped++; continue; }
        try {
          const envelope = await this.opts.envelopeBuilder(session.id);
          const out = await this.upload(session.id, envelope);
          if (out === undefined) { skipped++; continue; }   // oversize: 本机专享
          this.state.synced[session.id] = {
            stamp: session.stamp, version: (out.version as number) ?? 1,
            pinned: prior?.pinned ?? (out.pinned === true),
          };
          this.save();
          uploaded++;
        } catch { skipped++; /* per-session failure never stalls the pass */ }
      }
      return { uploaded, skipped };
    } finally {
      this.flushing = false;
    }
  }
}

export class SyncApiError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(`session-sync api ${status}: ${code}`);
  }
}
