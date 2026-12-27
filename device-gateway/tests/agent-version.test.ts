import { expect, it } from 'vitest';
import { agentDisplayVersion } from '../src/agent-version';

it('uses the app version for desktop adapters and never the bridge runtime', async () => {
  for (const [engine, raw, bundle] of [
    ['claude-desktop', '1.2.3 (Claude Code)', 'Claude'],
    ['codex-desktop', 'v22.1.0', 'ChatGPT'],
    ['grok', 'grok-daemon/1', 'Grok Build'],
    ['devin', 'v22.1.0', 'Devin'],
  ] as const) {
    expect(await agentDisplayVersion(engine, raw, async name => name === bundle ? '9.4.2' : undefined)).toBe('9.4.2');
    expect(await agentDisplayVersion(engine, raw, async () => undefined)).toBeUndefined();
  }
});

it('displays only parseable version strings, without paths or diagnostics', async () => {
  expect(await agentDisplayVersion('claude', '2.5.2 (Claude Code)')).toBe('2.5.2');
  expect(await agentDisplayVersion('codex', 'codex-cli 1.2.3-rc.4')).toBe('1.2.3-rc.4');
  for (const raw of ['read-only', 'grok-daemon/1', '', '/a/b/2.3.4', 'error\n1.2.3']) {
    expect(await agentDisplayVersion('custom', raw)).toBeUndefined();
  }
});
