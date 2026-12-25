// Register Link's hooks under a stable user path. macOS keeps the lock across
// all vendor-file and intent updates, including overlapping refreshes.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const home = homedir();
const root = join(home, '.agent-gateway');
const staged = join(root, 'hooks');
const script = fileURLToPath(import.meta.url);
const hook = join(staged, 'agent_pre_tool.mjs');
const intentFile = join(root, 'agent-hooks.json');
const settings = { claude: '.claude/settings.json', codex: '.codex/hooks.json', gemini: '.gemini/settings.json' };
const events = { claude: ['PreToolUse'], codex: ['PreToolUse', 'PermissionRequest'], gemini: ['BeforeTool'] };
const windows = process.platform === 'win32';
const quote = value => windows
  ? '"' + value.replaceAll('"', '""') + '"'
  : "'" + value.replaceAll("'", "'\\''") + "'";
const timeout = agent => agent === 'gemini' ? 360000 : 360;

function command(agent) {
  // Windows CLI hosts run hook commands through cmd.exe, which has no shim;
  // the skip marker check lives at the top of agent_pre_tool.mjs instead.
  if (windows) return [process.execPath, hook, agent].map(quote).join(' ');
  const shim = '[ -z "$AGENT_LINK_TASK" ] && [ -f "$HOME/.agent-gateway/cli-hook-skip-$1" ] && exit 0; exec "$2" "$3" "$1"';
  return '/bin/sh -c ' + [shim, 'link-hook', agent, process.execPath, hook].map(quote).join(' ');
}

// Windows commands and raw JSON text carry escaped or doubled backslashes.
const hookPath = /(?:^|[\\/]+)(?:\.agent-gateway|device-gateway|Contents[\\/]+Resources)[\\/]+hooks[\\/]+agent_pre_tool\.(py|mjs)\b/i;

function owned(value, registered) {
  if (typeof value !== 'string' || !/agent_pre_tool\.(py|mjs)\b/.test(value)) return false;
  // Older shims nest shell quoting. Match a Link-owned path, or our exact
  // intent record, so a user's script with the same basename survives.
  return value === registered || hookPath.test(value);
}

// The global hook registry is shared across installations. Never adopt a
// Beta command during migration or remove it when editing the standard app.
const betaResource = /[\\/]+xagt link Beta\.app[\\/]+Contents[\\/]+Resources[\\/]+|[\\/]+Steercrew[\\/]+Agent Link Beta[\\/]+hooks[\\/]+/i;
function betaRegistration(data, rec) {
  const peer = value => typeof value === 'string' && betaResource.test(value)
    && /[\\/]+hooks[\\/]+agent_pre_tool\.(py|mjs)\b/i.test(value);
  return peer(rec?.command) || Object.values(data.hooks ?? {}).some(groups =>
    Array.isArray(groups) && groups.some(group => Array.isArray(group?.hooks)
      && group.hooks.some(item => peer(item?.command))));
}

function readObject(path, migrating = false) {
  let bytes;
  try { bytes = readFileSync(path, 'utf8'); } catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
  let data;
  try { data = JSON.parse(bytes); }
  catch {
    if (!migrating) copyFileSync(path, path + '.corrupt.bak');
    throw new Error('Repair invalid JSON in ' + path);
  }
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('Expected a JSON object in ' + path);
  return data;
}

function atomic(path, data, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + '.' + randomUUID() + '.tmp';
  try { writeFileSync(tmp, data, { flag: 'wx', mode }); renameSync(tmp, path); }
  finally { rmSync(tmp, { force: true }); }
}
const save = (path, data) => atomic(path, JSON.stringify(data, null, 2) + '\n');

function stage() {
  for (const name of ['agent_pre_tool.mjs', 'install.mjs']) {
    const src = join(dirname(script), name), dst = join(staged, name);
    const data = readFileSync(src);
    if (!existsSync(dst) || !readFileSync(dst).equals(data)) atomic(dst, data, 0o700);
  }
}

// Retain group positions (Codex uses positional trust settings), unrelated
// commands, custom fields and matcher options when updating an existing entry.
function editSettings(agent, data, previous, action) {
  let changed = false;
  const table = data.hooks ?? {};
  if (!table || typeof table !== 'object' || Array.isArray(table)) throw new Error('Invalid hooks table for ' + agent);
  for (const name of events[agent]) {
    const groups = table[name] ?? [];
    if (!Array.isArray(groups)) throw new Error('Invalid hook groups for ' + agent);
    let seen = false;
    const result = [];
    for (const group of groups) {
      if (!Array.isArray(group?.hooks)) { result.push(group); continue; }
      const kept = [];
      for (const item of group.hooks) {
        if (!owned(item?.command, previous)) { kept.push(item); continue; }
        if (action !== 'remove' && !seen) {
          seen = true;
          kept.push({ ...item, command: command(agent) });
          if (item.command !== command(agent)) changed = true;
        } else { changed = true; }
      }
      if (kept.length || !group.hooks.length) result.push({ ...group, hooks: kept });
    }
    if (!seen && action === 'install') {
      result.push({ matcher: '*', hooks: [{ type: 'command', command: command(agent), timeout: timeout(agent) }] });
      changed = true;
    }
    if (result.length) table[name] = result;
    else if (groups.length) delete table[name];
  }
  if (changed) data.hooks = table;
  return changed;
}

function migrate() {
  const intents = readObject(intentFile, true);
  let failed = false;
  for (const agent of Object.keys(settings)) {
    try {
      const file = join(home, settings[agent]);
      const rec = intents[agent];
      // With no recorded intent, inspect only files that reference a Link hook.
      if (!rec && (!existsSync(file) || !owned(readFileSync(file, 'utf8')))) continue;
      const data = readObject(file, true);
      if (betaRegistration(data, rec)) continue;
      const remove = rec && (rec.enabled === false || ['protocol', 'off'].includes(rec.channel));
      const action = remove ? 'remove' : rec?.enabled ? 'install' : 'migrate';
      const changed = editSettings(agent, data, rec?.command, action);
      if (!remove && (rec?.enabled || changed || owned(JSON.stringify(data)))) stage();
      if (changed) save(file, data);
      if (rec?.enabled && rec.command !== command(agent)) {
        intents[agent] = { ...rec, command: command(agent) };
        save(intentFile, intents);
      }
    } catch (error) { failed = true; console.error(error.message); }
  }
  for (const agent of ['claude-desktop', 'codex-desktop']) {
    const rec = intents[agent];
    if (rec?.enabled && !betaRegistration({}, rec) && owned(rec.command, rec.command) && rec.command !== command(agent)) {
      stage();
      intents[agent] = { ...rec, command: command(agent) };
      save(intentFile, intents);
    }
  }
  if (failed) throw new Error('Some agent hook configurations could not be migrated');
}

function run(args) {
  const { values } = parseArgs({ args, options: { port: { type: 'string' }, 'token-file': { type: 'string' },
    agents: { type: 'string' }, channel: { type: 'string', default: 'hook' },
    uninstall: { type: 'boolean' }, migrate: { type: 'boolean' } } });
  if (values.migrate) return migrate();
  const agents = values.agents?.split(',').map(s => s.trim()) ?? Object.keys(settings).filter(a => existsSync(dirname(join(home, settings[a]))));
  if (!agents.every(a => Object.hasOwn(settings, a))) throw new Error('Unknown agent');
  if (!['hook','protocol','off'].includes(values.channel)) throw new Error('Unknown hook channel');
  // Preflight under the same installer lock, before staging files or writing
  // the shared approval pointer. A mixed registration needs manual review.
  const intents = readObject(intentFile);
  for (const agent of agents) {
    if (betaRegistration(readObject(join(home, settings[agent]), true), intents[agent])) {
      throw new Error('Hook registration is managed by xagt link Beta');
    }
  }
  const install = !values.uninstall && values.channel === 'hook';
  if (install) {
    const port = Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !values['token-file'] || !existsSync(values['token-file'])) {
      throw new Error('Expected an active port and token file');
    }
    stage();
    save(join(root, 'hooks.json'), { port, tokenFile: resolve(values['token-file']) });
  }
  for (const agent of agents) {
    const path = join(home, settings[agent]);
    const data = readObject(path);
    if (editSettings(agent, data, intents[agent]?.command, install ? 'install' : 'remove')) save(path, data);
    if (values.uninstall) delete intents[agent];
    else intents[agent] = { enabled: true, channel: values.channel, command: command(agent), events: events[agent], timeout: timeout(agent) };
    save(intentFile, intents);
  }
}

try {
  if (betaResource.test(script) || betaResource.test(process.execPath)) {
    throw new Error('Global hook registration is read-only in xagt link Beta');
  }
  const args = process.argv.slice(2);
  if (process.platform === 'darwin' && args[0] !== '--locked') {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    execFileSync('/usr/bin/lockf', ['-k', '-t', '10', join(root, 'hook-install.lock'),
      process.execPath, script, '--locked', ...args], { stdio: 'inherit' });
  } else run(args[0] === '--locked' ? args.slice(1) : args);
} catch (error) { console.error(error.message); process.exitCode = 1; }
