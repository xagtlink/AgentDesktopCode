// Read only the user's Link hook registrations. Never emit commands,
// hook hashes, path names, or project information to the menu process.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

const home = homedir();
const source = join(home, '.codex', 'hooks.json');
const windows = process.platform === 'win32';
const normalize = value => windows ? value.replaceAll('\\', '/').toLowerCase() : value;
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && normalize(a) === normalize(b);
const sameKey = (actual, expected) => typeof actual === 'string' &&
  (actual === expected || (windows && normalize(actual) === normalize(expected)));
const hookPath = /(?:^|[\\/]+)(?:\.agent-gateway|device-gateway|Contents[\\/]+Resources|Steercrew[\\/]+Agent Link Beta)[\\/]+hooks[\\/]+agent_pre_tool\.(?:py|mjs)\b/i;
const events = [
  ['PreToolUse', 'pre_tool_use', 'preToolUse'],
  ['PermissionRequest', 'permission_request', 'permissionRequest'],
];

function inspect(registration, result) {
  const rows = result?.data?.filter(entry => samePath(entry.cwd, home));
  if (rows?.length !== 1 || rows[0].errors?.length || !Array.isArray(rows[0].hooks)) return 'unknown';
  const states = [];
  for (const [event, key, eventName] of events) {
    const groups = registration.hooks?.[event] ?? [];
    const before = states.length;
    for (const [i, group] of groups.entries()) {
      for (const [j, entry] of (group.hooks ?? []).entries()) {
        if (!hookPath.test(entry.command ?? '')) continue;
        // Codex keys user hooks by the original group and command indexes.
        const matches = rows[0].hooks.filter(h => h.source === 'user' && samePath(h.sourcePath, source) &&
          h.eventName === eventName && sameKey(h.key, source + ':' + key + ':' + i + ':' + j));
        if (matches.length !== 1) return 'unknown';
        const hook = matches[0];
        states.push(hook.enabled === false ? 'disabled' : hook.enabled === true ? hook.trustStatus : 'unknown');
      }
    }
    if (states.length === before) return 'unknown';
  }
  if (states.includes('disabled')) return 'disabled';
  if (states.includes('modified') || states.includes('untrusted')) return 'review';
  return states.every(state => state === 'trusted' || state === 'managed') ? 'trusted' : 'unknown';
}

async function probe(binary) {
  if (!binary || !isAbsolute(binary)) return 'unknown';
  const original = readFileSync(source, 'utf8');
  const registration = JSON.parse(original);
  const child = spawn(binary, ['app-server'], {
    stdio: ['pipe', 'pipe', 'ignore'], cwd: home, windowsHide: true,
    // Node refuses to spawn .cmd shims directly on Windows.
    shell: windows && /\.(?:cmd|bat)$/i.test(binary),
    env: { ...process.env, PATH: [dirname(binary), dirname(process.execPath), process.env.PATH].join(delimiter) },
  });
  const send = (method, params, id) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
  return new Promise(resolve => {
    let ended = false;
    function finish(state = 'unknown') {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      child.stdin.end();
      child.stdout.destroy();
      if (child.exitCode == null) {
        const stop = setTimeout(() => child.kill('SIGKILL'), 500);
        child.once('exit', () => clearTimeout(stop));
      }
      resolve(state);
    }
    const timer = setTimeout(() => finish(), 5000);
    child.once('error', () => finish());
    child.once('exit', () => finish());
    child.stdin.on('error', () => finish());
    child.stdout.on('error', () => finish());
    let buffer = '', initialized = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 2 * 1024 * 1024) return finish();
      try {
        let i;
        while (!ended && (i = buffer.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buffer.slice(0, i));
          buffer = buffer.slice(i + 1);
          if (msg.method || msg.id == null) continue;
          if (msg.error) return finish();
          if (msg.id === 1 && !initialized) {
            if (!samePath(msg.result?.codexHome, dirname(source))) return finish();
            initialized = true;
            send('initialized');
            send('hooks/list', { cwds: [home] }, 2);
          } else if (msg.id === 2 && initialized) {
            if (readFileSync(source, 'utf8') !== original) return finish();
            return finish(inspect(registration, msg.result));
          }
        }
      } catch { finish(); }
    });
    send('initialize', {
      clientInfo: { name: 'agent-link', version: '0.2.1' },
      capabilities: { experimentalApi: true },
    }, 1);
  });
}

console.log(await probe(process.argv[2]).catch(() => 'unknown'));
