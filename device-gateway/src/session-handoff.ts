import { createHash } from 'node:crypto';
import { exact, fail, hashBytes, id, isRecord, text } from './protocol.js';
import type { LocalResult } from './local-tasks.js';

type Json = Record<string, unknown>;
type Transfer = (
  method: string,
  path: string,
  body: Json | null,
  key: string | null,
  query: string | null,
) => Promise<LocalResult>;

// Both ends are local. Keep all material bytes on the computer. Use the same
// scoped history and upload routes as a remote handoff, including their grants,
// revision checks, immutable snapshot and target-bound, sealed upload.
export async function localHandoff(
  root: string,
  path: string,
  body: Json,
  key: string,
  transfer: Transfer,
): Promise<LocalResult> {
  const args = exact(body, 'requestKey', 'uploadKey', 'target', 'localSession');
  const upload = text(args, 'uploadKey');
  if (key !== upload + '-begin' || args.requestKey !== key || !isRecord(args.localSession))
    fail('INVALID_REQUEST', 400);
  const src = exact(
    args.localSession,
    'backendStoreId',
    'sessionId',
    'engine',
    'projectId',
    'count',
    'online',
  );
  const backend = text(src, 'backendStoreId'),
    session = text(src, 'sessionId');
  id(backend);
  id(session);
  const query = new URLSearchParams({
    engine: text(src, 'engine'),
    handoffFiles: '1',
    handoffFormat: 'md',
    handoffCount: text(src, 'count'),
  });
  if (src.projectId !== undefined) query.set('projectId', text(src, 'projectId'));
  if (src.online === true) query.set('handoffOnline', '1');
  else if (src.online !== false) fail('INVALID_REQUEST', 400);
  const source = root + '/' + backend + '/history/sessions/' + session;
  const write = async (suffix: string, tail: string, fields: Json, next: number) => {
    const requestKey = upload + suffix;
    const res = await transfer(
      tail.startsWith('/chunks/') ? 'PUT' : 'POST',
      tail ? path + '/' + upload + tail : path,
      { requestKey, ...fields },
      requestKey,
      null,
    );
    if (
      !isRecord(res.body) ||
      res.body.nextOffset !== next ||
      res.body.sha256 !== digest ||
      res.body.uploadKey !== upload ||
      res.body.sizeBytes !== size
    )
      fail('MATERIAL_UPLOAD_CHANGED', 409);
    return res.body;
  };
  let digest = '',
    size = 0,
    offset = 0,
    origin: unknown,
    missing: unknown;
  const hash = createHash('sha256');
  for (let i = 0; i < 160; i++) {
    if (i) {
      query.set('handoffRef', digest);
      query.set('handoffIndex', String(i));
    }
    const res = await transfer('GET', source, null, null, query.toString());
    if (!isRecord(res.body) || !isRecord(res.body.handoff)) fail('LOCAL_SOURCE_UPGRADE_REQUIRED', 409);
    const part = res.body.handoff;
    if (!i) {
      digest = text(part, 'sha256');
      size = Number(part.sizeBytes);
      origin = part.origin;
      missing = part.missing;
      await write(
        '-begin',
        '',
        {
          uploadKey: upload,
          target: args.target,
          name: 'session.zip',
          mediaType: 'application/vnd.xagt.session+zip',
          sizeBytes: size,
          sha256: digest,
        },
        0,
      );
    }
    // A full binary page is larger than a protocol text field.
    const dataBase64 = part.dataBase64;
    const expected = Math.min(131072, size - offset);
    if (typeof dataBase64 !== 'string' || dataBase64.length !== 4 * Math.ceil(expected / 3))
      fail('MATERIAL_UPLOAD_CHANGED', 409);
    const bytes = Buffer.from(dataBase64, 'base64');
    if (
      part.index !== i ||
      part.sha256 !== digest ||
      part.sizeBytes !== size ||
      bytes.length !== expected ||
      bytes.toString('base64') !== dataBase64
    )
      fail('MATERIAL_UPLOAD_CHANGED', 409);
    hash.update(bytes);
    await write(
      '-chunk-' + offset,
      '/chunks/' + offset,
      { dataBase64, chunkDigest: hashBytes(bytes) },
      offset + bytes.length,
    );
    offset += bytes.length;
    if (offset === size) {
      if (hash.digest('hex') !== digest) fail('MATERIAL_UPLOAD_CHANGED', 409);
      const sealed = await write('-seal', '/seal', { sha256: digest }, size);
      if (sealed.handoffReady !== true) fail('LOCAL_SOURCE_UPGRADE_REQUIRED', 409);
      return { status: 200, body: { ...sealed, origin, missing } };
    }
  }
  fail('MATERIAL_TOO_LARGE', 413);
}
