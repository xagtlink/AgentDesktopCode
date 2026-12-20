import { it, expect } from 'vitest';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { build } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

it('binds Claude tool calls to the Worker session and rejects conflicting metadata', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bot-controller-'));
  const script = join(directory, 'xagt-collab-mcp.mjs');
  const session = randomUUID();
  const calls: unknown[] = [];
  const gateway = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    calls.push(JSON.parse(body));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, result: { items: [], spawnTargets: [] } }));
  });
  const client = new Client({ name: 'fixture', version: '1' });
  try {
    await build({ entryPoints: [join(import.meta.dirname, '../src/xagt-mcp-main.ts')],
      bundle: true, platform: 'node', format: 'esm', outfile: script });
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    const address = gateway.address();
    if (!address || typeof address === 'string') throw Error('Fixture unavailable');
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [script], env: {
      XAGT_GATEWAY_URL: 'http://127.0.0.1:' + address.port, XAGT_BOT_TOKEN: 'xbot-' + 'a'.repeat(43),
      XAGT_BOT_CLAUDE_SESSION_ID: session,
    } }));
    const request = { name: 'xagt_bot_sessions', arguments: {} };
    expect((await client.callTool(request)).isError).not.toBe(true);
    expect((await client.callTool({ ...request, _meta: { threadId: randomUUID() } })).isError).toBe(true);
    expect(calls).toEqual([{ operation: 'sessions', arguments: {}, threadId: session }]);
  } finally {
    await client.close();
    gateway.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
