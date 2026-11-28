import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
      env: { ...process.env, CODEX_HOME: root, CLAUDE_CONFIG_DIR: root, APPDATA: root, LOCALAPPDATA: root },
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
