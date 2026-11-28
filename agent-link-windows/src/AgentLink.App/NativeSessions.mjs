// Read only vendor indexes. Never open or mutate the source app's configuration.
import { readdirSync, readFileSync, openSync, closeSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename, dirname, isAbsolute, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const sessions = [];
const workspaces = new Map();
const errors = [];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const directory = (path) => typeof path === 'string' && win32.isAbsolute(path) && path.startsWith('\\\\?\\')
  ? path.slice(4) : path;
const strings = (values) => Array.isArray(values) ? values.filter((v) => typeof v === 'string' && isAbsolute(v)) : [];
function workspace(engine, path, nativeId, name) {
  path = directory(path);
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  const key = engine + '|' + (nativeId ?? path.toLowerCase());
  if (!workspaces.has(key)) workspaces.set(key, { key, engine, directory: path, name: name || basename(path) || path });
  return key;
}
function add(engine, id, group, title, at, directoryPath) {
  // Filesystem timestamps can include fractional milliseconds. The catalog
  // contract uses integral Unix milliseconds for every source.
  const milliseconds = Number(at);
  sessions.push({ engine, id, workspaceKey: group, title: typeof title === 'string' && title.trim()
    ? title.replace(/\s+/g, ' ').slice(0, 180) : '未命名会话',
  updated: Number.isFinite(milliseconds) ? Math.trunc(milliseconds) : 0,
  directory: typeof directoryPath === 'string' ? directory(directoryPath) : null });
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
  const root = process.env.CODEX_HOME || join(homedir(), '.codex');
  const dbName = scan(root, 0, (s) => /^state_\d+\.sqlite$/.test(s))
    .sort((a, b) => Number(basename(b).match(/\d+/)[0]) - Number(basename(a).match(/\d+/)[0]))[0];
  if (!dbName) return;
  const db = new DatabaseSync(dbName, { readOnly: true });
  try {
    const projectIndex = new Map();
    const hasProjects = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_roots'").get();
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map((row) => row.name));
    if (hasProjects) {
      for (const row of db.prepare('SELECT p.id, p.name, r.path FROM projects p JOIN project_roots r ON p.id = r.project_id ORDER BY r.position').all()) {
        const id = workspace('codex-desktop', row.path, row.id, row.name);
        if (id && !projectIndex.has(row.id)) projectIndex.set(row.id, id);
      }
    }
    try {
      const config = readJson(join(root, '.codex-global-state.json'));
      const known = [...workspaces.values()].filter((row) => row.engine === 'codex-desktop');
      for (const path of strings(config['electron-saved-workspace-roots'])) {
        if (!known.some((row) => row.directory.toLowerCase() === directory(path).toLowerCase())) workspace('codex-desktop', path);
      }
    } catch (error) { if (error.code !== 'ENOENT') errors.push('Codex 项目配置暂不可读'); }
    const expr = (name, fallback) => columns.has(name) ? name : fallback;
    const origin = expr('originator', "''");
    const project = expr('project_id', 'NULL');
    const updated = expr('updated_at_ms', 'NULL');
    const query = "SELECT id, title, cwd, source, rollout_path, " + origin + " AS origin, " + project +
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
      const group = desktop && projectIndex.has(row.project) ? projectIndex.get(row.project) : workspace(engine, row.cwd);
      add(engine, row.id, group, row.title, row.at, row.cwd);
    }
  } finally { db.close(); }
}
function claude() {
  const env = process.env;
  const desktopIds = new Set();
  for (const base of [env.LOCALAPPDATA, env.APPDATA].filter(Boolean)) {
    for (const app of ['Claude-3p', 'Claude', 'Claude-Data']) {
      for (const file of scan(join(base, app, 'claude-code-sessions'), 4, (s) => /^local_[A-Za-z0-9-]+\.json$/.test(s))) {
        try {
          const meta = readJson(file);
          if (uuid.test(meta.cliSessionId)) desktopIds.add(meta.cliSessionId.toLowerCase());
          if (meta.isArchived || meta.sessionId !== basename(file, '.json')) continue;
          const folder = meta.originCwd || meta.cwd;
          const key = typeof folder === 'string' && isAbsolute(folder) ? dirname(file) + '|' + folder.toLowerCase() : null;
          add('claude-desktop', meta.sessionId, workspace('claude-desktop', folder, key),
            meta.title, meta.lastActivityAt ?? meta.createdAt, meta.cwd);
        } catch { /* A concurrently replaced or malformed metadata file is omitted. */ }
      }
    }
  }
  const root = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  const files = scan(root, 1, (s) => s.endsWith('.jsonl') && uuid.test(basename(s, '.jsonl')))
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
    add('claude', id, workspace('claude', cwd), title, at, cwd);
  }
}
for (const [name, read] of [['Codex', codex], ['Claude', claude]]) {
  try { read(); } catch { errors.push(name + ' 的本地会话索引暂不可读'); }
}
for (const engine of ['opencode', 'devin']) {
  // Use the same vendor store reader as the packaged Worker.
  const file = new URL('./components/cli-bridge/adapters/' + engine + '/adapter.mjs', pathToFileURL(process.argv[1]));
  try {
    const adapter = (await import(file.href)).default;
    for (const row of await adapter.store.sessions({ limit: 300 })) {
      add(engine, row.id, workspace(engine, row.cwd), row.title, Date.parse(row.at), row.cwd);
    }
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') errors.push(engine + ' 的本地会话索引暂不可读');
  }
}
const deduped = new Map();
for (const row of sessions.sort((a, b) => b.updated - a.updated)) {
  const identity = row.engine + '|' + row.id;
  if (!deduped.has(identity)) deduped.set(identity, row);
}
console.log(JSON.stringify({ workspaces: [...workspaces.values()], sessions: [...deduped.values()], errors }));
