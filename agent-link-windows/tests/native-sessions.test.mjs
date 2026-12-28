import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('Agent access reports the first readable client configuration and keeps its contents private', () => {
  const root = mkdtempSync(join(tmpdir(), 'link-agent-access-'));
  const first = join(root, 'Claude'), second = join(root, 'Claude-3p');
  const file = folder => join(folder, 'claude_desktop_config.json');
  mkdirSync(first); mkdirSync(second);
  const cli = join(root, 'config.toml');
  try {
    writeFileSync(file(first), '{');
    writeFileSync(file(second), '{"marker":"private-test-value"}');
    writeFileSync(cli, 'model="private-test-value"');
    const read = () => {
      const script = fileURLToPath(new URL('../src/AgentLink.App/NativeSessions.mjs', import.meta.url));
      const result = spawnSync(process.execPath, [script, '--agent-access'], { encoding: 'utf8',
        env: { ...process.env, USERPROFILE: root, HOME: root, CODEX_HOME: root, CLAUDE_CONFIG_DIR: root, APPDATA: root, LOCALAPPDATA: root } });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(!result.stdout.includes('private-test-value'));
      return JSON.parse(result.stdout).sources;
    };
    let sources = read();
    assert.equal(sources['claude-desktop'].path, file(second));
    assert.equal(sources.codex.path, cli);
    assert.equal(sources['codex-desktop'], undefined);
    writeFileSync(file(first), '{}');
    sources = read();
    assert.equal(sources['claude-desktop'].path, file(first));
  } finally {
    for (const path of [file(first), file(second), cli]) unlinkSync(path);
    rmdirSync(first); rmdirSync(second); rmdirSync(root);
  }
});

test('Claude CLI file timestamps serialize as integral milliseconds across a mixed catalog', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-link-sessions-'));
  const projects = join(root, 'projects');
  const directory = join(projects, 'fixture');
  mkdirSync(directory, { recursive: true });
  const fixtures = [
    ['12345678-1234-1234-1234-123456789abc', 1700000000.12375, 1700000000123],
    ['12345678-1234-1234-1234-123456789def', 1700000000.2005, 1700000000200],
  ];
  const paths = [];
  try {
    const codexId = '12345678-1234-1234-1234-1234567890ab';
    const databasePath = join(root, 'state_5.sqlite');
    const database = new DatabaseSync(databasePath);
    paths.push(databasePath);
    try {
      database.exec('CREATE TABLE threads (id TEXT, title TEXT, cwd TEXT, source TEXT, rollout_path TEXT, updated_at INTEGER, archived INTEGER)');
      database.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        codexId, 'Codex fixture', directory, 'cli', '', 1700000001, 0,
      );
    } finally {
      database.close();
    }
    for (const [id, seconds] of fixtures) {
      const path = join(directory, id + '.jsonl');
      writeFileSync(path, JSON.stringify({
        type: 'user', cwd: root, message: { content: 'Fixture session ' + id.slice(-3) },
      }) + '\n');
      paths.push(path);
      utimesSync(path, seconds, seconds);
      assert.ok(!Number.isInteger(statSync(path).mtimeMs), 'fixture must have a fractional millisecond timestamp');
    }
    const script = fileURLToPath(new URL('../src/AgentLink.App/NativeSessions.mjs', import.meta.url));
    const child = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { ...process.env, USERPROFILE: root, HOME: root, CODEX_HOME: root, CLAUDE_CONFIG_DIR: root, APPDATA: root, LOCALAPPDATA: root },
    });
    assert.equal(child.status, 0, child.stderr);
    const catalog = JSON.parse(child.stdout);
    const expected = [
      { engine: 'codex', id: codexId, updated: 1700000001000 },
      ...fixtures.slice().reverse().map(([id, , updated]) => ({ engine: 'claude', id, updated })),
    ];
    assert.deepEqual(catalog.errors, []);
    assert.equal(catalog.workspaces.length, 2);
    assert.deepEqual(catalog.sessions.map(({ engine, id, updated }) => ({ engine, id, updated })), expected);
  } finally {
    for (const path of paths) unlinkSync(path);
    rmdirSync(directory);
    rmdirSync(projects);
    rmdirSync(root);
  }
});

test('catalog keeps project paths and Agent sources distinct and hides generated attachment metadata', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-link-library-'));
  const databasePath = join(root, 'state_5.sqlite');
  const rootsPath = join(root, '.codex-global-state.json');
  const project = join(root, 'workspace', 'Product');
  const worktree = join(root, 'worktrees', 'Product');
  const draft = join(root, 'Documents', 'Codex', '2026-11-28', 'new-chat');
  const id = (value) => '12345678-1234-1234-1234-123456789a' + value;
  const envelope = '# Files mentioned by the user:\n## attachment.png: C:/fixture/private/attachment.png\n' +
    'Image attachment: true\n## My request:\n修复项目会话列表';
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`
      CREATE TABLE projects (id TEXT, name TEXT);
      CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
      CREATE TABLE threads (id TEXT, title TEXT, cwd TEXT, source TEXT, rollout_path TEXT, updated_at INTEGER,
        archived INTEGER, project_id TEXT, originator TEXT, name TEXT, first_user_message TEXT);
    `);
    db.prepare('INSERT INTO projects VALUES (?, ?)').run('known', 'Product');
    db.prepare('INSERT INTO project_roots VALUES (?, ?, ?)').run('known', 0, project);
    db.prepare('INSERT INTO project_roots VALUES (?, ?, ?)').run('known', 1, worktree);
    const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run(id('01'), envelope, project, 'app', '', 150, 0, null, 'codex desktop', '自定义标题', '');
    insert.run(id('02'), envelope, project + '/', 'app', '', 140, 0, null, 'codex desktop', '', '');
    insert.run(id('03'), '工作树', worktree, 'app', '', 130, 0, 'known', 'codex desktop', '', '');
    insert.run(id('04'), 'CLI 会话', project, 'cli', '', 120, 0, null, 'codex_cli_rs', '', '');
    insert.run(id('05'), '未关联的会话', draft, 'app', '', 110, 0, null, 'codex desktop', '', '');
    insert.run(id('06'), '# Files mentioned by the user: attachment is incomplete', project, 'app', '', 100, 0, null, 'codex desktop', '', envelope);
  } finally { db.close(); }
  try {
    writeFileSync(rootsPath, JSON.stringify({ 'electron-saved-workspace-roots': [project + '/', project, worktree] }));
    const script = fileURLToPath(new URL('../src/AgentLink.App/NativeSessions.mjs', import.meta.url));
    const child = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { ...process.env, USERPROFILE: root, HOME: root, CODEX_HOME: root, CLAUDE_CONFIG_DIR: root, APPDATA: root, LOCALAPPDATA: root },
    });
    assert.equal(child.status, 0, child.stderr);
    const catalog = JSON.parse(child.stdout);
    assert.deepEqual(catalog.errors, []);
    assert.equal(catalog.workspaces.length, 3);
    const [renamed, cleaned, branch, cli, unassigned, firstMessage] = catalog.sessions;
    assert.equal(renamed.title, '自定义标题');
    assert.equal(cleaned.title, '修复项目会话列表');
    assert.equal(firstMessage.title, cleaned.title);
    assert.equal(renamed.workspaceKey, cleaned.workspaceKey);
    assert.equal(renamed.workspaceKey, firstMessage.workspaceKey);
    assert.equal(catalog.workspaces.find((row) => row.key === branch.workspaceKey).directory, worktree);
    assert.notEqual(branch.workspaceKey, renamed.workspaceKey);
    assert.deepEqual(catalog.workspaces.filter(w => w.engine === 'codex-desktop' && w.phoneCandidate)
      .map(w => w.directory), [project]);
    assert.notEqual(cli.workspaceKey, renamed.workspaceKey);
    assert.equal(unassigned.workspaceKey, null);
    assert.equal(unassigned.directory, draft);
  } finally {
    unlinkSync(rootsPath);
    unlinkSync(databasePath);
    rmdirSync(root);
  }
});

test('Grok desktop metadata keeps local and independent sessions separate and skips archived entries', () => {
  const root = mkdtempSync(join(tmpdir(), 'link-grok-library-'));
  try {
    const ids = [1, 2, 3, 4].map(i => '12345678-1234-1234-1234-123456789ab' + i);
    for (const [i, id] of ids.entries()) {
      const folder = join(root, '.grok', 'agent-host-daemon', 'sessions', id);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'meta.json'), JSON.stringify({
        schemaVersion: 1, sessionId: i === 3 ? ids[0] : id, updatedAtMs: 100 - i,
        title: 'Local project', workspacePaths: i === 1 ? undefined : [root], isArchived: i === 2,
      }));
    }
    const script = fileURLToPath(new URL('../src/AgentLink.App/NativeSessions.mjs', import.meta.url));
    const env = { ...process.env, USERPROFILE: root, HOME: root, CODEX_HOME: root, CLAUDE_CONFIG_DIR: root,
      APPDATA: root, LOCALAPPDATA: root };
    const access = spawnSync(process.execPath, [script, '--agent-access'], { encoding: 'utf8', env });
    assert.equal(access.status, 0, access.stderr);
    const { sources } = JSON.parse(access.stdout);
    assert.ok(sources.grok.path.endsWith('meta.json'));
    assert.equal(sources['acp-grok-cli'], undefined);
    assert.equal(sources['acp-cursor'], undefined);
    assert.ok(!access.stdout.includes('Local project'));
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    const catalog = JSON.parse(result.stdout);
    assert.deepEqual(catalog.sessions.map(row => row.id), ids.slice(0, 2));
    assert.equal(catalog.workspaces.length, 1);
    assert.equal(catalog.workspaces[0].engine, 'grok');
    assert.equal(catalog.sessions[0].workspaceKey, catalog.workspaces[0].key);
    assert.equal(catalog.sessions[1].workspaceKey, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
