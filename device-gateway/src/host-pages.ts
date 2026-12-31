import { fail, hashBytes } from './protocol.js';
import type { JsonObject } from './context.js';

// Leave room for host metadata and base64 within the smallest (256 KiB)
// client budget. Recompute from the authenticated view on every page.
const CHUNK = 128 * 1024;
const MAX_TOTAL = 32 * 1024 * 1024;
const ARRAYS = ['launchScopes', 'resources', 'sessions', 'localScheduleTargets',
  'phoneDefaultTargets', 'phoneDefaultProjectIds'];
const BINDING = ['personalHostId', 'storeId', 'deviceGrantId', 'grantRevision', 'bootId'];

export function hostPage(view: JsonObject, query: Map<string, string>): JsonObject {
  const raw = query.get('scopePage') ?? '';
  const expected = query.get('scopeVersion');
  if (!/^(0|[1-9][0-9]{0,7})$/.test(raw)) fail('INVALID_REQUEST', 400);
  const offset = Number(raw);
  if (offset % CHUNK || (offset === 0 ? expected !== undefined : !/^[0-9a-f]{64}$/.test(expected ?? '')))
    fail('INVALID_REQUEST', 400);
  if (!offset && Buffer.byteLength(JSON.stringify(view)) <= 192 * 1024) return view;
  const summary: JsonObject = offset ? {} : { ...view };
  const data: JsonObject = {};
  for (const key of BINDING) data[key] = view[key];
  for (const key of ARRAYS) {
    data[key] = view[key];
    delete summary[key];
  }
  const bytes = Buffer.from(JSON.stringify(data));
  const version = hashBytes(bytes);
  if (offset && expected !== version) fail('GRANT_REVISION_CHANGED', 409);
  if (offset >= bytes.length) fail('INVALID_REQUEST', 400);
  if (bytes.length > MAX_TOTAL || Buffer.byteLength(JSON.stringify(summary)) > 64 * 1024)
    fail('RESPONSE_TOO_LARGE', 413);
  return { ...summary, scopePage: { offset, version, total: bytes.length,
    chunk: bytes.subarray(offset, offset + CHUNK).toString('base64') } };
}
