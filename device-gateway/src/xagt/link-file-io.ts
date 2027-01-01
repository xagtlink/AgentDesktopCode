import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, openSync, writeSync, linkSync } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, unlink, type FileHandle } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, normalize, parse, relative, resolve, sep } from 'node:path';
import { Zip, ZipDeflate } from 'fflate';
import { xfail } from './common.js';

export const blockSize = 256 * 1024;
export const maxSize = 2 ** 31 - 1;
export const defaultInbox = join(homedir(), 'Downloads', 'Xagt Link');
export const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
type Check = () => void;
type Info = NonNullable<Awaited<ReturnType<typeof lstat>>>;
export interface Selection {
  path?: string;
  fileRef?: string;
  materialRef?: string;
  exclude?: string[];
  expectedSha256?: string;
}
export interface Source extends Selection {
  mtime?: number;
  size?: number;
  material?: { name: string; bytes: Uint8Array };
}

const junk =
  /^(?:\.DS_Store|Thumbs\.db|desktop\.ini|__MACOSX|\._.*|\.Trash(?:es)?|\$RECYCLE\.BIN|System Volume Information|\.link-part-.*)$/i;
const credential =
  /^(?:\.env(?:[.-].*)?|env\.properties|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.gitcookies|\.claude\.json|keychains?|login data|cookies|\.bash_history|\.zsh_history|\.git-credential-store|query-mcp|id_(?:rsa|dsa|ecdsa|ed25519).*|.*\.(?:p12|pfx|pem|key|kdbx|jks|keystore|mobileprovision)|.*(?:credential|secret|password|token|auth)s?(?:\.(?:json|ya?ml|toml|txt|properties|ini|xml|db|sqlite|conf))?|\.gitconfig|\.link-snapshot-.*)$/i;
const dangerous = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)|[<>:"/\\|?*\x00-\x1f]|[. ]$/i;

export function filename(name: string) {
  if (!name || dangerous.test(name) || junk.test(name) || credential.test(name) || Buffer.byteLength(name) > 245)
    xfail('SCOPE_DENIED', '名称不安全或包含凭据。');
  return name;
}
function within(path: string, root: string) {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
}
function restricted(path: string, state: string) {
  const parts = path.slice(parse(path).root.length).split(sep);
  return (
    within(path, state) ||
    parts.some((p) => credential.test(p) || junk.test(p)) ||
    /(?:^|[\\/])(?:\.(?:codex|claude|cursor)[\\/](?:sessions|projects|credentials|auth|logs|history|globalStorage|User|state)|\.config[\\/](?:gcloud|gh|op)|\.git[\\/]credentials|Library[\\/](?:Keychains|Cookies)|AppData[\\/]Roaming[\\/]Microsoft[\\/]Protect)(?:[\\/]|$)/i.test(
      path,
    ) ||
    /^\/(?:etc|dev|sys|proc|boot|root|private\/etc)(?:\/|$)|^[a-z]:\\(?:Windows|ProgramData)(?:\\|$)/i.test(path)
  );
}
export function allowedPath(path: string, state: string) {
  if (
    !isAbsolute(path) ||
    /^[\\/]{2}|[\x00-\x1f]/.test(path) ||
    path
      .slice(parse(path).root.length)
      .split(/[\\/]/)
      .some((p) => p === '..' || (p && dangerous.test(p))) ||
    resolve(path) === parse(path).root ||
    resolve(path) === homedir() ||
    restricted(resolve(path), state)
  )
    xfail('SCOPE_DENIED', '请选择可访问的普通文件或具体目录。');
  return resolve(path);
}
async function checked(path: string) {
  let current = path;
  for (;;) {
    const s = await lstat(current);
    if (s.isSymbolicLink()) xfail('SCOPE_DENIED');
    if (dirname(current) === current) break;
    current = dirname(current);
  }
  if (normalize(await realpath(path)) !== normalize(path)) xfail('SCOPE_DENIED');
  return lstat(path);
}
function unchanged(a: Info, b: Info) {
  if (
    a.dev !== b.dev ||
    a.ino !== b.ino ||
    a.size !== b.size ||
    a.ctimeMs !== b.ctimeMs ||
    a.mtimeMs !== b.mtimeMs
  )
    xfail('MATERIAL_CHANGED', '打包期间来源发生变化，请重新选择。');
}
function tooLarge(): never {
  xfail('CONTENT_TOO_LARGE', '单件或目录原始内容须小于 2 GiB，目录最多 50000 项。');
}
function sensitive(bytes: Uint8Array) {
  return /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:https?|ssh):\/\/[^\s/]{1,200}:[^\s/]{1,200}@|(?:^|[\s"'])(?:[a-z0-9_]*_)?(?:api[_-]?key|access[_-]?token|password|client_secret|private_key|secret_key)["']?\s*[:=]\s*["']?[a-z0-9+/_=-]{8,}|(?:gh[pousr]_|github_pat_|sk-)[a-z0-9_-]{24,}/im.test(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1'),
  );
}
async function scan(handle: FileHandle, size: number, check: Check, emit?: (part: Buffer) => void) {
  let tail = Buffer.alloc(0);
  for (let offset = 0; offset < size; ) {
    check();
    const part = Buffer.allocUnsafe(Math.min(blockSize, size - offset));
    const { bytesRead } = await handle.read(part, 0, part.length, offset);
    if (!bytesRead) xfail('MATERIAL_CHANGED');
    const data = part.subarray(0, bytesRead);
    if (emit) emit(data);
    else {
      const window = Buffer.concat([tail, data]);
      if (sensitive(window)) return false;
      tail = window.subarray(-1024);
    }
    offset += bytesRead;
  }
  return true;
}
export const discard = async (path?: string) => {
  if (path) await unlink(path).catch(() => {});
};

// Keep a sealed, private source file so transport retries never re-open live content.
export async function snapshot(source: Source, state: string, check: Check) {
  const root = source.material ? undefined : allowedPath(source.path ?? '', state);
  const info = root ? await checked(root) : undefined;
  if (info && source.mtime !== undefined && (info.mtimeMs !== source.mtime || info.size !== source.size))
    xfail('MATERIAL_CHANGED');
  const directory = !!info?.isDirectory();
  if (!directory && source.exclude?.length) xfail('INVALID_REQUEST', '仅目录支持排除项。');
  const name = filename((root ? basename(root) : basename(source.material!.name)) + (directory ? '.zip' : ''));
  const cache = await realpath(tmpdir());
  if (root && directory && within(cache, root)) xfail('SCOPE_DENIED');
  const path = join(cache, '.link-snapshot-' + randomUUID());
  const fd = openSync(path, 'wx', 0o600);
  const filtered = { excluded: 0, credentials: 0, junk: 0, links: 0 };
  const hash = createHash('sha256');
  let size = 0,
    raw = 0,
    count = 0,
    entries = 0,
    sealed = false;
  const write = (bytes: Uint8Array) => {
    if ((size += bytes.length) > maxSize) tooLarge();
    hash.update(bytes);
    for (let pos = 0; pos < bytes.length; ) {
      const n = writeSync(fd, bytes, pos);
      if (!n) xfail('WRITE_FAILED');
      pos += n;
    }
  };
  try {
    const zip = directory
      ? new Zip((err, data) => {
          if (err) throw err;
          write(data);
        })
      : undefined;
    const visit = async (path: string, stat: Info, rel: string, depth: number) => {
      check();
      if (++entries > 50000 || depth > 96 || Buffer.byteLength(rel) > 4096) tooLarge();
      const entry = basename(root!) + (rel ? '/' + rel : '');
      if (stat.isDirectory()) {
        const folder = new ZipDeflate(entry + '/', { level: 0 });
        zip!.add(folder);
        folder.push(new Uint8Array(), true);
        for (const child of (await readdir(path)).sort()) {
          const loc = join(path, child),
            sub = rel ? rel + '/' + child : child;
          if (junk.test(child)) {
            filtered.junk++;
            continue;
          }
          if (restricted(loc, state)) {
            filtered.credentials++;
            continue;
          }
          if (source.exclude?.includes(sub)) {
            filtered.excluded++;
            continue;
          }
          if (dangerous.test(child)) xfail('INVALID_REQUEST', '目录含跨平台不安全的文件名。');
          const s = await lstat(loc);
          if (s.isSymbolicLink() || (!s.isFile() && !s.isDirectory())) {
            filtered.links++;
            continue;
          }
          await visit(loc, s, sub, depth + 1);
        }
        unchanged(stat, await lstat(path));
        return;
      }
      if (!stat.isFile()) xfail('SCOPE_DENIED');
      if ((raw += Number(stat.size)) > maxSize) tooLarge();
      if (normalize(await realpath(path)) !== normalize(path)) xfail('SCOPE_DENIED');
      const input = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        unchanged(stat, await input.stat());
        if (!(await scan(input, Number(stat.size), check))) {
          if (!zip) xfail('SCOPE_DENIED', '检测到敏感凭据，已阻止传输。');
          filtered.credentials++;
          return;
        }
        const file = zip ? new ZipDeflate(entry, { level: 1 }) : undefined;
        if (file) zip!.add(file);
        await scan(input, Number(stat.size), check, file ? (data) => file.push(data) : write);
        file?.push(new Uint8Array(), true);
        unchanged(stat, await input.stat());
        unchanged(stat, await lstat(path));
        count++;
      } finally {
        await input.close();
      }
    };
    if (source.material) {
      if (sensitive(source.material.bytes)) xfail('SCOPE_DENIED');
      write(source.material.bytes);
      count++;
    } else await visit(root!, info!, '', 0);
    zip?.end();
    check();
    const sha256 = hash.digest('hex');
    if (source.expectedSha256 && source.expectedSha256 !== sha256) xfail('MATERIAL_CHANGED');
    sealed = true;
    return { path, meta: { name, size, sha256, directory, count, filtered } };
  } finally {
    closeSync(fd);
    if (!sealed) await discard(path);
  }
}

export type Metadata = Awaited<ReturnType<typeof snapshot>>['meta'];
export async function readBlock(path: string, offset: number, size: number) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const part = Buffer.alloc(Math.min(blockSize, size - offset));
    if ((await file.read(part, 0, part.length, offset)).bytesRead !== part.length) xfail('MATERIAL_CHANGED');
    return { data: part.toString('base64'), sha256: digest(part) };
  } finally {
    await file.close();
  }
}

async function fileDigest(path: string, expected: number, check: Check) {
  const info = await lstat(path);
  if (!info.isFile() || info.size !== expected) return;
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    unchanged(info, await file.stat());
    const hash = createHash('sha256');
    await scan(file, expected, check, (data) => hash.update(data));
    unchanged(info, await lstat(path));
    return hash.digest('hex');
  } finally {
    await file.close();
  }
}

export async function inboxPart(directory: string, state: string) {
  const dir = allowedPath(directory, state);
  // Validate existing ancestors before creating anything under the selected root.
  let parent = parse(dir).root;
  for (const part of dir.slice(parent.length).split(sep)) {
    parent = join(parent, part);
    try {
      const s = await lstat(parent);
      if (!s.isDirectory()) xfail('INBOX_UNAVAILABLE');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      await mkdir(parent, { mode: 0o700 }).catch((e) => {
        if (e.code !== 'EEXIST') throw e;
      });
      if (!(await lstat(parent)).isDirectory()) xfail('INBOX_UNAVAILABLE');
    }
  }
  if (!(await checked(dir)).isDirectory()) xfail('INBOX_UNAVAILABLE');
  const path = join(dir, '.link-part-' + randomUUID());
  await (await open(path, 'wx', 0o600)).close();
  return path;
}
export async function appendBlock(path: string, offset: number, bytes: Buffer) {
  const f = await open(path, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await f.stat();
    if (!info.isFile() || info.size !== offset || info.nlink !== 1) xfail('MATERIAL_CHANGED');
    if ((await f.write(bytes, 0, bytes.length, offset)).bytesWritten !== bytes.length) xfail('WRITE_FAILED');
  } finally {
    await f.close();
  }
}
export async function publish(path: string, meta: Metadata, check: Check) {
  const dir = dirname(path),
    name = filename(meta.name),
    ext = extname(name);
  if ((await fileDigest(path, meta.size, check)) !== meta.sha256) xfail('MATERIAL_CHANGED');
  for (let i = 0; i < 1000; i++) {
    const savedPath = join(dir, i ? name.slice(0, name.length - ext.length) + ' (' + i + ')' + ext : name);
    await checked(dir);
    check();
    try {
      // No rename-overwrite window, including concurrent completions with identical names.
      linkSync(path, savedPath);
      return { savedPath, reused: false };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if ((await fileDigest(savedPath, meta.size, check)) === meta.sha256) return { savedPath, reused: true };
    }
  }
  xfail('NAME_CONFLICT');
}
