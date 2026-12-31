import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';

const scripts = fileURLToPath(new URL('../hooks/', import.meta.url));
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const windows = process.platform === 'win32';

function cleanEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: home, HOME: home };
  for (const key of Object.keys(env)) if (key.startsWith('AGENT_LINK_')) delete env[key];
  return { ...env, ...extra };
}

function fixture(prefix = 'link-hook-win-') {
  const home = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, '.agent-gateway');
  const installScript = join(scripts, 'install.mjs');
  const hookScript = join(scripts, 'agent_pre_tool.mjs');
  const runInstaller = (args: string[]) =>
    spawnSync(process.execPath, [installScript, ...args], { env: cleanEnv(home), encoding: 'utf8', timeout: 15000 });
  async function runHook(agent: string, payload: object, env: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [hookScript, agent], { env: cleanEnv(home, env) });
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
  return { home, root, hookScript, runInstaller, runHook };
}

it.skipIf(!windows)('installs, updates and removes CLI hooks with cmd.exe-safe commands', () => {
  const { home, root, runInstaller } = fixture('link hook win ');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.gemini'), { recursive: true });
  const token = join(home, 'hooks.token');
  writeFileSync(token, 'local-token\n');
  const hook = join(root, 'hooks', 'agent_pre_tool.mjs');
  const expected = [process.execPath, hook, 'claude'].map(value => '"' + value.replaceAll('"', '""') + '"').join(' ');

  const install = runInstaller(['--port', '43210', '--token-file', token, '--agents', 'claude']);
  expect(install.status, install.stderr).toBe(0);
  const settings = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'));
  expect(settings.hooks.PreToolUse).toEqual([{ matcher: '*', hooks: [{ type: 'command', command: expected, timeout: 360 }] }]);
  expect(JSON.parse(readFileSync(join(root, 'hooks.json'), 'utf8'))).toEqual({ port: 43210, tokenFile: token });
  expect(readFileSync(hook, 'utf8')).toBe(readFileSync(join(scripts, 'agent_pre_tool.mjs'), 'utf8'));
  expect(readFileSync(join(root, 'hooks', 'install.mjs'), 'utf8')).toBe(readFileSync(join(scripts, 'install.mjs'), 'utf8'));
  expect(JSON.parse(readFileSync(join(root, 'agent-hooks.json'), 'utf8')).claude).toMatchObject({
    enabled: true, channel: 'hook', command: expected, events: ['PreToolUse'], timeout: 360,
  });

  // A user-level skip marker keeps the recorded cmd.exe command silent.
  writeFileSync(join(root, 'cli-hook-skip-claude'), 'unmanaged');
  const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' },
    cwd: home, session_id: 'cmd-fixture' };
  const viaCmd = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + expected + '"'], {
    env: cleanEnv(home), input: JSON.stringify(payload), encoding: 'utf8', timeout: 15000,
    windowsVerbatimArguments: true,
  });
  expect(viaCmd.status, viaCmd.stderr).toBe(0);
  expect(viaCmd.stdout.trim()).toBe('');
  rmSync(join(root, 'cli-hook-skip-claude'));

  // Reinstalling keeps the existing group and refreshes the shared pointer.
  expect(runInstaller(['--port', '43211', '--token-file', token, '--agents', 'claude']).status).toBe(0);
  expect(JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8')).hooks.PreToolUse).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(root, 'hooks.json'), 'utf8')).port).toBe(43211);

  expect(runInstaller(['--port', '43211', '--token-file', token, '--agents', 'claude', '--channel', 'protocol']).status).toBe(0);
  expect(JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8')).hooks).toEqual({});
  expect(JSON.parse(readFileSync(join(root, 'agent-hooks.json'), 'utf8')).claude).toMatchObject({ enabled: true, channel: 'protocol' });

  expect(runInstaller(['--agents', 'claude', '--uninstall']).status).toBe(0);
  expect(JSON.parse(readFileSync(join(root, 'agent-hooks.json'), 'utf8')).claude).toBeUndefined();

  expect(runInstaller(['--port', '43212', '--token-file', token, '--agents', 'codex']).status).toBe(0);
  const codex = JSON.parse(readFileSync(join(home, '.codex', 'hooks.json'), 'utf8'));
  const codexExpected = [process.execPath, hook, 'codex'].map(value => '"' + value.replaceAll('"', '""') + '"').join(' ');
  expect(codex.hooks.PreToolUse[0].hooks[0].command).toBe(codexExpected);
  expect(codex.hooks.PermissionRequest[0].hooks[0].command).toBe(codexExpected);
  expect(JSON.parse(readFileSync(join(root, 'hooks.json'), 'utf8')).port).toBe(43212);

  // A Beta registration in the shared settings blocks install and removal.
  const geminiFile = join(home, '.gemini', 'settings.json');
  const beta = JSON.stringify({ hooks: { BeforeTool: [{ matcher: '*', hooks: [{
    type: 'command', command: '"C:\\Program Files\\Steercrew\\Agent Link Beta\\hooks\\agent_pre_tool.mjs" "gemini"',
  }] }] } });
  writeFileSync(geminiFile, beta);
  for (const args of [
    ['--port', '43213', '--token-file', token, '--agents', 'gemini'],
    ['--agents', 'gemini', '--uninstall'],
  ]) {
    const refused = runInstaller(args);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('Hook registration is managed by xagt link Beta');
    expect(readFileSync(geminiFile, 'utf8')).toBe(beta);
    expect(JSON.parse(readFileSync(join(root, 'agent-hooks.json'), 'utf8')).gemini).toBeUndefined();
  }
}, 30000);

it.skipIf(!windows)('applies skip markers, workspace boundaries and the master switch on Windows paths', async () => {
  const { home, root, runHook } = fixture();
  const cwd = join(home, 'project');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(root, { recursive: true });
  const privateFile = join(home, 'private.txt');
  const outside = { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: privateFile }, cwd };
  const inside = { ...outside, tool_input: { file_path: join(cwd, 'inside.txt') } };

  writeFileSync(join(root, 'cli-hook-skip-claude'), 'unmanaged');
  expect(await runHook('claude', outside, { AGENT_LINK_MODE: 'workspace' })).toBeNull();
  const task = await runHook('claude', outside, { AGENT_LINK_MODE: 'workspace', AGENT_LINK_TASK: '1' });
  expect(task.hookSpecificOutput.permissionDecision).toBe('deny');
  expect(task.hookSpecificOutput.permissionDecisionReason).toContain('仅限工作区');
  rmSync(join(root, 'cli-hook-skip-claude'));

  expect((await runHook('claude', outside, { AGENT_LINK_MODE: 'workspace' })).hookSpecificOutput.permissionDecision).toBe('deny');
  expect(await runHook('claude', inside, { AGENT_LINK_MODE: 'workspace' })).toBeNull();
  expect(await runHook('claude', { ...outside, tool_input: { file_path: 'inside.txt' } }, { AGENT_LINK_MODE: 'workspace' })).toBeNull();
  expect(await runHook('claude', { ...outside, tool_input: { file_path: '%USERPROFILE%\\project\\inside.txt' } },
    { AGENT_LINK_MODE: 'workspace' })).toBeNull();
  expect((await runHook('claude', { ...outside, tool_input: { file_path: '~\\.ssh\\id_rsa' } },
    { AGENT_LINK_MODE: 'workspace' })).hookSpecificOutput.permissionDecision).toBe('deny');
  expect((await runHook('claude', { hook_event_name: 'PreToolUse', tool_name: 'Bash',
    tool_input: { command: 'type "' + privateFile + '"' }, cwd }, { AGENT_LINK_MODE: 'workspace' }))
    .hookSpecificOutput.permissionDecision).toBe('deny');
  const permission = await runHook('codex', { hook_event_name: 'PermissionRequest', tool_name: 'Bash',
    tool_input: { command: 'dir' }, cwd });
  expect(permission).toBeNull(); // unmanaged by default

  writeFileSync(join(root, 'agent-modes.json'), JSON.stringify({ codex: 'workspace' }));
  const denied = await runHook('codex', { hook_event_name: 'PermissionRequest', tool_name: 'Bash',
    tool_input: { command: 'dir' }, cwd });
  expect(denied.hookSpecificOutput.decision.behavior).toBe('deny');

  writeFileSync(join(root, 'link.state'), JSON.stringify({ enabled: false }));
  expect(await runHook('codex', outside, { AGENT_LINK_MODE: 'workspace' })).toBeNull();
}, 30000);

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

it.skipIf(!windows)('returns the phone decision through the Windows hook and keeps session grants', async () => {
  const { home, root, runHook } = fixture();
  const cards: Record<string, any>[] = [];
  let approved = false;
  let enabled = true;
  const port = await gateway((path, body, auth) => {
    if (auth !== 'Bearer win-test-token') return {};
    if (path.endsWith('/enabled')) return { enabled, monitorHook: true };
    if (path.endsWith('/approvals')) { cards.push(body); return { state: 'PENDING' }; }
    return approved ? { state: 'APPROVED', decision: 'APPROVED_SESSION' } : { state: 'DENIED', reason: 'phone denied' };
  });
  mkdirSync(root, { recursive: true });
  const tokenFile = join(root, 'token');
  writeFileSync(tokenFile, 'win-test-token\n');
  writeFileSync(join(root, 'hooks.json'), JSON.stringify({ port, tokenFile }));
  writeFileSync(join(root, 'agent-modes.json'), JSON.stringify({ codex: 'phone', claude: 'phone' }));
  const payload = { tool_name: 'Bash', tool_input: { command: 'echo test', content: 'private data' },
    cwd: home, session_id: 'fixture-win', hook_event_name: 'PermissionRequest', reason: 'outside' };

  expect((await runHook('codex', payload)).hookSpecificOutput.decision).toEqual({ behavior: 'deny', message: 'phone denied' });
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({ agent: 'codex', toolName: 'Bash', sessionRef: 'fixture-win' });
  expect(cards[0].toolInput).toEqual({ command: 'echo test', reason: 'outside' });
  expect(cards[0].question).toContain('outside');
  expect(await runHook('codex', { ...payload, hook_event_name: 'PreToolUse' })).toBeNull();
  expect(cards).toHaveLength(1);

  approved = true;
  const claude = { ...payload, hook_event_name: 'PreToolUse' };
  expect((await runHook('claude', claude)).hookSpecificOutput.permissionDecision).toBe('allow');
  expect(cards).toHaveLength(2);
  expect(existsSync(join(root, 'auto-claude-fixture-win'))).toBe(true);
  expect((await runHook('claude', claude)).hookSpecificOutput.permissionDecision).toBe('allow');
  expect(cards).toHaveLength(2);

  enabled = false;
  expect(await runHook('codex', { ...payload, session_id: 'fixture-win-off' })).toBeNull();
  expect(cards).toHaveLength(2);
}, 30000);

it.skipIf(!windows)('probes Codex hook trust through a .cmd binary with normalized Windows paths', () => {
  const home = mkdtempSync(join(tmpdir(), 'link-hook-status-中文-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const codexDir = join(home, '.codex');
  mkdirSync(codexDir);
  const source = join(codexDir, 'hooks.json');
  const hook = join(home, '.agent-gateway', 'hooks', 'agent_pre_tool.mjs');
  writeFileSync(source, JSON.stringify({ hooks: {
    PermissionRequest: [{ hooks: [{ command: hook }] }],
    PreToolUse: [{ hooks: [{ command: 'C:\\other\\tool' }, { command: hook }] }],
  } }));
  const fake = join(home, 'fake-codex.cjs');
  writeFileSync(fake, [
    "const { readFileSync } = require('node:fs');",
    "const { join } = require('node:path');",
    "const { createInterface } = require('node:readline');",
    'const home = process.env.USERPROFILE;',
    "const source = join(home, '.codex', 'hooks.json');",
    "const mode = readFileSync(join(home, '.codex', 'status'), 'utf8').trim();",
    'const enabled = mode !== \'disabled\';',
    'const trustStatus = mode === \'trusted\' ? \'trusted\' : \'untrusted\';',
    'const slash = source.replaceAll(\'\\\\\', \'/\').toUpperCase();',
    'const preTool = mode === \'shifted\' ? slash + \':PRE_TOOL_USE:0:0\' : slash + \':PRE_TOOL_USE:0:1\';',
    'const send = data => console.log(JSON.stringify(data));',
    "createInterface({ input: process.stdin }).on('line', line => {",
    '  const { id, method } = JSON.parse(line);',
    '  if (method === \'initialize\') send({ id, result: { codexHome: join(home, \'.codex\').toUpperCase() } });',
    '  else if (method === \'hooks/list\') send({ id, result: { data: [{ cwd: home.toUpperCase(), hooks: [',
    '    { source: \'user\', sourcePath: slash, eventName: \'permissionRequest\', enabled, trustStatus, key: slash + \':PERMISSION_REQUEST:0:0\' },',
    '    { source: \'user\', sourcePath: source, eventName: \'preToolUse\', enabled: true, trustStatus: \'untrusted\', key: slash + \':PRE_TOOL_USE:0:0\' },',
    '    { source: \'user\', sourcePath: source, eventName: \'preToolUse\', enabled, trustStatus, key: preTool },',
    '  ] }] } });',
    '});',
  ].join('\n'));
  const shim = join(home, 'codex.cmd');
  // Keep the batch source ASCII. cmd.exe decodes literal paths using its active code page.
  writeFileSync(shim, '@echo off\r\n"%TEST_CODEX_NODE%" "%~dp0fake-codex.cjs" %*\r\n');
  const check = (mode: string) => {
    writeFileSync(join(codexDir, 'status'), mode);
    return spawnSync(process.execPath, [join(scripts, 'codex-status.mjs'), shim], {
      env: cleanEnv(home, { TEST_CODEX_NODE: process.execPath }), encoding: 'utf8', timeout: 15000,
    }).stdout.trim();
  };
  expect(check('trusted')).toBe('trusted');
  expect(check('review')).toBe('review');
  expect(check('disabled')).toBe('disabled');
  expect(check('shifted')).toBe('unknown');
}, 30000);
