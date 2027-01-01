import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildContext, type BuiltGateway } from '../src/gateway-main.js';
import { provisionTlsMaterial } from '../src/tls.js';

it.each([
  ['1', '1', '1', true],
  ['0', '1', '1', false],
  ['1', '0', '1', false],
  ['1', '1', 'off', false],
] as const)('separates GUI membership %s, enrollment %s and reads %s from recovery dispatch', (gui, member, reads, enabled) => {
  const dir = mkdtempSync(join(tmpdir(), 'link-gui-'));
  let built: BuiltGateway | undefined;
  try {
    vi.stubEnv('DEVICE_GATEWAY_CLOUD_RECOVERY_ONLY', '1');
    vi.stubEnv('DEVICE_GATEWAY_GUI_MEMBER_RELAY', gui);
    vi.stubEnv('DEVICE_GATEWAY_CLOUD_SESSION', join(dir, 'recovery'));
    vi.stubEnv('DEVICE_GATEWAY_CLOUD_ORIGIN', 'https://member.example.test');
    vi.stubEnv('DEVICE_GATEWAY_MEMBER', member);
    vi.stubEnv('DEVICE_GATEWAY_XAGT_READ', reads);
    built = buildContext({
      dataDir: join(dir, 'store'), storeKey: randomBytes(32),
      tls: provisionTlsMaterial(join(dir, 'tls'), { commonName: 'localhost' }),
      bind: '127.0.0.1', port: 9443, ownerBind: '127.0.0.1', ownerPort: 9444,
      ownerToken: 'fixture-owner', ownerClientToken: 'fixture-session', localCliOnly: true,
    });
    expect(Boolean(built.memberCluster)).toBe(enabled);
    if (enabled) expect(built.ctx.linkQuery?.settings()).toMatchObject({ enabled: true });
    else expect(built.ctx.linkQuery).toBeUndefined();
    expect(built.ctx.xagtControl).toBeUndefined();
    expect(built.ctx.xagtOfflineTarget).toBeUndefined();
    expect(built.ctx.cloudLaunchGrant).toBeUndefined();
  } finally {
    built?.memberCluster?.stop();
    built?.store.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
