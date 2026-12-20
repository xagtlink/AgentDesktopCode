import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { CORE } from './selected.js';

export interface Profile {
  origin: string;
  token: string;
  tools: string[];
  readerId: string;
  expiresAt: string;
}

export function readProfile(id: string, file = process.env.LINK_PROFILE_FILE, draft = false): Profile {
  if (!file?.startsWith('/') || !/^[A-F0-9]{32}$/.test(id)) throw Error('profile');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 4194304)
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
