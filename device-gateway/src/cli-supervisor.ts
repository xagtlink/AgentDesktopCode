/**
 * CliSupervisor — OC-G free path orchestration.
 *
 * Scans for whitelisted local agent CLIs (pi / codex / claude — the stock,
 * user-installed binaries), spawns one cli-bridge `host.mjs serve` per
 * detected engine on loopback, waits for `/local/v1/identity`, then registers
 * each bridge as a `worker-local` connection row. From that point on every
 * bridge is indistinguishable from a configured `WORKER_LOCAL_*` source —
 * LocalTaskAccess routes catalog/options/tasks by resolved storeId.
 *
 * Deliberate boundaries:
 *   - Detection is presence-only (file on PATH / %APPDATA%\npm). The bridge
 *     itself probes `<bin> --version` at startup and exits when the CLI is
 *     broken; a dead bridge simply never passes its identity health-check.
 *   - Spawned bridges get fresh random tokens; the gateway keeps them in an
 *     in-memory map (tokenRef `cli-supervisor:<engine>`), never on disk.
 *   - No restart loop in this slice — a crashed bridge stays as a stale row,
 *     which `identities()` treats as an offline host and drops from catalogs.
 *
 * Tests inject `spawnChild` / `fetchFn` / `listPathEntries`; production wires
 * the real process.spawn / fetch / PATH scan.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';

type Json = Record<string, unknown>;

export interface ConnectionUpsert {
  connectionId: string;
  kind: string;
  displayName?: string;
  baseUrl?: string;
  tokenRef?: string;
}

/** Whitelisted stock CLIs the gateway may offer as launch scopes. */
export const CLI_WHITELIST = ['pi', 'codex', 'claude', 'gemini'] as const;
export type CliEngineId = (typeof CLI_WHITELIST)[number];

export interface CliSupervisorOptions {
  /** Absolute path to cli-bridge host.mjs. */
  bridgePath: string;
  /** Per-engine bridge state root — `<stateRoot>/<engine>` holds the ledger. */
  stateRoot: string;
  /** Workspace directory the spawned CLIs operate on. */
  projectDir: string;
  /** worker-local project id; defaults to 'workspace'. */
  projectId?: string;
  /** Optional model override passed through to the bridge (--model). */
  model?: string;
  /** Optional allowlist covering both stock CLIs and probed adapters. */
  engines?: readonly string[];
  /** Health-check deadline per spawned bridge (ms). */
  healthTimeoutMillis?: number;
  /** Max consecutive restarts after a crash; counter resets when a bridge
   * stays up for `stableUptimeMillis` (default 5 / 60s). */
  maxRestarts?: number;
  stableUptimeMillis?: number;
  /** Backoff base for restarts (default 1000ms; tests shrink it). */
  restartBaseDelayMillis?: number;
}

export interface CliSupervisorDeps {
  /** Register the bridge as a worker-local connection row. */
  upsertConnection(row: ConnectionUpsert): void;
  /**
   * Runtime token map keyed by connectionId — the same Map the gateway's
   * tokenResolver consults for `cli-supervisor:*` refs.
   */
  tokens: Map<string, string>;
  log?(event: string, fields: Json): void;
  /** Injectable seams for tests. */
  platform?: NodeJS.Platform;
  spawnChild?: typeof spawn;
  fetchFn?: typeof fetch;
  /** Adapter-engine probe; defaults to `host.mjs detect` via spawn. Tests
   * inject a stub — the spawn path is exercised e2e. */
  detectEngines?: (bridgePath: string) => Promise<string[]>;
}

export interface CliChild {
  engineId: string;
  connectionId: string;
  port: number;
  child?: ChildProcess; // pooled rows have a stable endpoint even when asleep
}

/** Directories scanned for CLI binaries — PATH plus the npm shim dir. */
export const listPathEntries = (): string[] => {
  const raw = process.env.PATH ?? process.env.Path ?? '';
  const dirs = raw.split(';').map((d) => d.trim()).filter(Boolean);
  if (process.platform !== 'win32') {
    return raw.split(':').map((d) => d.trim()).filter(Boolean);
  }
  return dirs;
};

/** Candidate file names for a logical CLI on this platform. */
const candidateNames = (bin: string): string[] =>
  process.platform === 'win32'
    ? [bin, `${bin}.exe`, `${bin}.cmd`, `${bin}.bat`]
    : [bin];

/** Vendor installer roots that never land on PATH or npm's shim dir —
 * OpenAI Codex: %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe;
 * Anthropic Claude native: %USERPROFILE%\.local\bin\claude.exe. */
const wellKnownCliPaths = (bin: string): string[] => {
  if (process.platform !== 'win32') return [];
  const out: string[] = [];
  if (bin === 'codex' && process.env.LOCALAPPDATA) {
    const root = join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    try {
      for (const e of readdirSync(root, { withFileTypes: true })) {
        const p = join(root, e.name, 'codex.exe');
        if (e.isDirectory() && existsSync(p)) out.push(p);
      }
    } catch { /* unreadable root — skip */ }
  }
  if (bin === 'claude' && process.env.USERPROFILE) {
    const p = join(process.env.USERPROFILE, '.local', 'bin', 'claude.exe');
    if (existsSync(p)) out.push(p);
  }
  return out;
};

/** True when a whitelisted CLI binary is resolvable on this machine. */
export const cliPresent = (bin: string, dirs = listPathEntries()): boolean => {
  const names = new Set(candidateNames(bin));
  const extra = process.platform === 'win32' && process.env.APPDATA
    ? [join(process.env.APPDATA, 'npm')]
    : [];
  for (const dir of [...extra, ...dirs]) {
    try {
      for (const entry of readdirSync(dir)) if (names.has(entry)) return true;
    } catch { /* unreadable dir — skip */ }
  }
  return wellKnownCliPaths(bin).length > 0;
};

/** Scan the whitelist; returns the engine ids whose binaries exist. */
export const detectLocalClis = (
  engines: readonly string[] = CLI_WHITELIST,
  dirs = listPathEntries(),
): string[] => engines.filter((e) => cliPresent(e, dirs));

/**
 * Adapter-owned engine surfaces the bridge itself reports — `host.mjs
 * detect` is the supported host-side probe (worker-adapter/1 §detect): each
 * row carries the resolved binary and/or existing data/install dirs. This
 * is where `claude-desktop`/`codex-desktop` come from: those adapters CLAIM
 * sessions out of the stock engines' file stores, so a gateway that only
 * spawns stock CLIs drops every desktop session from every listing. An
 * engine is reported when the adapter can see anything on this machine —
 * resolved binary, data dirs or install dirs; the bridge's own startup
 * checks still apply after spawn.
 */
export const detectAdapterEngines = (
  bridgePath: string,
): Promise<string[]> =>
  new Promise((resolveEngines) => {
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [bridgePath, 'detect'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      resolveEngines([]);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      resolveEngines([]);
    }, 15_000);
    timer.unref?.();
    let out = '';
    child.stdout?.on('data', (c: Buffer) => { out += c.toString('utf8'); });
    const done = (ids: string[]) => { clearTimeout(timer); resolveEngines(ids); };
    child.once('error', () => done([]));
    child.once('exit', () => {
      try {
        const report = JSON.parse(out) as { engines?: Json[] };
        const dirs = (v: unknown) => Array.isArray(v) && v.length > 0;
        done((report.engines ?? [])
          .filter((r) => typeof r?.id === 'string' && !r['unsupported']
            && (typeof r['bin'] === 'string' || typeof r['binPath'] === 'string'
              || dirs(r['dataDirs']) || dirs(r['installDirs'])))
          .map((r) => r['id'] as string));
      } catch {
        done([]);
      }
    });
  });

const freePort = (): Promise<number> =>
  new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() =>
        resolvePort(typeof address === 'object' && address !== null ? address.port : 0));
    });
  });

export class CliSupervisor {
  readonly children: CliChild[] = [];
  private stopped = false;
  private pool?: {
    add(config: Record<string, unknown>): Promise<{url:string; close():void}>;
    close():void;
  };

  constructor(
    private readonly opts: CliSupervisorOptions,
    private readonly deps: CliSupervisorDeps,
  ) {}

  /**
   * Detect → spawn → health-check → register each detected engine. Engines
   * are handled concurrently; a failed engine is logged and skipped without
   * blocking the rest. Safe to call fire-and-forget after listeners are up —
   * connection rows are read live by LocalTransport on each request.
   */
  async start(): Promise<CliChild[]> {
    const allowed = this.opts.engines;
    const selected = (id: string) => allowed === undefined || allowed.includes(id);
    const engines = detectLocalClis(CLI_WHITELIST.filter(selected));
    const probe = this.deps.detectEngines ?? detectAdapterEngines;
    this.adapterEngines = new Set((await probe(this.opts.bridgePath)).filter(selected));
    // Older packaged or externally supplied bridges still use the original
    // per-engine supervisor. Never load code from a project directory.
    const poolModule = join(dirname(this.opts.bridgePath), 'adapters', 'worker-pool.mjs');
    if ((this.deps.platform ?? process.platform) === 'linux' && !this.deps.spawnChild && existsSync(poolModule)) {
      const { createWorkerPool } = await import(pathToFileURL(poolModule).href);
      this.pool = await createWorkerPool();
      if (this.stopped) { this.pool?.close(); return []; }
    }
    const results = await Promise.all(
      [...new Set([...engines, ...this.adapterEngines])].map((engineId) => this.startEngine(engineId).catch((error) => {
        this.deps.log?.('cli-supervisor.engine-failed', {
          engineId,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      })),
    );
    return results.filter((r): r is CliChild => r !== undefined);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pool?.close();
    for (const timer of this.restartTimers.splice(0)) clearTimeout(timer);
    for (const entry of this.children.splice(0)) {
      entry.child?.kill();
    }
  }

  /**
   * Crash restart: a healthy bridge that later exits is respawned on a new
   * port/token after `min(2^n, 30s)` backoff; the connection row is re-pointed
   * by the same upsert path (LocalTransport keeps routing). Consecutive
   * crashes past `maxRestarts` give up — the stale row just looks offline.
   */
  private readonly restartTimers: ReturnType<typeof setTimeout>[] = [];
  private readonly restartState = new Map<string, { attempts: number; since: number }>();
  /** Adapter engines the last `detect` probe reported as present — they
   * have no PATH binary of their own, so startEngine skips cliPresent for
   * them (their presence came from the probe). */
  private adapterEngines = new Set<string>();

  private watchExit(engineId: string, child: ChildProcess, healthyAt: number): void {
    child.on('exit', (code) => {
      const index = this.children.findIndex((e) => e.child === child);
      if (index >= 0) this.children.splice(index, 1);
      if (this.stopped) return;
      const stable = this.opts.stableUptimeMillis ?? 60_000;
      const state = this.restartState.get(engineId) ?? { attempts: 0, since: 0 };
      const attempts = Date.now() - healthyAt >= stable ? 1 : state.attempts + 1;
      const max = this.opts.maxRestarts ?? 5;
      if (attempts > max) {
        this.restartState.delete(engineId);
        this.deps.log?.('cli-supervisor.engine-gave-up', { engineId, code, attempts });
        return;
      }
      state.attempts = attempts;
      this.restartState.set(engineId, state);
      const base = this.opts.restartBaseDelayMillis ?? 1_000;
      const delay = Math.min(base * 2 ** (attempts - 1), 30_000);
      this.deps.log?.('cli-supervisor.engine-restart', { engineId, code, attempts, delay });
      const timer = setTimeout(() => {
        this.restartTimers.splice(this.restartTimers.indexOf(timer), 1);
        void this.startEngine(engineId).catch((error) => {
          this.deps.log?.('cli-supervisor.engine-failed', {
            engineId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }, delay);
      timer.unref?.();
      this.restartTimers.push(timer);
    });
  }

  private async startEngine(engineId: string): Promise<CliChild | undefined> {
    if (!this.adapterEngines.has(engineId) && !cliPresent(engineId)) return undefined;
    const connectionId = `cli:${engineId}`;
    const port = this.pool ? -1 : await freePort();
    if (port === 0) throw new Error('no free loopback port');
    const token = randomBytes(24).toString('base64url');
    const stateDir = join(this.opts.stateRoot, engineId);
    mkdirSync(stateDir, { recursive: true });
    const args = [
      this.opts.bridgePath,
      'serve',
      '--engine', engineId,
      '--state', stateDir,
      ...(this.pool ? [] : ['--port', String(port)]),
      '--project', resolve(this.opts.projectDir),
      '--project-id', this.opts.projectId ?? 'workspace',
      ...(this.opts.model !== undefined ? ['--model', this.opts.model] : []),
    ];
    if (this.pool) {
      const slot = await this.pool.add({
        script: this.opts.bridgePath, args:args.slice(1), state:stateDir, engine:engineId,
        cwd:stateDir, project:resolve(this.opts.projectDir), env:{...process.env, WORKER_LOCAL_TOKEN:token},
      });
      try {
        if (this.stopped) { slot.close(); return undefined; }
        this.deps.upsertConnection({connectionId, kind:'worker-local', baseUrl:slot.url,
          tokenRef:cliTokenRef(engineId), displayName:'cli:' + engineId});
        this.deps.tokens.set(connectionId,token);
        const entry = {engineId,connectionId,port:Number(new URL(slot.url).port)};
        this.children.push(entry);
        return entry;
      } catch (error) { slot.close(); throw error; }
    }
    const spawnFn = this.deps.spawnChild ?? spawn;
    const child = spawnFn(process.execPath, args, {
      env: { ...process.env, WORKER_LOCAL_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let exited = false;
    child.once('exit', () => { exited = true; });
    child.stdout?.on('data', (chunk: Buffer) => {
      this.deps.log?.('cli-supervisor.bridge-stdout', { engineId, line: chunk.toString('utf8').trim() });
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      this.deps.log?.('cli-supervisor.bridge-stderr', { engineId, line: chunk.toString('utf8').trim() });
    });

    const fetchFn = this.deps.fetchFn ?? fetch;
    const deadline = Date.now() + (this.opts.healthTimeoutMillis ?? 10_000);
    while (Date.now() < deadline) {
      if (exited) throw new Error(`bridge for ${engineId} exited before identity`);
      try {
        const res = await fetchFn(`http://127.0.0.1:${port}/local/v1/identity`, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          this.deps.upsertConnection({
            connectionId,
            kind: 'worker-local',
            baseUrl: `http://127.0.0.1:${port}`,
            tokenRef: cliTokenRef(engineId),
            displayName: `cli:${engineId}`,
          });
          this.deps.tokens.set(connectionId, token);
          const entry: CliChild = { engineId, connectionId, port, child };
          this.children.push(entry);
          this.deps.log?.('cli-supervisor.engine-ready', { engineId, connectionId, port });
          this.watchExit(engineId, child, Date.now());
          return entry;
        }
      } catch { /* bridge still booting — retry below */ }
      if (this.stopped) { child.kill(); return undefined; }
      await new Promise((r) => setTimeout(r, 150));
    }
    child.kill();
    throw new Error(`bridge for ${engineId} missed health deadline`);
  }
}

/** tokenRef shape the supervisor writes; gateway tokenResolver maps it to
 * `tokens.get('cli:' + engineId)`. */
export const cliTokenRef = (engineId: string): string => `cli-supervisor:${engineId}`;
