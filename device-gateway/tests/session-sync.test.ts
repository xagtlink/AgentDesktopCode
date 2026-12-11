import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { expect, it } from 'vitest';
import { SessionSync } from '../src/session-sync';
import { gzipSync } from 'node:zlib';

type Json = Record<string, unknown>;

/** In-memory member API double — same shapes the FastAPI surface answers. */
function fakeMemberApi() {
  const blobs = new Map<string, Json>();
  const requests = new Map<string, Json>();
  const fetcher = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/daily/v1/member', '');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const reply = (status: number, value?: Json) =>
      new Response(value === undefined ? null : JSON.stringify(value), { status });
    let m: RegExpMatchArray | null;

    if (path === '/session-blobs' && method === 'GET') {
      return reply(200, { blobs: [...blobs.values()] });
    }
    if ((m = path.match(/^\/session-blobs\/([^/]+)$/)) && method === 'PUT') {
      const key = decodeURIComponent(m[1]);
      const prior = blobs.get(key);
      const version = (prior?.version as number | undefined) ?? 0;
      if (body.expectedVersion !== undefined && prior && body.expectedVersion !== version) {
        return reply(409, { code: 'CONFLICT' });
      }
      blobs.set(key, { blobKey: key, payload: body.payload, pinned: body.pinned ?? prior?.pinned ?? false, version: version + 1 });
      return reply(200, { blobKey: key, version: version + 1, pinned: body.pinned });
    }
    if ((m = path.match(/^\/session-blobs\/([^/]+)$/)) && method === 'GET') {
      const row = blobs.get(decodeURIComponent(m[1]));
      return row ? reply(200, row) : reply(404, { code: 'NOT_FOUND' });
    }
    if ((m = path.match(/^\/session-blobs\/([^/]+)\/pin$/)) && method === 'POST') {
      const row = blobs.get(decodeURIComponent(m[1]));
      if (!row) return reply(404, { code: 'NOT_FOUND' });
      row.pinned = body.pinned;
      return reply(200, { pinned: body.pinned });
    }
    if (path === '/session-sync/key-requests' && method === 'POST') {
      requests.set(body.requestKey, {
        requestKey: body.requestKey, agreementKey: body.agreementKey, state: 'pending',
      });
      return reply(201, { requestKey: body.requestKey, state: 'pending' });
    }
    if (path === '/session-sync/key-requests' && method === 'GET') {
      return reply(200, { requests: [...requests.values()].filter(r => r.state === 'pending') });
    }
    if ((m = path.match(/^\/session-sync\/key-requests\/([^/]+)$/)) && method === 'GET') {
      const row = requests.get(m[1]);
      if (!row) return reply(404, { code: 'NOT_FOUND' });
      if (row.state === 'granted') row.state = 'consumed';
      return reply(200, row);
    }
    if ((m = path.match(/^\/session-sync\/key-requests\/([^/]+)\/grant$/)) && method === 'PUT') {
      const row = requests.get(m[1]);
      if (!row) return reply(404, { code: 'NOT_FOUND' });
      row.state = 'granted'; row.envelope = body.envelope; row.signature = body.signature;
      return reply(200, row);
    }
    return reply(404, { code: 'NOT_FOUND' });
  };
  return { fetcher: fetcher as typeof fetch, blobs, requests };
}

function member() {
  return { current: () => ({ origin: 'https://member.test', bearer: 't', memberId: 'm1' }) };
}

function dir(): string {
  return mkdtempSync(join(tmpdir(), 'ssync-'));
}

function makeSync(opts: Partial<ConstructorParameters<typeof SessionSync>[0]>, fetcher: typeof fetch) {
  return new SessionSync({ member: member(), file: join(dir(), 'sync.json'), fetcher, ...opts });
}

it('flush uploads only changed sessions', async () => {
  const { fetcher, blobs } = fakeMemberApi();
  const stamps: Record<string, string> = { s1: 'v1', s2: 'v1' };
  const sync = makeSync({
    sessionsSource: async () => Object.entries(stamps).map(([id, stamp]) => ({ id, stamp })),
    envelopeBuilder: async id => ({ schemaVersion: 1, id, messages: [{ role: 'user', content: 'hi ' + id }] }),
  }, fetcher);

  // No key yet: first flush posts the key request only.
  expect(await sync.flush()).toEqual({ uploaded: 0, skipped: 0 });
  // Grant window expires instantly in test by faking the request age.
  (sync as any).state.pendingRequest.createdAt = Date.now() - 11 * 60_000;
  const first = await sync.flush();
  expect(first).toEqual({ uploaded: 2, skipped: 0 });
  expect(blobs.size).toBe(2);
  // Same stamps → nothing re-uploads.
  expect(await sync.flush()).toEqual({ uploaded: 0, skipped: 2 });
  // One changed → one upload, version bumps.
  stamps.s1 = 'v2';
  expect(await sync.flush()).toEqual({ uploaded: 1, skipped: 1 });
  expect(blobs.get('s1')!.version).toBe(2);
  expect(blobs.get('s2')!.version).toBe(1);
});

it('seal → upload → download roundtrips the envelope', async () => {
  const { fetcher } = fakeMemberApi();
  const sync = makeSync({}, fetcher);
  (sync as any).mintMsk();
  const envelope = { schemaVersion: 1, sessionTitle: 't', messages: [{ role: 'user', content: '你好世界' }] };
  await sync.upload('sess:one', envelope);
  const got = await sync.download('sess:one');
  expect(got!.envelope).toEqual(envelope);
});

it('key grant: grantor seals MSK, requester unwraps to the same key', async () => {
  const { fetcher } = fakeMemberApi();
  const grantorKey = generateKeyPairSync('ed25519').privateKey;
  const grantor = makeSync({ linkDevice: {
    id: 'dev-1',
    sign: (payload: Buffer) => edSign(null, payload, grantorKey).toString('base64'),
  } }, fetcher);
  (grantor as any).mintMsk();
  const requester = makeSync({}, fetcher);

  await requester.ensureKey();            // posts the request
  const [req] = await grantor.pendingKeyRequests();
  const granted = await grantor.grantKeyRequest(String(req.requestKey));
  expect(granted).toBeDefined();

  expect(await requester.ensureKey()).toBe(true);
  const inner = (requester as any).state;
  expect(inner.msk).toBe((grantor as any).state.msk);
  // Same MSK → requester can decrypt grantor's blobs.
  const env = { schemaVersion: 1, messages: [{ role: 'assistant', content: 'secret' }] };
  await grantor.upload('sess:shared', env);
  expect((await requester.download('sess:shared'))!.envelope).toEqual(env);
});

it('pin round-trips through the API and local state', async () => {
  const { fetcher } = fakeMemberApi();
  const sync = makeSync({}, fetcher);
  (sync as any).mintMsk();
  await sync.upload('sess:p', { schemaVersion: 1 });
  await sync.setPinned('sess:p', true);
  const row = (await sync.listBlobs())[0];
  expect(row.pinned).toBe(true);
  await sync.setPinned('sess:p', false);
  expect((await sync.listBlobs())[0].pinned).toBe(false);
});
