// Minimal vendor boundary. The bridge must supply the prompt, context and
// original native ID itself. Never fetch context from the expected test data.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
if (
  !process.env.QA_ENGINE ||
  process.env.PATH !== process.env.HOME ||
  !process.env.HOME?.includes('session-offline-')
)
  throw Error('Expected isolated test environment');
const { HOME: home, QA_ENGINE: engine } = process.env;
const args = process.argv.slice(2);
const flag = (key) => (args.includes(key) ? args[args.indexOf(key) + 1] : undefined);
const codex = engine.startsWith('codex');
const desktop = engine.endsWith('-desktop');
const bot = args[0]?.endsWith('bot-turn.mjs') ? JSON.parse(readFileSync(0, 'utf8')) : undefined;
const resume = bot ? bot.sessionId : codex ? (desktop ? flag('--session') : flag('resume')) : flag('--resume');
const prompt = bot ? bot.prompt : codex ? (desktop ? flag('--prompt') : args[resume ? 3 : 1]) : flag('-p');
const sessionId = resume || randomUUID();
const dir = codex ? join(home, '.codex', 'sessions') : join(home, '.claude', 'projects', 'qa');
mkdirSync(dir, { recursive: true });
const file = join(dir, (codex ? 'rollout-' : '') + sessionId + '.jsonl');
if (resume && !existsSync(file)) throw Error('Unknown session');
const history = resume ? readFileSync(file, 'utf8') : '';
const marker = /ANCHOR-([a-f0-9-]{36})/.exec(history + prompt)?.[1];
const action = prompt.includes('QA_HANDOFF')
  ? 'HANDOFF'
  : /QA_(NEW|RESUME|SIDE|SCHEDULE|BOT|FOLLOW|STOP|FAIL)/.exec(prompt.split('SESSION-TRANSCRIPT>>>').at(-1))?.[1];
const text = [engine, action, marker ?? 'missing'].join('/');
const model = bot?.model ?? flag('--model');
const effort =
  bot?.effort ?? flag('--effort') ?? args.find((v) => v.startsWith('model_reasoning_effort='))?.split('=')[1];
appendFileSync(
  join(home, 'calls.jsonl'),
  JSON.stringify({ engine, sessionId, action, model, effort, resume }) + '\n',
);
const cwd = process.cwd();
const append = (row) =>
  appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...row }) + '\n');
if (codex && !resume)
  append({
    type: 'session_meta',
    payload: { id: sessionId, cwd, originator: desktop ? 'Codex Desktop' : 'codex_exec' },
  });
const record = (role, value) =>
  append(
    codex
      ? { type: 'response_item', payload: { type: 'message', role, content: [{ text: value }] } }
      : { type: role, sessionId, cwd, message: { role, content: [{ type: 'text', text: value }] } },
  );
const emit = (row) => console.log(JSON.stringify(row));
record('user', prompt);
if (action === 'FAIL') process.exitCode = 1;
else if (action === 'STOP') setTimeout(() => process.exit(1), 30000);
else {
  record('assistant', text);
  if (!codex) {
    emit({ type: 'system', subtype: 'init', session_id: sessionId, model });
    emit({ type: 'assistant', message: { model, content: [{ type: 'text', text }] } });
    emit({ type: 'result', subtype: 'success', session_id: sessionId, result: text });
  } else if (desktop) {
    emit({ type: 'init', session_id: sessionId });
    emit({ type: 'queued' });
    emit({ type: 'turn_started' });
    emit({ type: 'delta', text });
    emit({ type: 'result', subtype: 'success', session_id: sessionId, result: text });
  } else {
    emit({ type: 'thread.started', thread_id: sessionId });
    emit({ type: 'item.completed', item: { type: 'agent_message', text } });
    emit({ type: 'turn.completed' });
  }
}
