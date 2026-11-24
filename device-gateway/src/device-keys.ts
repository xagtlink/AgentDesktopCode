/**
 * Ed25519 device key custody (spec §6). One keypair per installation,
 * generated on first enrollment, private seed never leaves the platform
 * store. The `DeviceKeyStore` seam is the platform swap point: today's
 * backend is a 0600-mode file beside the member session; DPAPI
 * (Windows), Keychain (macOS) and libsecret (Linux) backends plug in
 * behind the same load/save/clear contract.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isRecord } from './protocol.js';

const DER_ED25519_PRIVATE_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const DER_ED25519_PUBLIC_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const privateFromSeed = (seed: Buffer) =>
  createPrivateKey({ key: Buffer.concat([DER_ED25519_PRIVATE_PREFIX, seed]), format: 'der', type: 'pkcs8' });

export interface DeviceKeyStore {
  /** Raw 32-byte seed, or undefined when no key exists yet. */
  load(): Buffer | undefined;
  save(seed: Buffer): void;
  clear(): void;
}

/** 0600-mode JSON file store — the spec floor; platform stores plug in
 *  behind DeviceKeyStore. Mirrors the member-session write discipline:
 *  temp+rename atomicity, fsync, and strict re-read validation. */
export class FileDeviceKeyStore implements DeviceKeyStore {
  constructor(private readonly file: string) {}

  load(): Buffer | undefined {
    try {
      const metadata = lstatSync(this.file);
      if (!metadata.isFile() ||
          (typeof process.getuid === 'function' && metadata.uid !== process.getuid()) ||
          metadata.size > 4096) return;
      if (process.platform !== 'win32' && (metadata.mode & 0o077) !== 0) return;
      const value: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!isRecord(value) || value.schemaVersion !== 'pac-device-key/1'
          || typeof value.privateKey !== 'string') return;
      const seed = Buffer.from(value.privateKey, 'base64');
      return seed.length === 32 ? seed : undefined;
    } catch { return; }
  }

  save(seed: Buffer): void {
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try {
      const file = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(file, JSON.stringify({
          schemaVersion: 'pac-device-key/1', privateKey: seed.toString('base64'),
        }));
        fsyncSync(file);
      } finally { closeSync(file); }
      renameSync(temporary, this.file);
      if (process.platform !== 'win32') {
        const directory = openSync(dirname(this.file), 'r');
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
    } finally { rmSync(temporary, { force: true }); }
  }

  clear(): void {
    rmSync(this.file, { force: true });
  }
}

export interface DeviceIdentity {
  /** base64 32-byte Ed25519 public key — `pubkey` in the binding. */
  publicKey: string;
  /** sha256 hex of the raw public key — `pubkeyFingerprint`. */
  publicKeyFingerprint: string;
  /** Ed25519-sign a proof payload → base64 signature. */
  sign(payload: Uint8Array): string;
}

/**
 * Device key custody. The key is generated lazily on first use so a
 * never-enrolled device leaves no key material behind.
 */
export class DeviceKeys {
  constructor(private readonly store: DeviceKeyStore) {}

  private seed(): Buffer {
    const existing = this.store.load();
    if (existing) return existing;
    const pair = generateKeyPairSync('ed25519');
    const der = Buffer.from(pair.privateKey.export({ format: 'der', type: 'pkcs8' }));
    const seed = Buffer.from(der.subarray(der.length - 32));
    this.store.save(seed);
    return seed;
  }

  identity(): DeviceIdentity {
    const seed = this.seed();
    const privateKey = privateFromSeed(seed);
    const publicDer = Buffer.from(createPublicKey(privateKey).export({ format: 'der', type: 'spki' }));
    const raw = publicDer.subarray(DER_ED25519_PUBLIC_PREFIX.length);
    return {
      publicKey: raw.toString('base64'),
      publicKeyFingerprint: createHash('sha256').update(raw).digest('hex'),
      sign: (payload) => sign(null, Buffer.from(payload), privateKey).toString('base64'),
    };
  }

  clear(): void {
    this.store.clear();
  }
}
