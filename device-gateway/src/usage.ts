/**
 * src/usage.ts — provider quota readings for the phone's usage surface.
 *
 * One source per vendor login store on this machine. Codex first: the
 * ChatGPT account in ~/.codex/auth.json calls wham/usage and reports its
 * rate-limit windows, feature-scoped limits and credit balance. Report
 * shapes mirror paseo's UsageReportEntry wire so the phone can adopt the
 * same vocabulary (windows/balances/problems/tones) without translation.
 *
 * Readings are read-only against the login store — a stale or expired
 * token surfaces as an `unavailable` problem (expired/rejected), never a
 * silent drop. Entries cache for five minutes; the phone's refresh button
 * passes forceRefresh to bypass.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { grokUsage, type GrokProbe } from './grok-usage.js';

export type UsageTone = 'default' | 'ok' | 'warning' | 'danger';

export interface UsageWindow {
  id: string;
  label: string;
  shortLabel?: string;
  /** Shown in the usage summary until the user pins windows of their own. */
  summary?: boolean;
  usedPct?: number | null;
  remainingPct?: number | null;
  resetsAt?: string | null;
  durationSeconds?: number;
  runsOutAt?: string | null;
  shortfallPct?: number | null;
  tone?: UsageTone;
}

export interface UsageBalance {
  id: string;
  label: string;
  used?: number | null;
  remaining?: number | null;
  limit?: number | null;
  unit: 'usd' | 'credits' | 'requests' | 'tokens';
  resetsAt?: string | null;
  tone?: UsageTone;
}

export interface UsageDetail {
  id: string;
  label: string;
  value: string;
  tone?: UsageTone;
}

export type UsageProblem =
  | { kind: 'expired'; expiresAt: string; refreshedBy?: string }
  | { kind: 'rejected'; status: number; refreshedBy?: string }
  | { kind: 'no_quota'; detail: string };

export type UsageReport =
  | {
      status: 'available';
      planLabel?: string;
      observedAt?: string;
      windows: UsageWindow[];
      balances?: UsageBalance[];
      details?: UsageDetail[];
    }
  | { status: 'unavailable'; problem: UsageProblem }
  | { status: 'error'; error: string };

export interface UsageReportEntry {
  id: string;
  account: { label?: string };
  fetchedAt: string;
  sourceId: string;
  sourceLabel: string;
  icon?: string;
  defaultEnabled?: boolean;
  report: UsageReport;
  successfulAt?: string;
  lastSuccessful?: { fetchedAt: string; report: Extract<UsageReport, { status: 'available' }> };
}

// `type` rather than `interface`: object literal types get implicit index
// signatures, so UsageList stays assignable to the ctx JsonObject seam.
export type UsageList = {
  schemaVersion: 'usage/1';
  fetchedAt: string;
  reports: UsageReportEntry[];
};

export interface UsageDeps {
  /** Home override for tests; defaults to the process home. */
  home?: string;
  env?: Record<string, string | undefined>;
  fetchApi?: typeof fetch;
  now?: () => number;
  grokProbe?: GrokProbe;
  grokDesktopEmail?: (home: string, env: Record<string, string | undefined>) => string | undefined;
}

const TTL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------------------
// Shared shaping helpers (ported from paseo plugin/server/usage.ts)
// ---------------------------------------------------------------------------

const toneFromUsedPct = (usedPct: number | null | undefined): UsageTone => {
  if (typeof usedPct !== 'number') return 'default';
  if (usedPct > 90) return 'danger';
  if (usedPct >= 70) return 'warning';
  return 'ok';
};

const balanceToneFromRemaining = (remaining: number | null | undefined): UsageTone => {
  if (typeof remaining !== 'number') return 'default';
  if (remaining <= 0) return 'danger';
  return 'ok';
};

const windowFromUsedPct = (input: {
  id: string;
  label: string;
  shortLabel?: string;
  summary?: boolean;
  utilizationPct: number | null | undefined;
  durationSeconds?: number;
  resetsAt?: string | null;
  tone?: UsageTone;
}): UsageWindow => {
  const usedPct = typeof input.utilizationPct === 'number' ? input.utilizationPct : null;
  const w: UsageWindow = {
    id: input.id,
    label: input.label,
    usedPct,
    remainingPct: usedPct === null ? null : Math.max(0, 100 - usedPct),
    resetsAt: input.resetsAt ?? null,
  };
  if (input.durationSeconds !== undefined) w.durationSeconds = input.durationSeconds;
  if (input.shortLabel !== undefined) w.shortLabel = input.shortLabel;
  if (input.summary) w.summary = true;
  if (input.tone) w.tone = input.tone;
  return w;
};

const durationWindowName = (seconds: number): { id: string; label: string; shortLabel: string } => {
  if (seconds === 604800) return { id: 'weekly', label: 'Weekly', shortLabel: 'wk' };
  const id = seconds === 18000 ? 'five_hour' : `${seconds}s`;
  const units = [
    [86400, 'day', 'd'],
    [3600, 'hour', 'h'],
    [60, 'minute', 'm'],
    [1, 'second', 's'],
  ] as const;
  const unit = units.find(([size]) => seconds % size === 0) ?? units[units.length - 1]!;
  const amount = seconds / unit[0];
  return { id, label: `${amount}-${unit[1]}`, shortLabel: `${amount}${unit[2]}` };
};

/** Provider windows with a reported length get one vocabulary; lengthless
 *  slots stay neutrally named — a missing duration is not evidence of a
 *  five-hour or weekly period. */
const windowFromReportedDuration = (input: {
  durationSeconds: number | null;
  scope?: { id: string; label: string };
  unknown: { id: string; label: string; shortLabel: string };
  utilizationPct: number | null | undefined;
  resetsAt?: string | null;
  summary?: boolean;
  tone?: UsageTone;
}): UsageWindow => {
  const reported = input.durationSeconds;
  const duration =
    reported !== null && Number.isFinite(reported) && reported > 0 ? reported : undefined;
  const name = duration === undefined ? input.unknown : durationWindowName(duration);
  const scope = input.scope;
  return windowFromUsedPct({
    id: scope ? `${scope.id}:${name.id}` : name.id,
    label: scope ? `${scope.label} · ${name.label}` : name.label,
    shortLabel: scope
      ? `${scope.label}${name.shortLabel ? ` ${name.shortLabel}` : ''}`
      : name.shortLabel,
    utilizationPct: input.utilizationPct,
    durationSeconds: duration,
    resetsAt: input.resetsAt,
    summary: input.summary,
    tone: input.tone,
  });
};

// ---------------------------------------------------------------------------
// Codex source — ~/.codex/auth.json (ChatGPT OAuth) → wham/usage
// ---------------------------------------------------------------------------

interface CodexAuth {
  token: string;
  accountId?: string;
  idToken?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const asFiniteNumber = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

const readCodexAuth = async (path: string): Promise<CodexAuth | null> => {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(raw) || !isRecord(raw.tokens)) return null;
  const access = raw.tokens.access_token;
  if (typeof access !== 'string' || access === '') return null;
  const accountId = raw.tokens.account_id;
  const idToken = raw.tokens.id_token;
  return {
    token: access,
    accountId: typeof accountId === 'string' && accountId !== '' ? accountId : undefined,
    idToken: typeof idToken === 'string' && idToken !== '' ? idToken : undefined,
  };
};

const jwtClaims = (token: string | undefined): Record<string, unknown> | null => {
  try {
    const payload = token?.split('.')[1];
    return payload ? (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const claimString = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 ? v : null;

/** JWT claims decode locally; no token or email becomes an account key. */
const codexAccountIdentity = (auth: CodexAuth, storePath: string): { key: string; label?: string } => {
  const access = jwtClaims(auth.token);
  const id = jwtClaims(auth.idToken);
  const accessAuth = isRecord(access?.['https://api.openai.com/auth'])
    ? (access!['https://api.openai.com/auth'] as Record<string, unknown>)
    : null;
  const idAuth = isRecord(id?.['https://api.openai.com/auth'])
    ? (id!['https://api.openai.com/auth'] as Record<string, unknown>)
    : null;
  const key =
    auth.accountId ??
    claimString(accessAuth?.['chatgpt_account_id']) ??
    claimString(access?.['chatgpt_account_id']) ??
    claimString(idAuth?.['chatgpt_account_id']);
  const accessProfile = isRecord(access?.['https://api.openai.com/profile'])
    ? (access!['https://api.openai.com/profile'] as Record<string, unknown>)
    : null;
  const idProfile = isRecord(id?.['https://api.openai.com/profile'])
    ? (id!['https://api.openai.com/profile'] as Record<string, unknown>)
    : null;
  const label =
    claimString(accessProfile?.['email']) ??
    claimString(access?.['email']) ??
    claimString(idProfile?.['email']) ??
    claimString(id?.['email']);
  return {
    key: key ?? createHash('sha256').update(storePath).digest('hex'),
    ...(label ? { label } : {}),
  };
};

interface CodexRateLimit {
  primary_window?: { used_percent?: number; reset_at?: number; limit_window_seconds?: number | null } | null;
  secondary_window?: { used_percent?: number; reset_at?: number; limit_window_seconds?: number | null } | null;
}

const codexRateLimitWindows = (input: {
  rateLimit: CodexRateLimit | null | undefined;
  scope?: { id: string; label: string };
  summary?: boolean;
}): UsageWindow[] => {
  const { rateLimit, scope } = input;
  if (!rateLimit) return [];
  return (['primary_window', 'secondary_window'] as const).flatMap((slot) => {
    const value = rateLimit[slot];
    if (!isRecord(value)) return [];
    const primary = slot === 'primary_window';
    return [
      windowFromReportedDuration({
        durationSeconds: asFiniteNumber(value.limit_window_seconds) ?? null,
        unknown: {
          id: primary ? 'unknown_primary' : 'unknown_secondary',
          label: primary ? 'Primary limit' : 'Secondary limit',
          shortLabel: '',
        },
        scope,
        summary: input.summary,
        utilizationPct: asFiniteNumber(value.used_percent),
        resetsAt:
          asFiniteNumber(value.reset_at) !== undefined
            ? new Date(asFiniteNumber(value.reset_at)! * 1000).toISOString()
            : null,
        tone: toneFromUsedPct(asFiniteNumber(value.used_percent)),
      }),
    ];
  });
};

const fetchCodexReport = async (
  auth: CodexAuth,
  fetchApi: typeof fetch,
): Promise<UsageReport> => {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.token}`,
    Accept: 'application/json',
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
  };
  if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId;
  const response = await fetchApi('https://chatgpt.com/backend-api/wham/usage', {
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (response.status === 401 || response.status === 403) {
    return { status: 'unavailable', problem: { kind: 'rejected', status: response.status, refreshedBy: 'codex' } };
  }
  if (!response.ok) throw new Error(`Codex usage API returned ${response.status}`);
  const text = await response.text();
  if (text.trim().startsWith('<')) throw new Error('Codex usage API returned HTML');
  const usage = JSON.parse(text) as unknown;
  if (!isRecord(usage)) throw new Error('Codex usage API returned a non-object payload');

  const rateLimit = isRecord(usage.rate_limit) ? (usage.rate_limit as CodexRateLimit) : null;
  const additional = Array.isArray(usage.additional_rate_limits) ? usage.additional_rate_limits : [];
  const windows = [
    ...codexRateLimitWindows({ rateLimit, summary: true }),
    ...additional.flatMap((limit) => {
      if (!isRecord(limit)) return [];
      const identity =
        (typeof limit.metered_feature === 'string' && limit.metered_feature) ||
        (typeof limit.limit_name === 'string' && limit.limit_name) ||
        null;
      if (!identity) return [];
      return codexRateLimitWindows({
        rateLimit: isRecord(limit.rate_limit) ? (limit.rate_limit as CodexRateLimit) : null,
        scope: {
          id: `limit:${encodeURIComponent(identity)}`,
          label: typeof limit.limit_name === 'string' && limit.limit_name !== '' ? limit.limit_name : identity,
        },
      });
    }),
    ...codexRateLimitWindows({
      rateLimit: isRecord(usage.code_review_rate_limit)
        ? (usage.code_review_rate_limit as CodexRateLimit)
        : null,
      scope: { id: 'code_review', label: 'Code review' },
    }),
  ];
  const rawBalance = isRecord(usage.credits) ? usage.credits.balance : undefined;
  const balance = asFiniteNumber(typeof rawBalance === 'string' && rawBalance.trim() !== '' ? Number(rawBalance) : rawBalance);
  return {
    status: 'available',
    planLabel: typeof usage.plan_type === 'string' ? usage.plan_type : undefined,
    windows,
    balances:
      balance === undefined
        ? []
        : [{ id: 'credits', label: 'Credits', remaining: balance, unit: 'credits' as const, tone: balanceToneFromRemaining(balance) }],
    details: [],
  };
};

// ---------------------------------------------------------------------------
// GatewayUsage — discover + fetch + cache, one entry per login store.
// ---------------------------------------------------------------------------

export class GatewayUsage {
  private readonly home: string;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchApi: typeof fetch;
  private readonly now: () => number;
  private grokCache?: { at: number; reports: UsageReportEntry[] };
  private grokPending?: Promise<UsageReportEntry[]>;
  private readonly grokProbe?: GrokProbe;
  private readonly grokDesktopEmail?: UsageDeps['grokDesktopEmail'];
  private readonly cache = new Map<string, { at: number; entry: UsageReportEntry }>();

  constructor(deps: UsageDeps = {}) {
    this.home = deps.home ?? homedir();
    this.env = deps.env ?? process.env;
    this.fetchApi = deps.fetchApi ?? fetch;
    this.now = deps.now ?? (() => Date.now());
    this.grokProbe = deps.grokProbe;
    this.grokDesktopEmail = deps.grokDesktopEmail;
  }

  /** Codex login-store candidates, in precedence order. */
  private codexAuthPaths(): string[] {
    const paths = [
      ...(this.env.CODEX_HOME ? [join(this.env.CODEX_HOME, 'auth.json')] : []),
      join(this.home, '.codex', 'auth.json'),
    ];
    return [...new Set(paths)];
  }

  private async codexEntry(path: string, forceRefresh: boolean): Promise<UsageReportEntry> {
    const auth = await readCodexAuth(path);
    if (auth === null) {
      // No usable login store at this path — no account, no entry.
      throw new NoCodexAccount();
    }
    const identity = codexAccountIdentity(auth, path);
    const id = `codex:${identity.key}`;
    const cached = this.cache.get(id);
    if (!forceRefresh && cached !== undefined && this.now() - cached.at < TTL_MS) {
      return cached.entry;
    }
    const fetchedAt = new Date(this.now()).toISOString();
    try {
      const report = await fetchCodexReport(auth, this.fetchApi);
      const entry: UsageReportEntry = {
        id,
        account: identity.label !== undefined ? { label: identity.label } : {},
        fetchedAt,
        sourceId: 'codex',
        sourceLabel: 'Codex',
        icon: 'codex',
        report,
      };
      if (report.status === 'available') entry.successfulAt = fetchedAt;
      if (report.status !== 'available' && cached !== undefined && cached.entry.report.status === 'available') {
        entry.lastSuccessful = {
          fetchedAt: cached.entry.fetchedAt,
          report: cached.entry.report,
        };
      }
      // Cache every status — a rejected or errored read is just as fresh as a
      // good one for the next five minutes, and the vendor API should not see
      // a retry storm from a polling phone.
      this.cache.set(id, { at: this.now(), entry });
      return entry;
    } catch (error) {
      const entry: UsageReportEntry = {
        id,
        account: identity.label !== undefined ? { label: identity.label } : {},
        fetchedAt,
        sourceId: 'codex',
        sourceLabel: 'Codex',
        icon: 'codex',
        report: { status: 'error', error: error instanceof Error ? error.message : String(error) },
      };
      if (cached !== undefined && cached.entry.report.status === 'available') {
        entry.lastSuccessful = {
          fetchedAt: cached.entry.fetchedAt,
          report: cached.entry.report,
        };
      }
      return entry;
    }
  }

  private async grokEntries(forceRefresh: boolean): Promise<UsageReportEntry[]> {
    if (!forceRefresh && this.grokCache && this.now() - this.grokCache.at < TTL_MS) return this.grokCache.reports;
    if (this.grokPending) return this.grokPending;
    this.grokPending = grokUsage(this.home, this.env, new Date(this.now()).toISOString(), this.grokProbe, this.grokDesktopEmail)
      .then(reports => { this.grokCache = { at: this.now(), reports }; return reports; });
    try { return await this.grokPending; } finally { this.grokPending = undefined; }
  }

  async list(forceRefresh = false): Promise<UsageList> {
    const grok = this.grokEntries(forceRefresh);
    const reports: UsageReportEntry[] = [];
    for (const path of this.codexAuthPaths()) {
      try {
        reports.push(await this.codexEntry(path, forceRefresh));
      } catch (error) {
        if (error instanceof NoCodexAccount) continue;
        throw error;
      }
    }
    reports.push(...await grok);
    return { schemaVersion: 'usage/1', fetchedAt: new Date(this.now()).toISOString(), reports };
  }
}

/** Internal sentinel: an auth path exists on the candidate list but holds no
 *  usable login — the source simply has no account to report. */
class NoCodexAccount extends Error {}
