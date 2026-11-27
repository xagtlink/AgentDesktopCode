import { createPublicKey, verify } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DeviceKeys, FileDeviceKeyStore } from '../src/device-keys';

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'device-keys-'));
  return { dir, file: join(dir, 'pac-device-key.json') };
};

it('generates an Ed25519 identity lazily, persists the seed and verifies signatures', () => {
  const { dir, file } = tmp();
  try {
    const keys = new DeviceKeys(new FileDeviceKeyStore(file));
    expect(existsSync(file)).toBe(false); // lazy: nothing before first use
    const identity = keys.identity();
    const raw = Buffer.from(identity.publicKey, 'base64');
    expect(raw.length).toBe(32);
    expect(identity.publicKeyFingerprint).toMatch(/^[0-9a-f]{64}$/);
    const signature = identity.sign(Buffer.from('proof-payload'));
    const publicKey = createPublicKey({ key: Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' });
    expect(verify(null, Buffer.from('proof-payload'), publicKey,
      Buffer.from(signature, 'base64'))).toBe(true);
    // A second DeviceKeys instance over the same store reuses the seed.
    expect(new DeviceKeys(new FileDeviceKeyStore(file)).identity().publicKey)
      .toBe(identity.publicKey);
    keys.clear();
    expect(existsSync(file)).toBe(false);
    const rotated = keys.identity();
    expect(rotated.publicKey).not.toBe(identity.publicKey);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')('writes the seed 0600 and refuses a group/world-readable file', () => {
  const { dir, file } = tmp();
  try {
    const keys = new DeviceKeys(new FileDeviceKeyStore(file));
    const original = keys.identity();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    chmodSync(file, 0o644);
    const reloaded = new DeviceKeys(new FileDeviceKeyStore(file));
    const identity = reloaded.identity(); // refused → fresh key material
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(identity.publicKey).not.toBe(original.publicKey);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('ignores tampered or oversized key files', () => {
  const { dir, file } = tmp();
  try {
    writeFileSync(file, JSON.stringify({ schemaVersion: 'pac-device-key/1', privateKey: 'aGk=' }));
    expect(new DeviceKeys(new FileDeviceKeyStore(file)).identity().publicKey).toMatch(/^[A-Za-z0-9+/]+=*$/);
    writeFileSync(file, JSON.stringify({ schemaVersion: 'other', privateKey: 'A'.repeat(44) }));
    const keys = new DeviceKeys(new FileDeviceKeyStore(file));
    expect(() => keys.identity()).not.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
