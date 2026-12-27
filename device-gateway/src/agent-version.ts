import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const desktop = new Map([
  ['codex-desktop', 'ChatGPT'], ['claude-desktop', 'Claude'],
  ['grok', 'Grok Build'], ['devin', 'Devin'],
]);
const recentlyRead = new Map<string, { until: number; value: Promise<string | undefined> }>();

async function appVersion(app: string): Promise<string | undefined> {
  if (process.platform !== 'darwin') return;
  const prior = recentlyRead.get(app);
  if (prior && prior.until > Date.now()) return prior.value;
  const value = run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw',
    '/Applications/' + app + '.app/Contents/Info.plist'], { timeout: 1200, maxBuffer: 1024 })
    .then(({ stdout }) => stdout.trim(), () => undefined);
  recentlyRead.set(app, { until: Date.now() + 30000, value });
  return value;
}

/** Display only. Keep the protocol/preflight engineVersion bound to the worker.
 * Desktop adapters may report a runtime, protocol or bundled CLI instead. */
export async function agentDisplayVersion(engine: string, raw: string,
    read: (name: string) => Promise<string | undefined> = appVersion): Promise<string | undefined> {
  const app = desktop.get(engine);
  const value = app ? await read(app) : raw;
  if (!value || value.length > 128 || /[\r\n]/.test(value)) return;
  const match = /^(?:[a-z][\w .-]{0,35}\s+)?v?(\d+(?:\.\d+){1,4}(?:[-+][\w.-]+)?)(?:\s+\([a-z0-9 ._-]+\))?$/i.exec(value.trim());
  return match && match[1]!.length <= 40 ? match[1] : undefined;
}
