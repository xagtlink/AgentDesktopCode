import { describe, expect, it } from 'vitest';
import { createServer, type ServerHttp2Stream } from 'node:http2';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { grokDesktopUsage, grokDesktopQuotaReport } from '../src/grok-usage.js';

const unix = process.platform !== 'win32';
describe('Grok Desktop native quota transport', () => {
  it.runIf(unix)('requests the installed client identity only through the read RPC', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gd-'));
    const daemon = join(home, '.grok', 'agent-host-daemon');
    mkdirSync(daemon, { recursive: true });
    const socket = join(daemon, 'daemon.sock');
    const identityPath = join(home, 'client-instance-id');
    const id = '12345678-1234-4321-9234-123456789abc';
    writeFileSync(identityPath, id);
    const server = createServer();
    const received: unknown[] = [];
    server.on('stream', (stream, headers) => {
      const chunks: Buffer[] = [];
      stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
      stream.on('end', () => {
        received.push({ path: headers[':path'], payload: JSON.parse(Buffer.concat(chunks).toString()) });
        (stream as ServerHttp2Stream).respond({ ':status': 200, 'content-type': 'application/json' });
        stream.end(JSON.stringify({ summary: { kind: 'KIND_PLAN_USAGE', planName: 'Desktop plan',
          included: { period: 'PERIOD_WEEKLY', usedPercent: 37, resetsAtMs: '1798159620932' } } }));
      });
    });
    await new Promise<void>(resolve => server.listen(socket, resolve));
    try {
      const report = grokDesktopQuotaReport(await grokDesktopUsage(home, identityPath));
      expect(report).toMatchObject({ status: 'available', planLabel: 'Desktop plan', windows: [{remainingPct: 63}] });
      expect(received).toEqual([{ path: '/agent.v1.AgentHostService/GetAccountUsage', payload: { clientInstanceId: id, maxAgeMs: 0, clientType: 'desktop' } }]);
      writeFileSync(identityPath, 'invalid');
      await expect(grokDesktopUsage(home, identityPath)).rejects.toThrow('GROK_DESKTOP_CLIENT_INVALID');
      expect(received).toHaveLength(1);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    }
  });
});
