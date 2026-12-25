// Agent CLI hook. stdout is reserved for the vendor's decision envelope.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const windows = process.platform === 'win32';
const root = join(homedir(), '.agent-gateway');
const agent = process.argv[2] || 'claude';
const bot = process.argv[3] === '--bot-workspace';
// POSIX installs wrap this script in a shim that applies the marker check;
// Windows cmd.exe has no equivalent, so apply it here as well.
if (!process.env.AGENT_LINK_TASK && existsSync(join(root, 'cli-hook-skip-' + agent))) process.exit(0);
const permissionKeys = ['reason', 'permissions', 'additionalPermissions', 'grantRoot',
  'proposedExecpolicyAmendment', 'proposedNetworkPolicyAmendment'];
const safeKeys = ['file_path', 'path', 'command', 'cmd', 'url', 'query', 'pattern', 'notebook_path',
  'old_path', 'new_path', 'files', ...permissionKeys];
const risky = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'bash', 'exec', 'shell',
  'apply_patch', 'patch', 'webfetch', 'websearch']);
const geminiReadOnly = new Set(['read_file', 'read_many_files', 'list_directory', 'glob', 'grep_search',
  'search_file_content', 'google_web_search', 'web_fetch', 'write_todos', 'activate_skill', 'get_internal_docs']);

function readJSON(name) {
  try { return JSON.parse(readFileSync(join(root, name), 'utf8')); } catch { return null; }
}

function log(message) {
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    appendFileSync(join(root, 'hooks.log'), '[' + new Date().toISOString() + '] ' + message + '\n', { mode: 0o600 });
  } catch { /* Diagnostics are optional. */ }
}

function decision(event, allowed, reason) {
  const behavior = allowed ? 'allow' : 'deny';
  if (agent === 'gemini') return { decision: behavior, ...(!allowed && { reason }) };
  const output = event === 'PermissionRequest'
    ? { hookEventName: event, decision: { behavior, ...(!allowed && { message: reason }) } }
    : { hookEventName: 'PreToolUse', permissionDecision: behavior, ...(!allowed && { permissionDecisionReason: reason }) };
  return { hookSpecificOutput: output };
}

function safeInput(details, showCommand = false) {
  const result = {};
  for (const key of safeKeys) {
    const value = details[key];
    if (value == null) continue;
    const fullCommand = showCommand && (key === 'command' || key === 'cmd');
    const text = Array.isArray(value) && !fullCommand ? value.join(' ')
      : typeof value === 'object' ? JSON.stringify(value) : String(value);
    const limit = fullCommand ? 4096 : 500;
    result[key] = text.slice(0, limit) + (fullCommand && text.length > limit ? '…' : '');
  }
  return result;
}

function question(tool, details) {
  const path = details.file_path || details.path || '一个文件';
  if (['Write', 'write_file'].includes(tool)) return '创建 / 覆写: ' + path;
  if (['Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'replace_in_file', 'replace', 'edit'].includes(tool)) return '编辑: ' + path;
  if (['Bash', 'shell', 'run_shell_command', 'Shell', 'run_terminal_cmd', 'exec_command', 'shell_command', 'unified_exec', 'local_shell'].includes(tool)) {
    const cmd = details.command ?? details.cmd;
    return '运行: ' + String(Array.isArray(cmd) ? cmd.join(' ') : cmd || '').trim().slice(0, 140);
  }
  if (['WebFetch', 'WebSearch', 'web_fetch', 'google_web_search'].includes(tool)) {
    return tool + ': ' + String(details.url || details.query || '').slice(0, 140);
  }
  return (tool.startsWith('mcp__') ? '允许 MCP 工具 ' : '允许 ') + tool + '?';
}

function permissionQuestion(details, fallback) {
  const reason = String(details.reason || '').trim();
  const spec = [details.permissions, details.additionalPermissions, details.proposedExecpolicyAmendment,
    details.proposedNetworkPolicyAmendment].find(v => v != null);
  const summary = spec == null ? '' : JSON.stringify(spec).slice(0, 220);
  return reason && summary ? reason.slice(0, 120) + ' — ' + summary : reason || summary || fallback;
}

const samePath = (a, b) => windows ? a.toLowerCase() === b.toLowerCase() : a === b;
function inside(path, base) {
  if (samePath(path, base)) return true;
  return windows
    ? path.toLowerCase().startsWith((base.endsWith('\\') ? base : base + '\\').toLowerCase())
    : path.startsWith(base + sep);
}

// Resolve existing ancestors before adding a new filename (and before processing ..).
function realPath(path, depth = 0) {
  if (depth > 40) throw new Error('Too many symbolic links');
  if (windows) {
    const normalized = path.replaceAll('/', '\\');
    const rootPart = parse(normalized).root;
    if (!rootPart) throw new Error('Expected an absolute path');
    let current = rootPart;
    for (const part of normalized.slice(rootPart.length).split(/[\\/]+/)) {
      if (!part || part === '.') continue;
      if (part === '..') { current = dirname(current); continue; }
      current = join(current, part);
      try { current = realpathSync.native(current); } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        let target;
        try { target = readlinkSync(current); } catch (linkError) {
          if (!['ENOENT','ENOTDIR','EINVAL'].includes(linkError.code)) throw linkError;
        }
        if (target) current = realPath(isAbsolute(target) ? target : join(dirname(current), target), depth + 1);
      }
    }
    return current;
  }
  let current = '/';
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { current = dirname(current); continue; }
    current = join(current, part);
    try { current = realpathSync(current); } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      // A dangling symlink can still point at a new file outside the project.
      let target;
      try { target = readlinkSync(current); } catch (linkError) {
        if (!['ENOENT','ENOTDIR','EINVAL'].includes(linkError.code)) throw linkError;
      }
      if (target) current = realPath(target.startsWith('/') ? target : dirname(current) + '/' + target, depth + 1);
    }
  }
  return current;
}

function workspaceOK(details, cwd) {
  const project = realPath(cwd || (windows ? homedir() : '/'));
  const home = realPath(homedir());
  function allowed(value) {
    if (typeof value !== 'string' || !value.trim()) return true;
    let path = value.trim().replace(/^~(?=[\\/]|$)/, homedir())
      .replace(/\$\{([^}]+)\}|\$(\w+)/g, (raw, braced, plain) => process.env[braced || plain] ?? raw)
      .replace(/%([^%]+)%/g, (raw, name) => process.env[name] ?? raw);
    if (windows) {
      const driveRelative = /^[A-Za-z]:(?![\\/])/.test(path);
      if (!isAbsolute(path) || driveRelative) path = join(project, path);
    } else if (!path.startsWith('/')) path = join(project, path);
    path = realPath(path);
    if (inside(path, project)) return true;
    if (!inside(path, home) || samePath(path, home)) return true;
    const top = path.slice(home.length + 1).split(/[\\/]/)[0];
    return top.startsWith('.') && !['.ssh', '.gnupg', '.aws', '.azure', '.kube'].includes(top);
  }
  const paths = ['file_path', 'path', 'old_path', 'new_path', 'notebook_path'].map(key => details[key]);
  if (Array.isArray(details.files)) paths.push(...details.files);
  if (!paths.every(allowed)) return false;
  const cmd = Array.isArray(details.command) ? details.command.join(' ') : details.command;
  if (typeof cmd !== 'string') return true;
  const pathToken = windows
    ? /(^[\\/~.]|^[A-Za-z]:|\\|%[^%]+%|\$\{?HOME)/i
    : /(^[/~.]|\/|\$\{?HOME)/;
  for (const raw of cmd.split(/\s+/)) {
    let token = raw.replace(/^["']+|["']+$/g, '').replace(/^[\d<>]+/, '').replace(/^["']+|["']+$/g, '');
    if (token.includes('=') && !/^([/\\~.]|[A-Za-z]:)/.test(token)) token = token.slice(token.indexOf('=') + 1);
    if (token.includes('://') || /^\/dev([\\/]|$)/.test(token) || !pathToken.test(token)) continue;
    if (!allowed(token)) return false;
  }
  return true;
}

function desktopHost() {
  // Windows hosts launch CLI sessions directly; there is no .app bundle
  // ancestor to detect, so keep the per-session grant scope.
  if (windows) return false;
  let pid = process.ppid;
  try {
    for (let i = 0; i < 8 && pid > 1; i++) {
      const row = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command=', '-o', 'ppid='],
        { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().match(/^(.*)\s+(\d+)$/);
      if (!row) break;
      if (!['sh','bash','zsh','env','dash','python','python3'].includes(basename(row[1].trim().split(/\s+/, 1)[0]))) {
        return row[1].includes('.app/');
      }
      pid = Number(row[2]);
    }
  } catch { /* No identifiable desktop ancestor. */ }
  return false;
}

function pruneFlags() {
  try {
    for (const name of readdirSync(root)) {
      if (!name.startsWith('auto-')) continue;
      const file = join(root, name);
      try { if (statSync(file).mtimeMs < Date.now() - 86400000) unlinkSync(file); } catch { /* Already gone. */ }
    }
  } catch { /* First invocation. */ }
}

async function call(port, token, path, method = 'GET', body, timeout = 5000) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) return null;
  try {
    const res = await fetch('http://127.0.0.1:' + port + path, { method, redirect: 'error',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
    return res.ok ? await res.json() : null;
  } catch { log(method + ' ' + path + ' failed'); return null; }
}

async function botDecision(event, tool, details, payload) {
  if (details.cmd != null && details.command == null) details.command = details.cmd;
  if (event === 'PreToolUse') {
    if (['mcp__link_bot__xagt_bot_spawn', 'xagt_bot_spawn', 'mcp__link_bot__xagt_bot_answer_approval',
      'xagt_bot_answer_approval', 'mcp__files__ask_user', 'request_permissions'].includes(tool)) return;
    if (process.env.AGENT_LINK_MODE !== 'phone' && workspaceOK(details, payload.cwd)) return;
    if (details.sandbox_permissions === 'require_escalated') return;
  } else if (event !== 'PermissionRequest') return;
  for (const key of safeKeys) details[key] ??= payload[key];
  let state = 'UNAVAILABLE';
  const origin = process.env.AGENT_LINK_BOT_GATEWAY || '';
  const endpoint = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(origin);
  if (endpoint) {
    const body = { operation: 'workspace_approval', threadId: payload.session_id || payload.conversation_id || null,
      arguments: { requestKey: randomBytes(16).toString('hex'), tool,
        question: ('工作区权限 · ' + permissionQuestion(details, question(tool, details))).slice(0, 1000), details: safeInput(details) } };
    const deadline = Date.now() + 240000;
    do {
      const reply = await call(Number(endpoint[1]), process.env.XAGT_BOT_TOKEN, '/api/xagt/v1/bot-tasks', 'POST', body);
      state = reply?.result?.state || 'UNAVAILABLE';
      if (state !== 'PENDING') break;
      await delay(2000);
    } while (Date.now() < deadline);
  }
  return decision(event, state === 'APPROVED', '本次操作未获得手机授权：' + state);
}

async function handle(payload) {
  const event = payload.hook_event_name || payload.hookEventName || '';
  const tool = payload.tool_name || payload.toolName || '';
  const input = payload.tool_input || payload.toolInput;
  const details = input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {};
  const session = String(payload.session_id || payload.conversation_id || '');
  const cwd = payload.cwd || payload.workdir || '';
  if (['claude', 'claude-desktop'].includes(agent) && process.env.AGENT_LINK_TASK && process.env.AGENT_LINK_NATIVE_PROMPT === '1') return;
  if (bot) return botDecision(event, tool, details, payload);
  pruneFlags();
  if (readJSON('link.state')?.enabled === false) return;
  const mode = ['phone', 'workspace', 'open'].includes(process.env.AGENT_LINK_MODE) ? process.env.AGENT_LINK_MODE
    : process.env.AGENT_LINK_TASK ? 'phone' : readJSON('agent-modes.json')?.[agent];
  if (/^(mcp__files__|files__|files\.)/.test(tool)) return decision(event, true);
  if (mode === 'workspace') {
    if (event === 'PermissionRequest' || !workspaceOK(details, cwd)) return decision(event, false, '仅限工作区模式：不碰工作区外的用户文件。');
    return;
  }
  if (mode !== 'phone' || !tool) return;
  const asks = tool.startsWith('mcp__') || tool.startsWith('MCP:') || risky.has(tool.toLowerCase())
    || (agent !== 'claude' && (agent !== 'gemini' || !geminiReadOnly.has(tool) || payload.mcp_context));
  if (event !== 'PermissionRequest' && (agent === 'codex' || !asks)) return;

  const flag = suffix => join(root, 'auto-' + agent + '-' + suffix);
  const usableSession = session && !/[\\/:*?"<>|\0]/.test(session);
  const desktop = desktopHost();
  if ((usableSession && existsSync(flag(session))) || (desktop && existsSync(flag('desktop')))) return decision(event, true);
  const config = readJSON('hooks.json');
  if (!config?.tokenFile) return;
  let token;
  try { token = readFileSync(config.tokenFile, 'utf8').trim(); } catch { return; }
  const request = (path, method, body, timeout) => call(config.port, token, '/hooks/v1/' + path, method, body, timeout);
  const gateway = await request('enabled', 'GET', undefined, 3000);
  if (!gateway?.enabled) return;
  const tid = String(payload.tool_use_id || payload.toolUseId || payload.tool_call_id || process.pid);
  const id = (agent + '-' + tid.replace(/[^A-Za-z\d._-]/g, '-') + '-' + Date.now()).slice(0, 128);
  let title = question(tool, details);
  if (event === 'PermissionRequest') {
    for (const key of permissionKeys) details[key] ??= payload[key];
    title = '越权请求 · ' + permissionQuestion(details, title);
  }
  const requestKey = process.env.AGENT_LINK_APPROVAL_REQUEST_KEY;
  const backendStoreId = process.env.AGENT_LINK_APPROVAL_STORE_ID;
  const sessionTitle = process.env.AGENT_LINK_APPROVAL_SESSION_TITLE;
  const result = await request('approvals', 'POST', { approvalId: id, agent, toolName: tool,
    toolInput: safeInput(details, true), question: title, options: desktop ? ['本会话允许', '拒绝'] : ['允许一次', '本会话允许', '拒绝'],
    ...(process.env.AGENT_LINK_TASK && requestKey && backendStoreId ? { origin: { requestKey, backendStoreId } } : {}),
    ...(process.env.AGENT_LINK_TASK && sessionTitle ? { sessionTitle } : {}),
    ...(agent === 'codex-desktop' && gateway.monitorHook ? { hookPid: process.pid } : {}),
    projectDir: cwd, sessionRef: session, ttlMillis: 290000 });
  if (result?.state !== 'PENDING') return;
  log('DECISION phone-ask id=' + id);
  const deadline = Date.now() + 290000;
  while (Date.now() < deadline) {
    await delay(2000);
    const row = await request('approvals/' + id, 'GET', undefined, 3000);
    if (!row || row.state === 'PENDING') continue;
    log('DECISION answered state=' + row.state + ' id=' + id);
    if (agent === 'codex-desktop' && ['EXPIRED', 'CANCELLED'].includes(row.state)) {
      return decision(event, false, '本次操作未获得手机授权。');
    }
    if (row.state === 'DENIED') return decision(event, false, row.reason || '已从手机拒绝。');
    if (row.state === 'APPROVED') {
      if (desktop || (usableSession && row.decision === 'APPROVED_SESSION')) {
        try { writeFileSync(flag(desktop ? 'desktop' : session), String(Date.now() / 1000), { mode: 0o600 }); } catch { /* One-time grant still applies. */ }
      }
      return decision(event, true);
    }
    return;
  }
  await request('approvals/' + id + '/cancel', 'POST');
  if (agent === 'codex-desktop') return decision(event, false, '本次操作未获得手机授权。');
}

let payload;
try { payload = JSON.parse(readFileSync(0, 'utf8')); } catch { /* Unrecognized input defers to the CLI. */ }
if (payload && typeof payload === 'object') {
  try {
    const result = await handle(payload);
    if (result) console.log(JSON.stringify(result));
  } catch {
    log('Unable to process hook request');
    if (bot || process.env.AGENT_LINK_MODE === 'workspace' || readJSON('agent-modes.json')?.[agent] === 'workspace') {
      console.log(JSON.stringify(decision(payload.hook_event_name || payload.hookEventName, false, '无法验证工作区权限。')));
    }
  }
}
