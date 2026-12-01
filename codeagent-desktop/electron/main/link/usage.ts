import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AccountQuota } from '../../shared/linkWindows';
import { linkComponent } from './install';

function record(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('LINK_PROTOCOL');
  return v as Record<string, unknown>;
}
export function accountQuotas(value: unknown): AccountQuota[] {
  const {reports} = record(value);
  if (!Array.isArray(reports)) throw new Error('LINK_PROTOCOL');
  return reports.map(item => {
    const entry = record(item);
    const r = record(entry.report);
    if (typeof entry.sourceLabel !== 'string' || !['available','unavailable','error'].includes(String(r.status)))
      throw new Error('LINK_PROTOCOL');
    if (r.status === 'available' && !Array.isArray(r.windows)) throw new Error('LINK_PROTOCOL');
    const balance = Array.isArray(r.balances) ? r.balances.map(record).find(b => b.id === 'credits' && b.unit === 'credits') : undefined;
    return {provider:entry.sourceLabel, status:r.status as AccountQuota['status'],
      credits:typeof balance?.remaining === 'number' && Number.isFinite(balance.remaining) ? balance.remaining : undefined,
      plan:typeof r.planLabel === 'string' ? r.planLabel : undefined,
      windows:(Array.isArray(r.windows) ? r.windows : []).map(item => {
        const w = record(item);
        const pct = w.remainingPct;
        if (typeof w.label !== 'string') throw new Error('LINK_PROTOCOL');
        return {label:w.label, remaining:typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : null,
          resetsAt:typeof w.resetsAt === 'string' && Number.isFinite(Date.parse(w.resetsAt)) ? w.resetsAt : null};
      })};
  });
}
let reading: Promise<AccountQuota[]> | undefined;
export function readAccountQuotas(): Promise<AccountQuota[]> {
  // Same packaged reader as Agent Link's native Accounts window. Only project display fields across IPC.
  return reading ??= promisify(execFile)(linkComponent('runtime','gateway-node.exe'),
    [linkComponent('components','gateway','device-gateway.mjs'),'--account-usage'],
    {encoding:'utf8',timeout:45000,maxBuffer:512 * 1024,windowsHide:true})
    .then(({stdout}) => accountQuotas(JSON.parse(stdout))).catch(() => { throw new Error('QUOTA_UNAVAILABLE'); })
    .finally(() => { reading = undefined; });
}

