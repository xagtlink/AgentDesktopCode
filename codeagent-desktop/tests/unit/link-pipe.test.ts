import { createServer, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exchange, type HostRequest } from '../../electron/main/link/pipe';

const small = 128 * 1024, large = 16 * 1024 * 1024;
const header = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

async function read(operation: HostRequest['operation'], send: (socket: Socket) => void) {
  const id = randomUUID();
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\link-test-' + id : path.join(tmpdir(), id);
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', () => send(socket));
  });
  server.listen(pipe);
  await once(server, 'listening');
  try { return await exchange(pipe, { operation }); }
  finally { server.close(); }
}

describe('Link Host reply frames', () => {
  it.each([100, 500, 1000])('reads all %i catalog entries with a split prefix and UTF-8 body', async n => {
    const data = Array.from({ length: n }, (_, i) => ({ key: 'key-' + i, directory: '项目'.repeat(52) }));
    const bytes = Buffer.from(JSON.stringify({ ok: true, data }));
    const result = await read('managedAgents', socket => {
      const prefix = header(bytes.length);
      socket.write(prefix.subarray(0, 2));
      setImmediate(() => {
        socket.write(Buffer.concat([prefix.subarray(2), bytes.subarray(0, 41)]));
        setImmediate(() => socket.end(bytes.subarray(41)));
      });
    });
    expect(result).toEqual({ ok: true, data });
  });

  for (const [op, limit] of [['managedAgents', large], ['devices', large], ['localUsage', small]] as const) {
    it('enforces the exact ' + op + ' reply limit', async () => {
      const body = Buffer.from('"' + 'a'.repeat(limit - 2) + '"');
      await expect(read(op, s => { s.write(header(limit)); s.end(body); })).resolves.toHaveLength(limit - 2);
      await expect(read(op, s => s.end(header(limit + 1)))).rejects.toThrow('LINK_PROTOCOL');
    });
  }
  it('rejects short, extra, invalid or missing frames and oversized requests', async () => {
    for (const bytes of [header(0), header(0xffffffff), header(3).subarray(0, 2),
      Buffer.concat([header(4), Buffer.from('{}')]), Buffer.concat([header(1), Buffer.from('{}')])]) {
      await expect(read('managedAgents', s => s.end(bytes))).rejects.toThrow('LINK_PROTOCOL');
    }
    await expect(read('managedAgents', s => s.end())).rejects.toThrow('LINK_UNAVAILABLE');
    await expect(exchange('unused', { operation: 'managedAgents', id: 'x'.repeat(small) })).rejects.toThrow('INVALID_REQUEST');
  });
});
