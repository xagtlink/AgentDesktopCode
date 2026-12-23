import { it, expect } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { chmodSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readProfile } from '../src/xagt/chatgpt-profile.js';

const supported = process.platform === 'darwin' || process.platform === 'win32';

it.skipIf(!supported)(
  'isolates production and beta profiles and rejects ambiguous or unsafe credentials',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'link-reader-'));
    try {
      const file = join(dir, 'properties');
      const id = () => randomUUID().replaceAll('-', '').toUpperCase();
      const a = id(),
        b = id();
      const profile = (port: number) => ({
        origin: 'http://127.0.0.1:' + port,
        readerId: 'xgrd-' + randomUUID(),
        token: 'xgr-' + randomBytes(24).toString('base64url'),
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        tools: ['xagt_list_targets', 'xagt_list_sessions', 'xagt_get_activity'],
      });
      const first = profile(41001),
        second = profile(41002);
      const line = (key: string, p: unknown) =>
        'XAGT_CHATGPT_' + key + '=' + Buffer.from(JSON.stringify(p)).toString('base64') + '\n';
      writeFileSync(file, line(a, first) + line(b, second), { mode: 0o600 });
      expect(readProfile(a, file).origin).toBe(first.origin);
      expect(readProfile(b, file).origin).toBe(second.origin);
      try {
        symlinkSync(file, file + '.alias');
        expect(() => readProfile(a, file + '.alias')).toThrow();
      } catch (error) {
        if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      }
      if (process.platform !== 'win32') {
        chmodSync(file, 0o644);
        expect(() => readProfile(a, file)).toThrow();
        chmodSync(file, 0o600);
      }
      writeFileSync(file, line(a, first) + line(a, second));
      expect(() => readProfile(a, file)).toThrow();
      for (const bad of [
        { origin: 'https://example.org' },
        { expiresAt: new Date(0).toISOString() },
        { tools: [...first.tools, 'xagt_send'] },
      ]) {
        writeFileSync(file, line(a, { ...first, ...bad }));
        expect(() => readProfile(a, file)).toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
