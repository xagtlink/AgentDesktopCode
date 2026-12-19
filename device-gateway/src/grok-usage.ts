import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { isRecord } from './protocol.js';
import type { UsageReport, UsageReportEntry, UsageWindow } from './usage.js';

const run = promisify(execFile);
const timeout = 9_000;
export type GrokProbe = (args: readonly string[]) => Promise<unknown>;

async function executable(home: string, env: Record<string, string | undefined>): Promise<string | undefined> {
  const name = process.platform === 'win32' ? 'grok.exe' : 'grok';
  for (const directory of [join(home, '.local', 'bin'), ...(env.PATH ?? env.Path ?? '').split(delimiter)]) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* try next */ }
  }
}

function desktopEmail(home: string, env: Record<string, string | undefined>): string | undefined {
  const root = process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : process.platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME ?? join(home, '.config');
  if (!root || !existsSync(join(home, '.grok', 'build-desktop'))) return;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(root, 'Cursor', 'User', 'globalStorage', 'state.vscdb'), { readOnly: true });
    const row = db.prepare('SELECT value FROM ItemTable WHERE key=?').get('cursorAuth/cachedEmail');
    const value = row?.value;
    if (typeof value !== 'string') return;
    let email: unknown = value;
    try { email = JSON.parse(value); } catch { /* plain text */ }
    return typeof email === 'string' && /^[^\s@]+@[^\s@]+$/.test(email) ? email.toLowerCase() : undefined;
  } catch { return undefined; } finally { db?.close(); }
}

export function grokQuotaReport(value: unknown): UsageReport {
  if (!isRecord(value) || value.status !== 'ok' || typeof value.usedPercent !== 'number' ||
      !Number.isFinite(value.usedPercent) || value.usedPercent < 0 ||
      typeof value.resetsAt !== 'string' || !Number.isFinite(Date.parse(value.resetsAt))) {
    return { status: 'error', error: 'GROK_USAGE_UNAVAILABLE' };
  }
  const used = Math.min(100, value.usedPercent);
  const period = typeof value.period === 'string' ? value.period : 'plan';
  const window: UsageWindow = { id: period, label: period === 'weekly' ? 'Weekly' : period === 'daily' ? 'Daily' : 'Plan',
    summary: true, usedPct: used, remainingPct: 100 - used, resetsAt: new Date(value.resetsAt).toISOString(),
    tone: used > 90 ? 'danger' : used >= 70 ? 'warning' : 'ok' };
  return { status: 'available', ...(typeof value.plan === 'string' ? { planLabel: value.plan.slice(0, 80) } : {}), windows: [window] };
}

/** Read the vendor's own CLI quota. Desktop shares that account only when
 * the desktop login identity and CLI's authenticated identity agree. Never
 * report the CLI's plan for an unrelated desktop login. */
export async function grokUsage(home: string, env: Record<string, string | undefined>, fetchedAt: string,
                                probe?: GrokProbe, readDesktopEmail = desktopEmail): Promise<UsageReportEntry[]> {
  const desktop = readDesktopEmail(home, env);
  const binary = probe ? undefined : await executable(home, env);
  if (!probe && !binary && !desktop) return [];
  const safeEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    ['HOME','USER','LOGNAME','PATH','Path','LANG','LC_ALL','TMPDIR','TEMP','TMP','APPDATA','LOCALAPPDATA','USERPROFILE','SystemRoot','ComSpec','GROK_HOME','CURSOR_CONFIG_DIR','XDG_CONFIG_HOME','XDG_DATA_HOME'].includes(key)));
  const invoke: GrokProbe = probe ?? (async args => {
    if (!binary) throw new Error('GROK_NOT_INSTALLED');
    const { stdout } = await run(binary, [...args], { timeout: args[0] === 'whoami' ? 3_000 : timeout, maxBuffer: 128 * 1024, env: safeEnv, windowsHide: true });
    return JSON.parse(stdout);
  });
  let email: string | undefined;
  let report: UsageReport = { status: 'error', error: 'GROK_USAGE_UNAVAILABLE' };
  if (binary || probe) {
    try {
      const identity = await invoke(['whoami', '--format', 'json']);
      if (isRecord(identity) && identity.isAuthenticated === true && isRecord(identity.userInfo) && typeof identity.userInfo.email === 'string') {
        email = identity.userInfo.email.toLowerCase();
        report = grokQuotaReport(await invoke(['usage', '--json']));
      } else { report = { status: 'unavailable', problem: { kind: 'no_quota', detail: 'GROK_LOGIN_REQUIRED' } }; }
    } catch { /* no raw output, errors can include account credentials */ }
  }
  const result: UsageReportEntry[] = [];
  if (probe || binary) result.push(entry('acp-grok-cli', 'Grok Build CLI', report));
  if (desktop) result.push(entry('grok', 'Grok Build Desktop', desktop === email ? report :
    { status: 'unavailable', problem: { kind: 'no_quota', detail: 'GROK_DESKTOP_ACCOUNT_UNVERIFIED' } }));
  return result;

  function entry(sourceId: string, sourceLabel: string, report: UsageReport): UsageReportEntry {
    return { id: sourceId, sourceId, sourceLabel, icon: 'grok', account: {}, fetchedAt, report,
      ...(report.status === 'available' ? { successfulAt: fetchedAt } : {}) };
  }
}
