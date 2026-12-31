import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { queryTools, families, type Json } from './query-tools.js';

// This mode is isolated from the optional send, Bot, and selected-share credentials.
export async function runQuery(file: string): Promise<never> {
  const server = new McpServer({ name: 'xagt-link', version: '1.0.0' });
  const call = async (body: Json) => {
    const info = lstatSync(file);
    if (
      !isAbsolute(file) ||
      !info.isFile() ||
      info.size > 2048 ||
      (process.platform !== 'win32' && (info.mode & 0o077) !== 0)
    )
      throw new Error('Invalid local profile');
    const { family, token, port } = JSON.parse(readFileSync(file, 'utf8'));
    if (
      !families.includes(family) ||
      !/^[0-9a-f]{64}$/.test(token) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    )
      throw new Error('Invalid local profile');
    const response = await fetch('http://127.0.0.1:' + port + '/api/xagt/v1/link-query', {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ family, ...body }),
      signal: AbortSignal.timeout(35000),
    });
    if (!response.ok) throw new Error('Link unavailable');
    return (await response.json()) as { ok?: boolean; result?: Json; error?: Json };
  };
  server.server.oninitialized = () => {
    void call({ initialized: true, client: server.server.getClientVersion()?.name }).catch(() => {});
  };
  for (const [tool, [description, inputSchema]] of Object.entries(queryTools)) {
    server.registerTool(
      tool,
      { description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false } },
      async (args: Json) => {
        const reply = await call({ tool, args }).catch(() => ({
          ok: false,
          error: { code: 'LINK_UNAVAILABLE', message: '请检查 Link 是否在线，并在 MCP 设置里检查接入状态。' },
          result: undefined,
        }));
        return {
          isError: reply.ok !== true,
          content: [{ type: 'text' as const, text: JSON.stringify(reply.result ?? reply.error) }],
        };
      },
    );
  }
  return new Promise<never>((_, reject) => {
    process.stdin.once('end', () => process.exit(0));
    server.server.onclose = () => process.exit(0);
    server.connect(new StdioServerTransport()).catch(reject);
  });
}
