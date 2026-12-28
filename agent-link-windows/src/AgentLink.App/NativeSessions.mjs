// Read only vendor indexes. Never open or mutate the source app's configuration.
import { readdirSync, readFileSync, openSync, closeSync, readSync, statSync, fstatSync, realpathSync,
  createReadStream, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename, isAbsolute, relative, sep, win32, posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

const sessions = [];
const workspaces = new Map();
const errors = [];
const inspectingAccess = process.argv[2] === '--agent-access';
const sources = new Map();
const unreadable = new Set();
function source(engine, file, kind = '会话索引') {
  if (inspectingAccess && !sources.has(engine)) sources.set(engine, { path: file, kind });
}
const codexRoot = process.env.CODEX_HOME || join(homedir(), '.codex');
const claudeRoot = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const transcriptLimit = 24 * 1024 * 1024;
const transcript = process.argv[2] === '--transcript' ? { engine: process.argv[3], id: process.argv[4] } : null;
let readTranscript;
const wanted = (engine, id) => transcript?.engine === engine && transcript.id === id;
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
function directory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  if (path.startsWith('\\\\?\\UNC\\')) path = '\\\\' + path.slice(8);
  else if (path.startsWith('\\\\?\\')) path = path.slice(4);
  const resolver = process.platform === 'win32' ? win32 : posix;
  const normalized = resolver.normalize(path);
  const root = resolver.parse(normalized).root;
  return normalized === root ? root : normalized.replace(/[\\/]+$/, '');
}
const strings = (values) => Array.isArray(values) ? values.filter((v) => typeof v === 'string' && isAbsolute(v)) : [];
function workspace(engine, path, name) {
  path = directory(path);
  if (path === null) return null;
  const key = engine + '|' + (process.platform === 'win32' ? path.toLowerCase() : path);
  if (!workspaces.has(key)) workspaces.set(key, { key, engine, directory: path, name: name || basename(path) || path });
  return key;
}
function readableTitle(value) {
  if (typeof value !== 'string') return null;
  let title = value.trim();
  if (/^#{1,3}\s+Files mentioned by the user:/i.test(title)) {
    const request = /(?:^|\s)#{1,4}\s+My request:\s*/i.exec(title);
    title = request ? title.slice(request.index + request[0].length) : '';
  }
  title = title.replace(/^(?:\s*<happy-system>[\s\S]*?<\/happy-system>\s*)+/i, '');
  if (/^(?:<happy-system>|# AGENTS\.md instructions for\b|(?:#{1,4}\s+)?Files mentioned by the user:)/i.test(title)) return null;
  return title.replace(/^[\s#]+/, '').replace(/\s+/g, ' ').slice(0, 180).trim() || null;
}
function add(engine, id, group, title, at, directoryPath) {
  // Filesystem timestamps can include fractional milliseconds. The catalog
  // contract uses integral Unix milliseconds for every source.
  const milliseconds = Number(at);
  sessions.push({ engine, id, workspaceKey: group, title: readableTitle(title) ?? '未命名会话',
  updated: Number.isFinite(milliseconds) ? Math.trunc(milliseconds) : 0,
  directory: typeof directoryPath === 'string' ? directory(directoryPath) : null });
}
function codexDraftDirectory(path) {
  return typeof path === 'string' && /[\\/]Documents[\\/]Codex[\\/]\d{4}-\d{2}-\d{2}[\\/]new-chat[\\/]*$/i.test(path);
}
function scan(dir, depth, accept, files = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return files; throw error; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && depth > 0) scan(path, depth - 1, accept, files);
    if (entry.isFile() && accept(entry.name)) files.push(path);
  }
  return files;
}
function headRows(file) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(256 * 1024);
    return buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0)).split('\n').flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } finally { closeSync(fd); }
}
function codex() {
  const root = codexRoot;
  const dbName = scan(root, 0, (s) => /^state_\d+\.sqlite$/.test(s))
    .sort((a, b) => Number(basename(b).match(/\d+/)[0]) - Number(basename(a).match(/\d+/)[0]))[0];
  if (!dbName) return;
  const db = new DatabaseSync(dbName, { readOnly: true });
  try {
    const projectIndex = new Map();
    const hasProjects = db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('projects', 'project_roots')").get().count === 2;
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map((row) => row.name));
    if (hasProjects) {
      for (const row of db.prepare('SELECT p.id, p.name, r.path FROM projects p JOIN project_roots r ON p.id = r.project_id ORDER BY r.position').all()) {
        const key = workspace('codex-desktop', row.path, row.name);
        if (!key) continue;
        const roots = projectIndex.get(row.id) ?? [];
        roots.push(key);
        projectIndex.set(row.id, roots);
      }
    }
    try {
      const config = readJson(join(root, '.codex-global-state.json'));
      for (const path of strings(config['electron-saved-workspace-roots'])) workspace('codex-desktop', path);
    } catch (error) { if (error.code !== 'ENOENT') errors.push('Codex 项目配置暂不可读'); }
    // Keep all roots for desktop history. Only offer a project's first root
    // to phones, even when another root also appears in the legacy list.
    const primary = new Set([...projectIndex.values()].map(keys => keys[0]));
    const expr = (name, fallback) => columns.has(name) ? name : fallback;
    const origin = expr('originator', "''");
    const project = expr('project_id', 'NULL');
    const updated = expr('updated_at_ms', 'NULL');
    const query = "SELECT id, title, cwd, source, rollout_path, " + expr('name', 'NULL') + " AS display_name, " +
      expr('first_user_message', 'NULL') + " AS first_message, " + origin + " AS origin, " + project +
      " AS project, COALESCE(" + updated + ", updated_at * 1000) AS at FROM threads " +
      "WHERE archived = 0 AND source NOT LIKE '%\"subagent\"%' ORDER BY at DESC LIMIT 3000";
    for (const row of db.prepare(query).iterate()) {
      if (!uuid.test(row.id)) continue;
      // Older indexes omit originator. Read the small rollout header for
      // ambiguous entries, rather than treat an IDE session as a CLI session.
      let originator = row.origin;
      if (!originator && typeof row.rollout_path === 'string' &&
          row.rollout_path.startsWith(join(root, 'sessions') + '\\') && row.rollout_path.endsWith('.jsonl')) {
        try { originator = headRows(row.rollout_path).find((r) => r.type === 'session_meta')?.payload?.originator; } catch {}
      }
      const desktop = /^codex desktop$|^codex_work_desktop$/i.test(originator ?? '');
      const cli = /^cli$|^exec$/i.test(row.source) || /^codex_cli_rs$|^codex_exec$/i.test(originator ?? '');
      if (!desktop && !cli) continue;
      const engine = desktop ? 'codex-desktop' : 'codex';
      source(engine, dbName);
      const roots = desktop ? projectIndex.get(row.project) : null;
      const cwd = directory(row.cwd)?.toLowerCase();
      const group = roots?.filter((key) => {
        const root = workspaces.get(key).directory.toLowerCase();
        return cwd === root || cwd?.startsWith(root.endsWith(win32.sep) ? root : root + win32.sep);
      }).sort((a, b) => b.length - a.length)[0] ?? roots?.[0]
        ?? (desktop && codexDraftDirectory(row.cwd) ? null : workspace(engine, row.cwd));
      const title = [row.display_name, row.title, row.first_message].map(readableTitle).find(Boolean);
      add(engine, row.id, group, title, row.at, row.cwd);
      if (wanted(engine, row.id)) {
        readTranscript = () => {
          const indexed = directory(row.rollout_path);
          const rollouts = realpathSync(join(root, 'sessions'));
          const suffix = row.id.toLowerCase() + '.jsonl';
          const candidate = indexed && existsSync(indexed) ? indexed :
            scan(rollouts, 5, name => name.toLowerCase().endsWith(suffix))[0];
          if (!candidate) return [];
          const path = realpathSync(candidate);
          const inside = relative(rollouts, path);
          if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside) ||
              !basename(path).toLowerCase().endsWith(suffix)) return [];
          return jsonlTranscript(path, true);
        };
      }
    }
    if (primary.size) {
      for (const row of workspaces.values()) {
        if (row.engine === 'codex-desktop') row.phoneCandidate = primary.has(row.key);
      }
    }
  } finally { db.close(); }
}
function claude() {
  const env = process.env;
  const desktopIds = new Set();
  let desktopTranscriptId;
  for (const base of [env.LOCALAPPDATA, env.APPDATA].filter(Boolean)) {
    for (const app of ['Claude-3p', 'Claude', 'Claude-Data']) {
      for (const file of scan(join(base, app, 'claude-code-sessions'), 4, (s) => /^local_[A-Za-z0-9-]+\.json$/.test(s))) {
        try {
          const meta = readJson(file);
          if (uuid.test(meta.cliSessionId)) desktopIds.add(meta.cliSessionId.toLowerCase());
          if (meta.isArchived || meta.sessionId !== basename(file, '.json')) continue;
          source('claude-desktop', file);
          const folder = meta.originCwd || meta.cwd;
          add('claude-desktop', meta.sessionId, workspace('claude-desktop', folder),
            meta.title, meta.lastActivityAt ?? meta.createdAt, meta.cwd);
          if (wanted('claude-desktop', meta.sessionId) && uuid.test(meta.cliSessionId))
            desktopTranscriptId = meta.cliSessionId.toLowerCase();
        } catch { /* A concurrently replaced or malformed metadata file is omitted. */ }
      }
    }
  }
  const root = join(claudeRoot, 'projects');
  const sources = scan(root, 1, (s) => s.endsWith('.jsonl') && uuid.test(basename(s, '.jsonl')));
  if (desktopTranscriptId) {
    const file = sources.find(path => basename(path, '.jsonl').toLowerCase() === desktopTranscriptId);
    if (file) readTranscript = () => jsonlTranscript(file, false);
  }
  const files = sources
    .flatMap((file) => { try { return [{ file, at: statSync(file).mtimeMs }]; } catch { return []; } })
    .sort((a, b) => b.at - a.at).slice(0, 1000);
  for (const { file, at } of files) {
    const id = basename(file, '.jsonl');
    if (desktopIds.has(id.toLowerCase())) continue;
    let rows;
    try { rows = headRows(file); } catch { continue; }
    if (rows.some((row) => typeof row.entrypoint === 'string' && row.entrypoint.startsWith('claude-desktop'))) continue;
    const cwd = rows.find((row) => typeof row.cwd === 'string')?.cwd;
    const user = rows.find((row) => row.type === 'user' && !row.isSidechain &&
      !row.isMeta && row.message)?.message?.content;
    const title = typeof user === 'string' ? user : (Array.isArray(user) ? user.find((part) => part?.type === 'text')?.text : null);
    if (!cwd && !title) continue;
    source('claude', file);
    add('claude', id, workspace('claude', cwd), title, at, cwd);
    if (wanted('claude', id)) readTranscript = () => jsonlTranscript(file, false);
  }
}

async function jsonlTranscript(path, isCodex) {
  const fd = openSync(path, 'r');
  let length;
  try { length = fstatSync(fd).size; }
  catch (error) { closeSync(fd); throw error; }
  if (!length) { closeSync(fd); return []; }
  // Capture the file boundary so active sessions can't extend the export while it is read.
  const input = createReadStream(path, { fd, encoding: 'utf8', start: 0, end: length - 1 });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const messages = [];
  let bytes = 0;
  let malformed;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      if (malformed) throw malformed;
      let row;
      try { row = JSON.parse(line.replace(/^\uFEFF/, '')); }
      catch (error) { malformed = error; continue; } // An active writer may leave one partial final line.
      const message = isCodex
        ? row.type === 'response_item' && row.payload?.type === 'message' ? row.payload : null
        : (row.type === 'user' || row.type === 'assistant') && !row.isSidechain && !row.isMeta ? row.message : null;
      const role = message?.role ?? (!isCodex && message ? row.type : null);
      if (role !== 'user' && role !== 'assistant') continue;
      const text = Array.isArray(message.content) ? message.content
        .filter(part => ['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string')
        .map(part => part.text).join('\n\n') : message.content;
      if (typeof text !== 'string' || !text.trim()) continue;
      bytes += Buffer.byteLength(text);
      if (bytes > transcriptLimit) throw new Error('TRANSCRIPT_TOO_LARGE');
      messages.push({ role, text });
    }
  } finally { lines.close(); input.destroy(); }
  return messages;
}

if (inspectingAccess) {
  // Only report the path. Never serialize the contents of local configuration.
  const probe = (engine, files) => {
    for (const file of files) {
      try {
        if (file.endsWith('.json')) readJson(file);
        else {
          const fd = openSync(file, 'r');
          try { readSync(fd, Buffer.alloc(1), 0, 1, 0); } finally { closeSync(fd); }
        }
        source(engine, file, '配置文件');
        return;
      } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') unreadable.add(engine); }
    }
  };
  probe('codex', [join(codexRoot, 'config.toml')]);
  probe('codex-desktop', [join(codexRoot, '.codex-global-state.json')]);
  probe('claude', [join(claudeRoot, 'settings.json'), join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json')]);
  probe('claude-desktop', [process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean).flatMap(base =>
    ['Claude', 'Claude-3p', 'Claude-Data'].map(app => join(base, app, 'claude_desktop_config.json'))));
}
for (const [name, read] of [['Codex', codex], ['Claude', claude]]) {
  if (transcript && !transcript.engine?.startsWith(name.toLowerCase())) continue;
  if (inspectingAccess && sources.has(name.toLowerCase()) && sources.has(name.toLowerCase() + '-desktop')) continue;
  try { read(); } catch {
    unreadable.add(name.toLowerCase());
    unreadable.add(name.toLowerCase() + '-desktop');
    errors.push(name + ' 的本地会话索引暂不可读');
  }
}
// Windows Grok Build stores a small metadata file per desktop session.
// The desktop's local index is independent of phone registration and ACP.
if (!transcript) {
  const root = join(homedir(), '.grok', 'agent-host-daemon', 'sessions');
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
      const file = join(root, entry.name, 'meta.json');
      try {
        if (statSync(file).size > 1024 * 1024) continue;
        const row = readJson(file);
        if (row.schemaVersion !== 1 || row.sessionId !== entry.name || row.isArchived) continue;
        source('grok', file);
        if (inspectingAccess) break;
        const paths = strings(row.workspacePaths);
        const keys = paths.map(path => workspace('grok', path));
        add('grok', row.sessionId, keys[0] ?? null, row.title, row.updatedAtMs ?? row.createdAtMs, paths[0]);
      } catch { unreadable.add('grok'); }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') unreadable.add('grok');
  }
  if (unreadable.has('grok')) errors.push('Grok Build 部分本地会话索引暂不可读');
}
for (const engine of ['opencode', 'devin']) {
  if (transcript && transcript.engine !== engine) continue;
  // Use the same vendor store reader as the packaged Worker.
  const file = new URL('./components/cli-bridge/adapters/' + engine + '/adapter.mjs', pathToFileURL(process.argv[1]));
  try {
    const adapter = (await import(file.href)).default;
    if (inspectingAccess) {
      for (const candidate of adapter.manifest.detect.configDirs) {
        if (!existsSync(candidate)) continue;
        if (adapter.supported({ exists: p => p === candidate, openSqlite: p => new DatabaseSync(p, { readOnly: true }) }) === true) {
          source(engine, candidate);
          break;
        }
        unreadable.add(engine);
      }
      continue;
    }
    for (const row of await adapter.store.sessions({ limit: 300 })) {
      add(engine, row.id, workspace(engine, row.cwd), row.title, Date.parse(row.at), row.cwd);
      if (wanted(engine, row.id)) readTranscript = () => adapter.store.transcript(row.id);
    }
  } catch (error) {
    if (inspectingAccess) unreadable.add(engine);
    if (error.code !== 'ERR_MODULE_NOT_FOUND') errors.push(engine + ' 的本地会话索引暂不可读');
  }
}
if (inspectingAccess) {
  console.log(JSON.stringify({ sources: Object.fromEntries(sources), unreadable: [...unreadable] }));
} else if (transcript) {
  let result;
  try {
    const messages = await readTranscript?.();
    if (!messages?.length) result = { error: 'TRANSCRIPT_UNAVAILABLE' };
    else if (messages.reduce((total, message) => total + Buffer.byteLength(message.text), 0) > transcriptLimit)
      result = { error: 'TRANSCRIPT_TOO_LARGE' };
    else result = { messages };
  } catch (error) {
    result = { error: error.message === 'TRANSCRIPT_TOO_LARGE' ? error.message : 'TRANSCRIPT_UNAVAILABLE' };
  }
  console.log(JSON.stringify(result));
} else {
  const deduped = new Map();
  for (const row of sessions.sort((a, b) => b.updated - a.updated)) {
    const identity = row.engine + '|' + row.id;
    if (!deduped.has(identity)) deduped.set(identity, row);
  }
  console.log(JSON.stringify({ workspaces: [...workspaces.values()], sessions: [...deduped.values()], errors }));
}
