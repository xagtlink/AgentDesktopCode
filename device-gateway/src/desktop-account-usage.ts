import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isRecord } from './protocol.js';
import { GatewayUsage, type UsageDeps, type UsageList, type UsageReport, type UsageReportEntry, type UsageWindow } from './usage.js';

async function claudeAccount(deps: UsageDeps): Promise<UsageReportEntry | undefined> {
  const folder = (deps.env ?? process.env).CLAUDE_CONFIG_DIR || join(deps.home ?? homedir(), '.claude');
  let credentials: unknown;
  try {
    credentials = JSON.parse(await readFile(join(folder, '.credentials.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    return { id: 'claude', account: {}, sourceId: 'claude', sourceLabel: 'Claude',
      fetchedAt: new Date().toISOString(), report: { status: 'error', error: 'CREDENTIAL_STORE_UNAVAILABLE' } };
  }
  const oauth = isRecord(credentials) ? credentials.claudeAiOauth : undefined;
  if (!isRecord(oauth) || typeof oauth.accessToken !== 'string' || !oauth.accessToken) return;
  const now = (deps.now ?? Date.now)();
  const fetchedAt = new Date(now).toISOString();
  let report: UsageReport;
  try {
    if (typeof oauth.expiresAt === 'number' && oauth.expiresAt <= now) {
      report = { status: 'unavailable', problem: { kind: 'expired', expiresAt: new Date(oauth.expiresAt).toISOString() } };
    } else {
      const response = await (deps.fetchApi ?? fetch)('https://api.anthropic.com/api/oauth/usage', {
        headers: { Authorization: 'Bearer ' + oauth.accessToken, 'anthropic-beta': 'oauth-2025-04-20', Accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(15000),
      });
      if (response.status === 401 || response.status === 403) {
        report = { status: 'unavailable', problem: { kind: 'rejected', status: response.status } };
      } else {
        if (!response.ok) throw new Error();
        const data: unknown = await response.json();
        if (!isRecord(data)) throw new Error();
        const windows: UsageWindow[] = [];
        for (const [key, value] of Object.entries(data)) {
          if (!(key === 'five_hour' || key.startsWith('seven_day')) || !isRecord(value) ||
              typeof value.utilization !== 'number' || !Number.isFinite(value.utilization)) continue;
          const label = key === 'five_hour' ? '5 小时限额' : key === 'seven_day' ? '每周限额' : key.slice(10) + ' 每周限额';
          windows.push({ id: key, label, usedPct: value.utilization, remainingPct: Math.max(0, 100 - value.utilization),
            resetsAt: typeof value.resets_at === 'string' ? value.resets_at : null });
        }
        report = { status: 'available', windows,
          ...(typeof oauth.subscriptionType === 'string' ? { planLabel: oauth.subscriptionType } : {}) };
      }
    }
  } catch { report = { status: 'error', error: 'USAGE_UNAVAILABLE' }; }
  return { id: 'claude', sourceId: 'claude', sourceLabel: 'Claude', account: {}, fetchedAt, report };
}

export async function desktopAccountUsage(deps: UsageDeps = {}): Promise<UsageList> {
  const [codex, claude] = await Promise.all([new GatewayUsage(deps).list(), claudeAccount(deps)]);
  const accounts = new Map(codex.reports.map(row => [row.id, row]));
  if (claude) accounts.set(claude.id, claude);
  return { ...codex, reports: [...accounts.values()] };
}

