import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../hooks/agent_pre_tool.mjs', import.meta.url));
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'link-hook-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, '.agent-gateway');
  mkdirSync(root);
  async function run(agent: string, payload: object, env: NodeJS.ProcessEnv = {}, flags: string[] = []) {
    const child = spawn(process.execPath, [script, agent, ...flags], { env: { HOME: home, PATH: '', ...env } });
    let output = '', errors = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { errors += chunk; });
    const exit = new Promise<void>((ok, fail) => {
      child.once('error', fail);
      child.once('close', code => code === 0 ? ok() : fail(new Error('hook exit ' + code + ': ' + errors)));
    });
    child.stdin.end(JSON.stringify(payload));
    await exit;
    return output ? JSON.parse(output) : null;
  }
  return { home, root, run };
}

async function gateway(answer: (path: string, body: Record<string, any>, auth?: string) => object) {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const result = answer(req.url!, body ? JSON.parse(body) : {}, req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
  });
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  cleanups.push(() => { server.close(); server.closeAllConnections(); });
  return (server.address() as AddressInfo).port;
}

it.skipIf(process.platform === 'win32')('preserves CLI workspace denial, new-file symlinks, unmanaged and native prompt behavior', async () => {
  const { home, root, run } = fixture();
  const cwd = join(home, 'project');
  mkdirSync(cwd);
  symlinkSync(join(home, 'private-new-file'), join(cwd, 'alias'));
  const payload = { hook_event_name: 'BeforeTool', tool_name: 'write_file', cwd, tool_input: { path: 'alias' } };
  expect(await run('gemini', payload)).toBeNull();
  writeFileSync(join(root, 'agent-modes.json'), '{"gemini":"workspace"}');
  expect((await run('gemini', payload)).decision).toBe('deny');
  expect(await run('gemini', { ...payload, tool_input: { path: 'newfile' } })).toBeNull();
  expect(await run('claude', { ...payload, tool_name: 'mcp__files__ask_user' },
    { AGENT_LINK_TASK: '1', AGENT_LINK_NATIVE_PROMPT: '1' })).toBeNull();
});

it.skipIf(process.platform === 'win32')('returns the phone decision in each CLI dialect and retains session grants', async () => {
  const { home, root, run } = fixture();
  let approved = false;
  const cards: Record<string, any>[] = [];
  const port = await gateway((path, body, auth) => {
    if (auth !== 'Bearer local-test-token') return {};
    if (path.endsWith('/enabled')) return { enabled: true };
    if (path.endsWith('/approvals')) { cards.push(body); return { state: 'PENDING' }; }
    return approved ? { state: 'APPROVED', decision: 'APPROVED_SESSION' } : { state: 'DENIED', reason: 'phone denied' };
  });
  const tokenFile = join(root, 'token');
  writeFileSync(tokenFile, 'local-test-token');
  writeFileSync(join(root, 'hooks.json'), JSON.stringify({ port, tokenFile }));
  const payload = { tool_name: 'Bash', tool_input: { command: 'echo test', content: 'private data' },
    cwd: home, session_id: 'fixture', hook_event_name: 'PermissionRequest', reason: 'outside' };
  const origin = { requestKey: 'mobile-' + 'a'.repeat(64), backendStoreId: 'test-worker' };
  const env = { AGENT_LINK_TASK: '1', AGENT_LINK_APPROVAL_REQUEST_KEY: origin.requestKey,
    AGENT_LINK_APPROVAL_STORE_ID: origin.backendStoreId, AGENT_LINK_APPROVAL_SESSION_TITLE: '工作区多少文件' };
  expect((await run('codex', payload, env)).hookSpecificOutput.decision).toEqual({ behavior: 'deny', message: 'phone denied' });
  expect(cards[0].toolInput).toEqual({ command: 'echo test', reason: 'outside' });
  expect(cards[0]).toMatchObject({ origin, sessionTitle: '工作区多少文件' });
  expect(cards[0].question).toContain('outside');
  expect(await run('codex', { ...payload, hook_event_name: 'PreToolUse' }, env)).toBeNull();
  expect((await run('gemini', { ...payload, hook_event_name: 'BeforeTool' }, env)).decision).toBe('deny');
  approved = true;
  expect((await run('claude', { ...payload, hook_event_name: 'PreToolUse' }, env)).hookSpecificOutput.permissionDecision).toBe('allow');
  const count = cards.length;
  await run('claude', { ...payload, hook_event_name: 'PreToolUse' }, env);
  expect(cards.length).toBe(count);
});

it.skipIf(process.platform === 'win32')('uses only the Bot gateway and reuses its one-shot request key across polls', async () => {
  const { home, run } = fixture();
  const payload = { hook_event_name: 'PreToolUse', tool_name: 'shell', tool_input: { cmd: 'echo test' },
    cwd: home, session_id: 'bot-fixture' };
  const flags = ['--bot-workspace'];
  const env: NodeJS.ProcessEnv = { AGENT_LINK_MODE: 'phone', XAGT_BOT_TOKEN: 'test-bot-token' };
  expect((await run('codex', payload, env, flags)).hookSpecificOutput.permissionDecision).toBe('deny');
  const calls: { path: string; body: Record<string, any>; auth?: string }[] = [];
  const port = await gateway((path, body, auth) => {
    calls.push({ path, body, auth });
    return { result: { state: calls.length === 1 ? 'PENDING' : 'APPROVED' } };
  });
  env.AGENT_LINK_BOT_GATEWAY = 'http://127.0.0.1:' + port;
  expect((await run('codex', payload, env, flags)).hookSpecificOutput.permissionDecision).toBe('allow');
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual(calls[1]);
  expect(calls[0]).toMatchObject({ path: '/api/xagt/v1/bot-tasks', auth: 'Bearer test-bot-token',
    body: { threadId: 'bot-fixture', operation: 'workspace_approval', arguments: { details: { command: 'echo test' } } } });
});

it.skipIf(process.platform === 'win32')('binds Codex desktop approval to the waiting hook and denies a cancelled request', async () => {
  const { home, root, run } = fixture();
  const cards: Record<string, unknown>[] = [];
  const port = await gateway((path, body) => {
    if (path.endsWith('/enabled')) return { enabled: true, monitorHook: true };
    if (path.endsWith('/approvals')) { cards.push(body); return { state: 'PENDING' }; }
    return { state: 'CANCELLED' };
  });
  const tokenFile = join(root, 'token');
  writeFileSync(tokenFile, 'local-test-token');
  writeFileSync(join(root, 'hooks.json'), JSON.stringify({ port, tokenFile }));
  const result = await run('codex-desktop', {
    tool_name: 'Bash', tool_input: { command: 'echo test' }, cwd: home,
    session_id: 'fixture', hook_event_name: 'PreToolUse',
  }, { AGENT_LINK_MODE: 'phone' });
  expect(cards[0]?.hookPid).toBeGreaterThan(1);
  expect(result.hookSpecificOutput.permissionDecision).toBe('deny');
});
