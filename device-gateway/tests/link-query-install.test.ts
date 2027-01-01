import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { unzipSync } from 'fflate';
import { it, expect } from 'vitest';
import { build } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { installation, updatePort } from '../src/xagt/query-install.js';

it('installs only Link-owned profiles, isolates stdio from other credentials and survives a new owner port', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'query fixture '));
  const token = randomBytes(32).toString('hex');
  const fileToken = randomBytes(32).toString('hex');
  const calls: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (data) => chunks.push(data));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const required = body.tool === 'xagt_send_files' ? fileToken : token;
      if (req.url !== '/api/xagt/v1/link-query' || req.headers.authorization !== 'Bearer ' + required) {
        res.writeHead(401);
        res.end();
        return;
      }
      calls.push(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, result: { data: { computers: [] } } }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new Client({ name: 'fixture-host', version: '1' });
  try {
    const script = join(dir, 'xagt-collab-mcp.mjs');
    await build({
      entryPoints: ['src/xagt-mcp-main.ts'],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node24',
      outfile: script,
    });
    const files = installation(dir, 1, () => token, join(dir, 'gateway.mjs'));
    const market = new URL(files.codex).searchParams.get('marketplacePath')!;
    expect(JSON.parse(readFileSync(market, 'utf8')).plugins[0].name).toBe('xagt-link');
    const config = JSON.parse(Buffer.from(new URL(files.grok).searchParams.get('config')!, 'base64').toString());
    expect(config.args[2]).toBe(join(dir, 'query-mcp', 'grok.json'));
    const archive = unzipSync(readFileSync(files.claude));
    const mcp = JSON.parse(Buffer.from(archive['.mcp.json']!).toString()).mcpServers['xagt-link'];
    expect(JSON.stringify([files, config, mcp, readFileSync(files.guide, 'utf8')])).not.toContain(token);
    updatePort(dir, (server.address() as { port: number }).port);
    await client.connect(
      new StdioClientTransport({ ...mcp, env: { XAGT_BOT_TOKEN: 'unused', XAGT_INTERACT_TOKEN: 'unused' } }),
    );
    const tools = (await client.listTools()).tools;
    expect(tools).toHaveLength(12);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
    expect(calls.some((c) => c.tool)).toBe(false);
    const reply = await client.callTool({ name: 'xagt_list_cluster', arguments: {} });
    expect(reply.isError).toBe(false);
    expect(calls).toContainEqual({ family: 'claude', initialized: true, client: 'fixture-host' });
    expect(calls).toContainEqual({ family: 'claude', tool: 'xagt_list_cluster', args: {} });
    const upgraded = new Client({ name: 'upgraded', version: '1' });
    try {
      installation(
        dir,
        (server.address() as { port: number }).port,
        () => token,
        join(dir, 'gateway.mjs'),
        () => fileToken,
      );
      await upgraded.connect(new StdioClientTransport(mcp));
      const all = (await upgraded.listTools()).tools;
      expect(all).toHaveLength(17);
      expect(all.find((t) => t.name === 'xagt_send_files')?.annotations?.readOnlyHint).toBe(false);
      const args = { computerRef: 'remote', items: [{ path: dir, exclude: ['build'] }] };
      expect((await upgraded.callTool({ name: 'xagt_send_files', arguments: args })).isError).toBe(false);
      expect(calls).toContainEqual({ family: 'claude', tool: 'xagt_send_files', args });
      expect(readFileSync(files.guide, 'utf8')).not.toContain(fileToken);
    } finally {
      await upgraded.close();
    }
    writeFileSync(mcp.args[2], '{}');
    expect((await client.callTool({ name: 'xagt_list_cluster', arguments: {} })).isError).toBe(true);
  } finally {
    await client.close();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
