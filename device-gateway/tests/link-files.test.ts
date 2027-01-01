import { it, expect, afterEach } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import type { GatewayStoreView } from '../src/context.js';
import type { MemberCluster } from '../src/member-cluster.js';
import type { QueryTransport } from '../src/xagt/query-transport.js';
import { LinkFiles } from '../src/xagt/link-files.js';
import { digest, discard, inboxPart, snapshot } from '../src/xagt/link-file-io.js';
import { SourceReader } from '../src/xagt/source-reader.js';
import type { LocalTransportLike } from '../src/local-tasks.js';

const roots: string[] = [];
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'link-files-')));
  roots.push(root);
  const inbox = join(root, 'inbox'),
    state = join(root, 'state');
  const files = new LinkFiles(
    { get: () => undefined, put: () => {} } as unknown as GatewayStoreView,
    { delegationIdentity: () => 'owner' } as MemberCluster,
    {} as QueryTransport,
    state,
    () => inbox,
    async () => {
      throw Error('unexpected material');
    },
  );
  const transferId = randomUUID();
  const call = (args: object, caller = 'first') =>
    files.peer({ protocol: 'link-files/1', transferId, ...args }, caller);
  return { root, state, inbox, call, files };
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { force: true, recursive: true });
});
const data = Buffer.from('version1');
const meta = {
  name: 'sample.txt',
  size: data.length,
  sha256: digest(data),
  directory: false,
  count: 1,
  filtered: { excluded: 0, junk: 0, credentials: 0, links: 0 },
};
const part = { op: 'append', offset: 0, data: data.toString('base64'), sha256: digest(data) };

it('rejects path injection, another peer, corruption and incomplete files, then releases partial data', async () => {
  const { inbox, call, files } = fixture();
  try {
    for (const name of ['../outside', 'C:\\file', 'CON.txt', 'a:b', '.env', 'trailing.']) {
      await expect(call({ op: 'offer', meta: { ...meta, name } })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    }
    await expect(call({ op: 'offer', meta, destination: 'elsewhere' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    await call({ op: 'offer', meta });
    await expect(call(part, 'second')).rejects.toMatchObject({ code: 'TRANSFER_EXPIRED' });
    await expect(call({ ...part, sha256: '0'.repeat(64) })).rejects.toMatchObject({ code: 'MATERIAL_CHANGED' });
    await expect(call({ op: 'finish' })).rejects.toMatchObject({ code: 'OFFSET_MISMATCH' });
    const changed = Buffer.from('version2');
    await call({ ...part, sha256: digest(changed), data: changed.toString('base64') });
    await expect(call({ op: 'finish' })).rejects.toMatchObject({ code: 'MATERIAL_CHANGED' });
    await call({ op: 'release' });
    await expect.poll(() => readdirSync(inbox)).toEqual([]);
  } finally {
    files.clear();
  }
});

it('checks whole-file hashes and replays acknowledgements without replacing existing files', async () => {
  const { inbox, call, files } = fixture();
  try {
    mkdirSync(inbox);
    writeFileSync(join(inbox, meta.name), 'existing');
    await call({ op: 'offer', meta });
    expect(await call(part)).toEqual({ offset: data.length });
    expect(await call(part)).toEqual({ offset: data.length });
    const receipt = await call({ op: 'finish' });
    expect(receipt.savedPath).toEqual(join(inbox, 'sample (1).txt'));
    expect(await call({ op: 'finish' })).toEqual(receipt);
    expect(readFileSync(join(inbox, meta.name), 'utf8')).toBe('existing');
    expect(readFileSync(String(receipt.savedPath))).toEqual(data);
  } finally {
    files.clear();
  }
});

it('keeps the original snapshot after the source changes and denies private paths', async () => {
  const { root, state } = fixture(),
    file = join(root, 'ok.txt');
  mkdirSync(state);
  writeFileSync(file, data);
  const result = await snapshot({ path: file }, state, () => {});
  try {
    writeFileSync(file, 'version2');
    expect(readFileSync(result.path)).toEqual(data);
    for (const path of [state, join(root, '.env'), join(root, 'nested', '..', 'test') + '/../.ssh']) {
      await expect(snapshot({ path }, state, () => {})).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    }
    await expect(snapshot({ path: file, expectedSha256: meta.sha256 }, state, () => {})).rejects.toMatchObject({
      code: 'MATERIAL_CHANGED',
    });
    if (process.platform !== 'win32') {
      const link = join(root, 'alias');
      symlinkSync(state, link);
      await expect(inboxPart(join(link, 'new'), state)).rejects.toMatchObject({ code: 'INBOX_UNAVAILABLE' });
      expect(readdirSync(state)).toEqual([]);
    }
  } finally {
    await discard(result.path);
  }
});

const bridge = join(
  process.env.WORKERS_ROOT ?? join(import.meta.dirname, '../../../AgentWorkersCode'),
  'cli-bridge/adapters/session-handoff.mjs',
);
it.skipIf(!existsSync(bridge) && !process.env.WORKERS_ROOT)(
  'reads a binary attachment using the neighboring bridge contract',
  async () => {
    const { queryMaterials, materialRequest } = await import(/* @vite-ignore */ pathToFileURL(bridge).href);
    const bytes = Buffer.alloc(270223, 0xab);
    const row = {
      role: 'user',
      text: 'item',
      parts: [{ name: 'attachment.png', copy: true, data: bytes.toString('base64') }],
    };
    const fail = (code: string) => {
      throw Error(code);
    };
    const reader = new SourceReader({
      raw: async (_id: string, method: string, path: string) => {
        expect(method).toBe('GET');
        const params = new URLSearchParams(path.split('?')[1]);
        const { offset, chunk } = materialRequest(params, fail);
        const materials = queryMaterials(
          { rows: [row], tasks: [], deliveries: [], uploads: {} },
          [row],
          offset,
          chunk,
          fail,
        );
        return { status: 200, data: { items: [], materials } };
      },
    } as unknown as LocalTransportLike);
    const list = await reader.sessionMaterials('c', 'b', 'demo', 'codex', 0, Date.now() + 1000);
    expect(list.items[0].sha256).toBe(digest(bytes));
    const output = await reader.sessionAttachment(
      { c: 'c', b: 'b', s: 'demo', e: 'codex' },
      0,
      digest(bytes),
      () => {},
    );
    expect(output.name).toBe('attachment.png');
    expect(bytes.equals(output.bytes)).toBe(true);
  },
);
