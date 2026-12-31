import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, normalize, parse } from 'node:path';
import { xfail } from './common.js';
import { issueRef } from './refs.js';
import type { GatewayStoreView } from '../context.js';

type Json = Record<string, unknown>;
const hidden =
  /^(?:\.env(?:\..*)?|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.config|\.git|\.docker|\.npmrc|\.netrc|\.pypirc|keychains|credentials?(?:\..*)?|.*\.(?:p12|pfx|pem|key|kdbx)|id_(?:rsa|ecdsa|ed25519).*|.*(?:secrets?|tokens?|passwords?|auth)\.(?:json|txt|properties)|env\.properties|\.DS_Store|Thumbs\.db)$/i;
function safePath(path: string): boolean {
  return (
    isAbsolute(path) &&
    !/[\0-\x1f]/.test(path) &&
    !path.startsWith('\\\\') &&
    !path
      .slice(parse(path).root.length)
      .split(/[\\/]/)
      .some((part) => part === '..' || hidden.test(part) || (process.platform === 'win32' && /[:. ]$|:/.test(part)))
  );
}

// Check every ancestor as well as the final entry. Never follow a symlink or junction.
async function inspect(path: string) {
  if (!safePath(path)) return;
  for (let p = normalize(path); ; p = dirname(p)) {
    const info = await lstat(p);
    if (info.isSymbolicLink()) return;
    if (dirname(p) === p) break;
  }
  if (normalize(await realpath(path)) !== normalize(path)) return;
  const info = await lstat(path);
  if (info.isFile() || info.isDirectory()) return info;
}

export async function filePage(
  store: GatewayStoreView,
  owner: string,
  args: Json,
  search: boolean,
  limit: number,
  start: number,
  next: (pos: number) => string,
) {
  const roots = ['Desktop', 'Documents', 'Downloads', 'Pictures'].map((name) => join(homedir(), name));
  const path = String(args.path ?? '');
  const query = String(args.query ?? '')
    .trim()
    .toLowerCase();
  const ext = String(args.extension ?? '')
    .toLowerCase()
    .replace(/^\./, '');
  if (search && !query && !ext) xfail('INVALID_REQUEST', '请给出文件名片段或扩展名。');
  if (path && (!safePath(path) || (search && normalize(path) === parse(path).root))) xfail('SCOPE_DENIED');
  if (path && !(await inspect(path).catch(() => undefined))?.isDirectory()) xfail('NOT_FOUND', '目录不可访问。');
  const items: Json[] = [];
  let partial = false,
    pos = 0;
  const stop = Date.now() + 2500;
  async function* walk(dir: string, depth: number): AsyncGenerator<string> {
    if (depth > 48) {
      partial = true;
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => {
      partial = true;
      return [];
    });
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (hidden.test(e.name) || e.isSymbolicLink()) continue;
      const file = join(dir, e.name);
      if (!safePath(file)) continue;
      yield file;
      if (search && e.isDirectory() && (await inspect(file).catch(() => undefined))?.isDirectory()) {
        yield* walk(file, depth + 1);
      }
    }
  }
  async function* candidates() {
    if (path) yield* walk(normalize(path), 0);
    else
      for (const root of roots) {
        if (!(await inspect(root).catch(() => undefined))?.isDirectory()) continue;
        if (search) yield* walk(root, 0);
        else yield root;
      }
  }
  let nextCursor;
  for await (const candidate of candidates()) {
    if (pos < start) {
      pos++;
      continue;
    }
    if (items.length === limit || pos - start >= 10000 || (pos > start && Date.now() > stop)) {
      nextCursor = next(pos);
      break;
    }
    pos++;
    const name = basename(candidate);
    if (!name.toLowerCase().includes(query) || (ext && extname(name).slice(1).toLowerCase() !== ext)) continue;
    const stat = await inspect(candidate).catch(() => undefined);
    if (!stat) {
      partial = true;
      continue;
    }
    if (
      (args.since && stat.mtimeMs < Date.parse(String(args.since))) ||
      (args.until && stat.mtimeMs > Date.parse(String(args.until)))
    )
      continue;
    items.push({
      name,
      path: candidate,
      type: stat.isDirectory() ? 'directory' : 'file',
      size: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      fileRef: issueRef(store, 'state', {
        owner,
        path: candidate,
        mtime: stat.mtimeMs,
        size: stat.size,
        kind: 'file',
      }),
    });
  }
  return { items, partial, nextCursor };
}
