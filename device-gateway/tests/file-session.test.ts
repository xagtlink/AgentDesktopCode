import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { FileSession, type Dispatch } from '../src/file-session.js';

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const block = Buffer.alloc(262144, 42);
const digest = sha(block);
const base = '/personal/v1/local-tasks/store';
const read = base + '/tasks/t/files/f/chunks/' + digest;
const write = base + '/projects/p/material-uploads/upload';
const metadata = {sizeBytes: block.length, uploadKey: 'upload', sha256: digest, state: 'OPEN'};
function fixture(dispatch: Dispatch) {
  const sent: {kind: number; sid: number; pos: number; body: Buffer}[] = [];
  const close = vi.fn();
  const session = new FileSession(dispatch, (head, body) => {
    sent.push({kind: head[0], sid: head.readUInt32BE(4), pos: head.readUInt32BE(12), body});
  }, close);
  const frame = (kind: number, sid: number, seq: number, pos: number, data: Buffer | object) => {
    const h = Buffer.alloc(16);
    h[0] = kind;
    h.writeUInt32BE(sid, 4);
    h.writeUInt32BE(seq, 8);
    h.writeUInt32BE(pos, 12);
    session.receive(h, Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data)));
  };
  return {frame, close, session, sent};
}

describe('isolated file streams', () => {
  it('never dispatches other routes or changes grant on a reused socket', async () => {
    const dispatch = vi.fn<Dispatch>();
    const {frame, session, sent} = fixture(dispatch);
    try {
      frame(1, 1, 0, 0, {path: '/personal/v1/host', bearer: 'first'});
      frame(1, 2, 0, 0, {path: read, bearer: 'different'});
      expect(() => frame(1, 1, 0, 0, {path: read, bearer: 'first'})).toThrow();
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent.every(f => f.kind === 9)).toBe(true);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { session.stop(); }
  });

  it('reassembles upload chunks under the original key, stopping on a revoked grant', async () => {
    const dispatch = vi.fn<Dispatch>(async req => req.method === 'GET'
      ? {status: 200, body: {...metadata, nextOffset: 0}}
      : {status: 403, body: {code: 'DEVICE_SCOPE_DENIED'}});
    const {frame, session, sent} = fixture(dispatch);
    try {
      frame(2, 1, 0, 0, {path: write, bearer: 'first'});
      await vi.waitFor(() => expect(sent[0]?.kind).toBe(3));
      for (let i = 0; i < 4; i++) frame(4, 1, i + 1, i * 65536, block.subarray(0,65536));
      frame(6, 1, 5, block.length, {sha256: digest});
      await vi.waitFor(() => expect(sent[1]?.kind).toBe(9));
      expect(dispatch.mock.calls[1][0]).toMatchObject({
        method: 'PUT', path: write + '/chunks/0', accessToken: 'first', idempotencyKey: 'upload-chunk-0',
        body: {chunkDigest: digest, requestKey: 'upload-chunk-0'},
      });
      expect(JSON.parse(sent[1].body.toString()).status).toBe(403);
      expect(sent.map(f => f.kind)).toEqual([3, 9]);
    } finally { session.stop(); }
  });

  it('a cancelled stream does not receive late bytes or end the other stream', async () => {
    const {frame, session, sent} = fixture(async () => ({
      status: 200, body: {offset: 0, sizeBytes: block.length, bytes: block.toString('base64'),
        chunkSHA256: digest, sha256: digest},
    }));
    try {
      for (const sid of [1,2]) frame(1, sid, 0, 0, {path: read, bearer: 'first'});
      frame(8, 1, 1, 0, {});
      await vi.waitFor(() => expect(sent.at(-1)?.kind).toBe(6));
      expect(sent.every(f => f.sid === 2)).toBe(true);
      expect(Buffer.concat(sent.filter(f => f.kind === 4).map(f => f.body)).equals(block)).toBe(true);
      frame(7, 2, 1, block.length, {sha256:digest});
    } finally { session.stop(); }
  });

  it('releases the idle connection after the last cancellation', () => {
    vi.useFakeTimers();
    const {frame, close, session} = fixture(() => new Promise(() => {}));
    try {
      session.start();
      vi.advanceTimersByTime(29000);
      frame(1, 1, 0, 0, {path: read, bearer: 'first'});
      vi.advanceTimersByTime(2000);
      frame(8, 1, 1, 0, {});
      vi.advanceTimersByTime(29999);
      expect(close).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(close).toHaveBeenCalledOnce();
    } finally { session.stop(); vi.useRealTimers(); }
  });
});
