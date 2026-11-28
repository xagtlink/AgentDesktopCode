import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const [type, endpoint, ...args] = process.argv.slice(2);
if (!endpoint || (type !== 'http' && type !== 'stdio')) process.exit(2);
const client = new Client({ name: 'agent-link', version: '1' });
const transport = type === 'http'
  ? new StreamableHTTPClientTransport(new URL(endpoint))
  : new StdioClientTransport({ command: endpoint, args, stderr: 'ignore' });

try {
  await client.connect(transport, { timeout: 8000 });
  const first = await client.listTools(undefined, { timeout: 8000 });
  console.log(JSON.stringify(first.tools.slice(0, 100).map(tool => tool.name)));
} catch {
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
}
