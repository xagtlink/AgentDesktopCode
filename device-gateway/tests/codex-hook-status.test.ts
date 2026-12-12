import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';

const scripts = fileURLToPath(new URL('../hooks/', import.meta.url));
const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'link-hook-status-'));
  directories.push(home);
  const source = join(home, '.codex', 'hooks.json');
  mkdirSync(dirname(source));
  const command = { command: join(home, '.agent-gateway', 'hooks', 'agent_pre_tool.mjs') };
  writeFileSync(source, JSON.stringify({ hooks: {
    PermissionRequest: [{ hooks: [command] }],
    PreToolUse: [{ hooks: [{ command: '/other/tool' }, command] }],
  } }));
  const binary = join(home, 'codex');
  writeFileSync(binary, [
    '#!/usr/bin/env node',
    "const send = data => console.log(JSON.stringify(data));",
    "require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
    '  const {id,method}=JSON.parse(line);',
    "  if (method==='initialize') send({id,result:{codexHome:process.env.HOME+'/.codex'}});",
    "  else if (method==='hooks/list') send({id,result:{data:[{cwd:process.env.HOME,hooks:JSON.parse(process.env.ROWS)}]}});",
    "  else if (method!=='initialized') process.exit(1);",
    '});',
  ].join('\n'), { mode: 0o700 });
  const run = (script: string, args: string[], rows: object[] = []) =>
    spawnSync(process.execPath, [script, ...args], {
      env: { HOME: home, PATH: process.env.PATH, ROWS: JSON.stringify(rows) },
      encoding: 'utf8', timeout: 8500,
    });
  const hook = (eventName: string, key: string, trustStatus: string, enabled = true) => ({
    source: 'user', sourcePath: source, eventName, enabled, trustStatus, key: source + ':' + key,
  });
  const check = (rows: object[]) => run(join(scripts, 'codex-status.mjs'), [binary], rows).stdout.trim();
  return { home, source, hook, check, run };
}

it.skipIf(process.platform === 'win32')('checks both exact hook positions and ignores unrelated trust entries', () => {
  const { hook, check } = fixture();
  const permission = hook('permissionRequest', 'permission_request:0:0', 'trusted');
  const unrelated = hook('preToolUse', 'pre_tool_use:0:0', 'untrusted');
  const ours = hook('preToolUse', 'pre_tool_use:0:1', 'trusted');
  expect(check([permission, unrelated, ours])).toBe('trusted');
  expect(check([permission, unrelated])).toBe('unknown');
  expect(check([permission, { ...ours, source: 'project' }])).toBe('unknown');
  expect(check([{ ...permission, trustStatus: 'modified' }, ours])).toBe('review');
  expect(check([permission, { ...ours, trustStatus: 'untrusted' }])).toBe('review');
  expect(check([permission, { ...ours, enabled: false }])).toBe('disabled');
  expect(check([permission, { ...ours, trustStatus: 'future' }])).toBe('unknown');
}, 20000);

it.skipIf(process.platform === 'win32')('migration and explicit removal leave the other edition and shared pointer alone', () => {
  const { home, source, run } = fixture();
  const other = JSON.stringify({ hooks: { PermissionRequest: [{ hooks: [{
    command: "'/Applications/xagt link Beta.app/Contents/Resources/node' '" + home + "/.agent-gateway/hooks/agent_pre_tool.mjs'",
  }] }] } });
  writeFileSync(source, other);
  const installer = join(scripts, 'install.mjs');
  expect(run(installer, ['--migrate']).status).toBe(0);
  expect(run(installer, ['--agents', 'codex', '--uninstall']).status).toBe(1);
  expect(run(installer, ['--agents', 'codex', '--port', '4000', '--token-file', source]).status).toBe(1);
  expect(readFileSync(source, 'utf8')).toBe(other);
  for (const name of ['agent-hooks.json', 'hooks.json', 'hooks']) {
    expect(existsSync(join(home, '.agent-gateway', name))).toBe(false);
  }
});

it.skipIf(process.platform === 'win32')('the Beta installer cannot take ownership of shared hooks', () => {
  const { home, source, run } = fixture();
  const installer = join(home, 'xagt link Beta.app', 'Contents', 'Resources', 'hooks', 'install.mjs');
  mkdirSync(dirname(installer), { recursive: true });
  writeFileSync(installer, readFileSync(join(scripts, 'install.mjs')));
  const before = readFileSync(source, 'utf8');
  expect(run(installer, ['--agents', 'codex', '--uninstall']).status).toBe(1);
  expect(readFileSync(source, 'utf8')).toBe(before);
  expect(existsSync(join(home, '.agent-gateway'))).toBe(false);
});
