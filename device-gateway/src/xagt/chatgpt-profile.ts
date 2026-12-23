import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { CORE } from './selected.js';

export interface Profile {
  origin: string;
  token: string;
  tools: string[];
  readerId: string;
  expiresAt: string;
}

const windowsPath = (file: string) => /^[A-Za-z]:[\\/]/.test(file) && !file.startsWith('\\\\');

function absoluteProfilePath(file: string | undefined): string {
  if (file && windowsPath(file)) {
    const full = resolve(file);
    rejectReparse(full);
    return full;
  }
  if (file?.startsWith('/') && !file.startsWith('//')) {
    if (process.platform !== 'win32') return file;
    const full = resolve(file);
    rejectReparse(full);
    return full;
  }
  throw Error('profile');
}

function rejectReparse(file: string): void {
  if (process.platform !== 'win32') return;
  const stat = lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) throw Error('permissions');
  const canonical = realpathSync.native(file);
  if (canonical.toLowerCase() !== resolve(file).toLowerCase()) throw Error('permissions');
}

export function readProfile(id: string, file = process.env.LINK_PROFILE_FILE, draft = false): Profile {
  if (!/^[A-F0-9]{32}$/.test(id)) throw Error('profile');
  const path = absoluteProfilePath(file);
  const fd = openSync(
    path,
    constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW),
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > 4194304 ||
      (process.platform !== 'win32' &&
        (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))
    )
      throw Error('permissions');
    const prefix = 'XAGT_CHATGPT_' + id + '=';
    const lines = readFileSync(fd, 'utf8')
      .split(/\r?\n/)
      .filter((s) => s.startsWith(prefix));
    if (lines.length !== 1) throw Error('profile');
    const p: Profile = JSON.parse(Buffer.from(lines[0].slice(prefix.length), 'base64').toString());
    const allowed = [
      ...CORE,
      'xagt_read_history',
      'xagt_search_history',
      'xagt_list_materials',
      'xagt_read_material',
    ];
    if (
      !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(p.origin) ||
      !(draft ? /^xgd-[A-Za-z0-9_-]{32}$/ : /^xgr-[A-Za-z0-9_-]{32}$/).test(p.token) ||
      !/^xgrd-[a-f0-9-]{36}$/.test(p.readerId) ||
      !(Date.parse(p.expiresAt) > Date.now()) ||
      !Array.isArray(p.tools) ||
      (draft ? p.tools.join(',') !== 'xagt_propose_followup,xagt_followup_status'
        : !CORE.every((t) => p.tools.includes(t)) || !p.tools.every((t) => allowed.includes(t)))
    )
      throw Error('profile');
    return p;
  } finally {
    closeSync(fd);
  }
}
