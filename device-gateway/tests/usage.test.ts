/**
 * GatewayUsage: codex auth discovery, wham/usage response mapping, problem
 * surfaces, and the five-minute cache. fetch/home/now are injected — no real
 * network or login store is touched.
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayUsage } from '../src/usage';
import { desktopAccountUsage } from '../src/desktop-account-usage';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'gw-usage-'));

const jwt = (claims: Record<string, unknown>): string =>
  `head.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

const writeAuth = (home: string, tokens: Record<string, unknown>): string => {
  const dir = join(home, '.codex');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'auth.json');
  writeFileSync(path, JSON.stringify({ auth_mode: 'chatgpt', tokens }));
  return path;
};

const usageBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  plan_type: 'plus',
  email: 'dev@example.com',
  rate_limit: {
    primary_window: { used_percent: 25, reset_at: 1_700_000_000, limit_window_seconds: 18000 },
    secondary_window: { used_percent: 60, reset_at: 1_700_500_000, limit_window_seconds: 604800 },
  },
  credits: { balance: 12.5 },
  ...over,
});

const fakeFetch = (status: number, body: unknown): typeof fetch => {
  return (() =>
    Promise.resolve(
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
    )) as unknown as typeof fetch;
};

describe('GatewayUsage.list', () => {
  it('reports no entries when no codex login store exists', async () => {
    const home = tmp();
    try {
      const usage = new GatewayUsage({ home, env: {}, fetchApi: fakeFetch(500, {}) });
      const list = await usage.list();
      expect(list.schemaVersion).toBe('usage/1');
      expect(list.reports).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('maps wham/usage windows, balances and plan onto a report entry', async () => {
    const home = tmp();
    try {
      writeAuth(home, {
        access_token: jwt({ 'https://api.openai.com/profile': { email: 'dev@example.com' } }),
        account_id: 'acct-1',
      });
      const usage = new GatewayUsage({ home, env: {}, fetchApi: fakeFetch(200, usageBody()) });
      const list = await usage.list();
      expect(list.reports).toHaveLength(1);
      const entry = list.reports[0]!;
      expect(entry.id).toBe('codex:acct-1');
      expect(entry.account.label).toBe('dev@example.com');
      expect(entry.sourceId).toBe('codex');
      expect(entry.successfulAt).toBe(entry.fetchedAt);
      if (entry.report.status !== 'available') throw new Error('expected available');
      expect(entry.report.planLabel).toBe('plus');
      expect(entry.report.windows.map((w) => w.id)).toEqual(['five_hour', 'weekly']);
      const five = entry.report.windows[0]!;
      expect(five.usedPct).toBe(25);
      expect(five.remainingPct).toBe(75);
      expect(five.durationSeconds).toBe(18000);
      expect(five.summary).toBe(true);
      expect(five.tone).toBe('ok');
      const weekly = entry.report.windows[1]!;
      expect(weekly.label).toBe('Weekly');
      expect(weekly.tone).toBe('ok');
      expect(entry.report.balances![0]).toMatchObject({
        id: 'credits', remaining: 12.5, unit: 'credits', tone: 'ok',
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('scopes additional_rate_limits and marks hot windows danger', async () => {
    const home = tmp();
    try {
      writeAuth(home, { access_token: jwt({}), account_id: 'acct-1' });
      const usage = new GatewayUsage({
        home,
        env: {},
        fetchApi: fakeFetch(200, usageBody({
          rate_limit: {
            primary_window: { used_percent: 95, limit_window_seconds: 18000 },
          },
          additional_rate_limits: [{
            limit_name: 'GPT-5.3-Codex-Spark',
            metered_feature: 'spark',
            rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 10800 } },
          }],
        })),
      });
      const entry = (await usage.list()).reports[0]!;
      if (entry.report.status !== 'available') throw new Error('expected available');
      expect(entry.report.windows[0]!.tone).toBe('danger');
      const scoped = entry.report.windows.find((w) => w.id.startsWith('limit:spark'));
      expect(scoped?.label).toContain('GPT-5.3-Codex-Spark');
      expect(scoped?.durationSeconds).toBe(10800);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('surfaces a 401 as a rejected problem, not a throw', async () => {
    const home = tmp();
    try {
      writeAuth(home, { access_token: jwt({}), account_id: 'acct-1' });
      const usage = new GatewayUsage({ home, env: {}, fetchApi: fakeFetch(401, {}) });
      const entry = (await usage.list()).reports[0]!;
      expect(entry.report).toEqual({
        status: 'unavailable',
        problem: { kind: 'rejected', status: 401, refreshedBy: 'codex' },
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('caches a report for five minutes and forceRefresh bypasses', async () => {
    const home = tmp();
    try {
      writeAuth(home, { access_token: jwt({}), account_id: 'acct-1' });
      let calls = 0;
      const countingFetch = (() => {
        calls += 1;
        return Promise.resolve(new Response(JSON.stringify(usageBody()), { status: 200 }));
      }) as unknown as typeof fetch;
      let now = 1_000_000;
      const usage = new GatewayUsage({ home, env: {}, fetchApi: countingFetch, now: () => now });
      await usage.list();
      await usage.list();
      expect(calls).toBe(1);
      now += 10 * 60_000;
      await usage.list();
      expect(calls).toBe(2);
      await usage.list(true);
      expect(calls).toBe(3);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps the last good report when a refresh fails', async () => {
    const home = tmp();
    try {
      writeAuth(home, { access_token: jwt({}), account_id: 'acct-1' });
      let fail = false;
      const flakyFetch = (() => {
        if (fail) return Promise.reject(new Error('network down'));
        return Promise.resolve(new Response(JSON.stringify(usageBody()), { status: 200 }));
      }) as unknown as typeof fetch;
      let now = 0;
      const usage = new GatewayUsage({ home, env: {}, fetchApi: flakyFetch, now: () => now });
      const good = (await usage.list()).reports[0]!;
      fail = true;
      now += 10 * 60_000;
      const entry = (await usage.list()).reports[0]!;
      expect(entry.report.status).toBe('error');
      expect(entry.lastSuccessful?.fetchedAt).toBe(good.fetchedAt);
      expect(entry.lastSuccessful?.report.status).toBe('available');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('prefers CODEX_HOME over ~/.codex', async () => {
    const home = tmp();
    const codexHome = tmp();
    try {
      // ~/.codex holds a stale account; CODEX_HOME wins and no second entry appears.
      writeAuth(home, { access_token: jwt({}), account_id: 'acct-stale' });
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({
        tokens: { access_token: jwt({}), account_id: 'acct-home' },
      }));
      const usage = new GatewayUsage({
        home, env: { CODEX_HOME: codexHome }, fetchApi: fakeFetch(200, usageBody()),
      });
      const list = await usage.list();
      expect(list.reports).toHaveLength(2);
      expect(list.reports.map((r) => r.id).sort()).toEqual(['codex:acct-home', 'codex:acct-stale']);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(codexHome, { recursive: true, force: true });
    }
  });
});

it('reads the Windows Agent account windows and preserves a zero credit balance', async () => {
  const home = tmp();
  try {
    writeAuth(home, { access_token: 'codex-test', account_id: 'test' });
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'claude-test', subscriptionType: 'max' },
    }));
    const fetchApi: typeof fetch = async (url, opts) => {
      if (String(url).startsWith('https://api.anthropic.com/')) {
        expect(new Headers(opts?.headers).get('Authorization')).toBe('Bearer claude-test');
        return Response.json({ five_hour: { utilization: 0 }, seven_day: { utilization: 31 }, seven_day_sonnet: null });
      }
      return Response.json(usageBody({ credits: { balance: '0' } }));
    };
    const result = await desktopAccountUsage({ home, env: {}, fetchApi });
    expect(result.reports).toHaveLength(2);
    expect(result.reports[0]?.report).toMatchObject({ status: 'available', balances: [{ remaining: 0 }] });
    expect(result.reports[1]?.report).toMatchObject({ planLabel: 'max', windows: [{ remainingPct: 100 }, { remainingPct: 69 }] });
    expect(JSON.stringify(result)).not.toContain('claude-test');
    expect(JSON.stringify(result)).not.toContain('codex-test');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

describe('Grok Build quota', () => {
  const identity = { isAuthenticated: true, userInfo: { email: 'cli@example.test' } };
  const quota = { status: 'ok', plan: 'Premium', period: 'weekly', usedPercent: 2.95, resetsAt: '2026-12-25T00:47:00Z' };
  const desktopQuota = { summary: { kind: 'KIND_PLAN_USAGE', planName: 'SuperGrok',
    included: { period: 'PERIOD_MONTHLY', usedPercent: 41, resetsAtMs: String(Date.parse('2027-01-01T00:00:00Z')) } } };
  it('reads and caches different account quotas independently', async () => {
    const home = tmp();
    try {
      let cliCalls = 0, desktopCalls = 0;
      const usage = new GatewayUsage({ home, env: {}, grokDesktopProbe: async () => { desktopCalls++; return desktopQuota; },
        grokProbe: async args => { cliCalls++; return args[0] === 'whoami' ? identity : quota; } });
      const list = await usage.list();
      expect(list.reports.map(r => r.sourceId)).toEqual(['acp-grok-cli', 'grok']);
      expect(list.reports[0]?.report).toMatchObject({status: 'available', planLabel: 'Premium', windows: [{remainingPct: 97.05, resetsAt: '2026-12-25T00:47:00.000Z'}]});
      expect(list.reports[1]?.report).toMatchObject({status: 'available', planLabel: 'SuperGrok', windows: [{id: 'monthly', remainingPct: 59, resetsAt: '2027-01-01T00:00:00.000Z'}]});
      await usage.list(); expect([cliCalls, desktopCalls]).toEqual([2, 1]);
      await usage.list(true); expect([cliCalls, desktopCalls]).toEqual([4, 2]);
      expect(JSON.stringify(list)).not.toContain('cli@example.test');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('keeps CLI quota when desktop auth expires, without substituting the CLI account', async () => {
    const home = tmp();
    try {
      const usage = new GatewayUsage({ home, env: {}, grokDesktopProbe: async () => ({failure: {connectCode: 16, message: 'private'}}),
        grokProbe: async args => args[0] === 'whoami' ? identity : quota });
      const list = await usage.list();
      expect(list.reports[0]?.report.status).toBe('available');
      expect(list.reports[1]?.report.status).toBe('unavailable');
      expect(JSON.stringify(list)).not.toContain('private');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('reads Desktop without CLI login or installation', async () => {
    const home = tmp();
    try {
      const timedOut = new GatewayUsage({ home, env: {}, grokDesktopProbe: async () => { throw new Error('GROK_DESKTOP_TIMEOUT'); } });
      expect((await timedOut.list()).reports[0]?.report).toMatchObject({ problem: { detail: 'GROK_DESKTOP_TIMEOUT' } });
      const desktopOnly = new GatewayUsage({ home, env: {}, grokDesktopProbe: async () => desktopQuota });
      expect((await desktopOnly.list()).reports.map(r => r.sourceId)).toEqual(['grok']);
      const loggedOut = new GatewayUsage({ home, env: {}, grokDesktopProbe: async () => desktopQuota,
        grokProbe: async () => ({isAuthenticated: false}) });
      const list = await loggedOut.list();
      expect(list.reports[0]?.report.status).toBe('unavailable');
      expect(list.reports[1]?.report.status).toBe('available');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('rejects absent or malformed quota without inventing a percentage', async () => {
    const home = tmp();
    try {
      const usage = new GatewayUsage({ home, env: {}, grokProbe: async args => args[0] === 'whoami' ? identity : {...quota, usedPercent: -1},
        grokDesktopProbe: async () => ({summary: {...desktopQuota.summary, included: {period: 'PERIOD_MONTHLY', usedPercent: 41, resetsAtMs: 'invalid'}}}) });
      const reports = (await usage.list()).reports;
      expect(reports[0]?.report).toEqual({status:'error',error:'GROK_USAGE_UNAVAILABLE'});
      expect(reports[1]?.report).toEqual({status:'error',error:'GROK_DESKTOP_USAGE_INVALID'});
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
