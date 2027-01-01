import { expect, it } from 'vitest';
import { localHandoff } from '../src/session-handoff.js';
import { hashBytes } from '../src/protocol.js';

it('relays a full binary chunk and its final fragment without the text-field limit', async () => {
  const bytes = Buffer.alloc(131072 + 3073, 0xfb);
  const sha256 = hashBytes(bytes);
  const chunks: Buffer[] = [];
  const key = 'upload-begin';
  const result = await localHandoff('/root', '/uploads', {
    requestKey: key, uploadKey: 'upload', target: { projectId: 'p', engineId: 'target' },
    localSession: { backendStoreId: 'store', sessionId: 'session', engine: 'source', count: 'all', online: false },
  }, key, async (method, path, data, _, query) => {
    const meta = { sizeBytes: bytes.length, sha256 };
    if (method === 'GET') {
      const index = Number(new URLSearchParams(query!).get('handoffIndex'));
      const part = bytes.subarray(index * 131072, (index + 1) * 131072);
      return { status: 200, body: { handoff: { ...meta, index, dataBase64: part.toString('base64') } } };
    }
    if (method === 'PUT') {
      expect(path).toBe('/uploads/upload/chunks/' + Buffer.concat(chunks).length);
      chunks.push(Buffer.from(String(data!.dataBase64), 'base64'));
    }
    return { status: 200, body: { ...meta, uploadKey: 'upload', nextOffset: Buffer.concat(chunks).length,
      handoffReady: path.endsWith('/seal') } };
  });
  expect(result.status).toBe(200);
  expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
});
