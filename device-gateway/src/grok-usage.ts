import { execFile } from 'node:child_process';
import { access, lstat, readFile } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { connect as connectHttp2 } from 'node:http2';
import { createConnection } from 'node:net';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { isRecord } from './protocol.js';
import type { UsageReport, UsageReportEntry, UsageWindow } from './usage.js';

const run = promisify(execFile);
const timeout = 9_000;
export type GrokProbe = (args: readonly string[]) => Promise<unknown>;
export type GrokDesktopProbe = () => Promise<unknown>;

async function executable(home: string, env: Record<string, string | undefined>): Promise<string | undefined> {
  const name = process.platform === 'win32' ? 'grok.exe' : 'grok';
  for (const directory of [join(home, '.local', 'bin'), ...(env.PATH ?? env.Path ?? '').split(delimiter)]) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* try next */ }
  }
}

function desktopClientFile(home: string, env: Record<string, string | undefined>): string | undefined {
  const root = process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : process.platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME ?? join(home, '.config');
  return root && join(root, 'Cursor', 'molten', 'client-instance-id');
}

/** The installed Desktop owns this stable client id and its authenticated
 * daemon. Read only; no login, auth update, registration or daemon startup. */
export async function grokDesktopUsage(home: string, clientFile: string): Promise<unknown> {
  const clientInstanceId = (await readFile(clientFile, 'utf8')).trim();
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(clientInstanceId)) throw new Error('GROK_DESKTOP_CLIENT_INVALID');
  const root = join(home, '.grok', 'agent-host-daemon');
  let socket = join(root, 'daemon.sock');
  if (process.platform === 'win32') {
    const info = JSON.parse(await readFile(join(root, 'daemon.json'), 'utf8'));
    if (!Number.isSafeInteger(info.pid) || info.pid <= 0) throw new Error('GROK_DESKTOP_DAEMON_UNAVAILABLE');
    // Select the vendor daemon's own --listen endpoint. Do not enumerate other
    // users' pipes or return the full process command line.
    const query = [
      "$p=Get-CimInstance Win32_Process -Filter 'ProcessId=" + info.pid + "'",
      String.raw`if ($p.ExecutablePath -like '*\resources\app\resources\helpers\node.exe' -and $p.CommandLine -match '--listen[ =]"?(?:unix://)?(\\\\\.\\pipe\\grok-build-desktop-[a-z0-9_.-]+)') { $Matches[1] }`,
    ].join('; ');
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', query],
      { windowsHide: true, timeout: 4000, maxBuffer: 2048 });
    socket = stdout.trim();
    if (!/^\\\\\.\\pipe\\grok-build-desktop-[a-z0-9_.-]+$/i.test(socket)) throw new Error('GROK_DESKTOP_DAEMON_UNAVAILABLE');
  } else {
    const stat = await lstat(socket);
    if (!stat.isSocket() || (process.getuid && stat.uid !== process.getuid())) throw new Error('GROK_DESKTOP_DAEMON_UNAVAILABLE');
  }
  const client = connectHttp2('http://localhost', { createConnection: () => createConnection(socket) });
  client.on('error', () => {});
  // An absolute deadline also covers connecting and a peer that dribbles bytes.
  const timer = setTimeout(() => client.destroy(new Error('GROK_DESKTOP_TIMEOUT')), timeout);
  try {
    const stream = client.request({ ':method': 'POST', ':path': '/agent.v1.AgentHostService/GetAccountUsage',
      'content-type': 'application/json', 'connect-protocol-version': '1' });
    let status: number | undefined;
    stream.on('response', headers => { status = headers[':status']; });
    stream.end(JSON.stringify({ clientInstanceId, maxAgeMs: 0, clientType: 'desktop' }));
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > 128 * 1024) throw new Error('GROK_DESKTOP_RESPONSE_TOO_LARGE');
      chunks.push(Buffer.from(chunk));
    }
    if (status !== 200) throw new Error('GROK_DESKTOP_USAGE_UNAVAILABLE');
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { clearTimeout(timer); client.destroy(); }
}

export function grokQuotaReport(value: unknown): UsageReport {
  if (!isRecord(value) || value.status !== 'ok' || typeof value.usedPercent !== 'number' ||
      !Number.isFinite(value.usedPercent) || value.usedPercent < 0 ||
      typeof value.resetsAt !== 'string' || !Number.isFinite(Date.parse(value.resetsAt))) {
    return { status: 'error', error: 'GROK_USAGE_UNAVAILABLE' };
  }
  const used = Math.min(100, value.usedPercent);
  const period = typeof value.period === 'string' ? value.period : 'plan';
  const window: UsageWindow = { id: period, label: period === 'weekly' ? 'Weekly' : period === 'daily' ? 'Daily' : period === 'monthly' ? 'Monthly' : 'Plan',
    summary: true, usedPct: used, remainingPct: 100 - used, resetsAt: new Date(value.resetsAt).toISOString(),
    tone: used > 90 ? 'danger' : used >= 70 ? 'warning' : 'ok' };
  return { status: 'available', ...(typeof value.plan === 'string' ? { planLabel: value.plan.slice(0, 80) } : {}), windows: [window] };
}

export function grokDesktopQuotaReport(value: unknown): UsageReport {
  if (!isRecord(value) || value.failure !== undefined || !isRecord(value.summary)) {
    return { status: 'unavailable', problem: { kind: 'no_quota', detail: 'GROK_DESKTOP_USAGE_UNAVAILABLE' } };
  }
  const summary = value.summary;
  if (summary.kind !== 'KIND_PLAN_USAGE' || !isRecord(summary.included)) {
    return { status: 'unavailable', problem: { kind: 'no_quota', detail: 'GROK_DESKTOP_NO_PERSONAL_QUOTA' } };
  }
  const included = summary.included;
  const period = included.period === 'PERIOD_WEEKLY' ? 'weekly' : included.period === 'PERIOD_MONTHLY' ? 'monthly' : undefined;
  const reset = typeof included.resetsAtMs === 'string' && /^\d+$/.test(included.resetsAtMs) ? Number(included.resetsAtMs) : NaN;
  if (!period || !Number.isSafeInteger(reset) || reset <= 0 || !Number.isFinite(new Date(reset).getTime())) {
    return { status: 'error', error: 'GROK_DESKTOP_USAGE_INVALID' };
  }
  return grokQuotaReport({ status: 'ok', plan: summary.planName, period, usedPercent: included.usedPercent, resetsAt: new Date(reset).toISOString() });
}

/** Independent authenticated reads; never copy either product's report into the other. */
export async function grokUsage(home: string, env: Record<string, string | undefined>, fetchedAt: string,
                                probe?: GrokProbe, desktopProbe?: GrokDesktopProbe): Promise<UsageReportEntry[]> {
  const desktopFile = desktopClientFile(home, env);
  const hasDesktop = desktopProbe || (desktopFile && existsSync(desktopFile));
  const binary = probe ? undefined : await executable(home, env);
  const safeEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    ['HOME','USER','LOGNAME','PATH','Path','LANG','LC_ALL','TMPDIR','TEMP','TMP','APPDATA','LOCALAPPDATA','USERPROFILE','SystemRoot','ComSpec','GROK_HOME','CURSOR_CONFIG_DIR','XDG_CONFIG_HOME','XDG_DATA_HOME'].includes(key)));
  const invoke: GrokProbe = probe ?? (async args => {
    if (!binary) throw new Error('GROK_NOT_INSTALLED');
    const { stdout } = await run(binary, [...args], { timeout: args[0] === 'whoami' ? 3_000 : timeout, maxBuffer: 128 * 1024, env: safeEnv, windowsHide: true });
    return JSON.parse(stdout);
  });
  const cli = async (): Promise<UsageReport> => {
    try {
      const identity = await invoke(['whoami', '--format', 'json']);
      if (isRecord(identity) && identity.isAuthenticated === true) return grokQuotaReport(await invoke(['usage', '--json']));
      return { status: 'unavailable', problem: { kind: 'no_quota', detail: 'GROK_LOGIN_REQUIRED' } };
    } catch { return { status: 'error', error: 'GROK_USAGE_UNAVAILABLE' }; }
  };
  const desktop = async (): Promise<UsageReport> => {
    try { return grokDesktopQuotaReport(await (desktopProbe ? desktopProbe() : grokDesktopUsage(home, desktopFile!))); }
    catch (error) {
      const detail = error instanceof Error && error.message === 'GROK_DESKTOP_TIMEOUT'
        ? 'GROK_DESKTOP_TIMEOUT' : 'GROK_DESKTOP_DAEMON_UNAVAILABLE';
      return { status: 'unavailable', problem: { kind: 'no_quota', detail } };
    }
  };
  const [cliReport, desktopReport] = await Promise.all([binary || probe ? cli() : undefined, hasDesktop ? desktop() : undefined]);
  const result: UsageReportEntry[] = [];
  if (cliReport) result.push(entry('acp-grok-cli', 'Grok Build CLI', cliReport));
  if (desktopReport) result.push(entry('grok', 'Grok Build Desktop', desktopReport));
  return result;

  function entry(sourceId: string, sourceLabel: string, report: UsageReport): UsageReportEntry {
    return { id: sourceId, sourceId, sourceLabel, icon: 'grok', account: {}, fetchedAt, report,
      ...(report.status === 'available' ? { successfulAt: fetchedAt } : {}) };
  }
}
