// Imported only by the disposable bridge process. Do not probe installed CLIs,
// inspect real processes, open desktop URLs, or inherit a user's model profile.
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

if (
  !process.env.QA_ENGINE ||
  process.env.PATH !== process.env.HOME ||
  !process.env.HOME?.includes('session-offline-')
)
  throw Error('Expected isolated test environment');
const cli = fileURLToPath(new URL('./vendor.mjs', import.meta.url));
const spawn = child.spawn;
child.execFileSync = (cmd, args = []) => {
  if (cmd === 'ps')
    return args.includes('comm=')
      ? '/Applications/Claude.app/Contents/MacOS/Claude\n/Applications/ChatGPT.app/Contents/MacOS/ChatGPT\n'
      : '';
  if (args.includes('--version')) return 'offline-v1';
  if (args.join(' ') === 'debug models')
    return JSON.stringify({
      models: [
        {
          slug: 'gpt-5.6-luna',
          display_name: 'GPT-5.6-Luna',
          visibility: 'list',
          supported_in_api: true,
          default_reasoning_level: 'medium',
          supported_reasoning_levels: [{ effort: 'medium' }],
        },
      ],
    });
  throw Error('Unexpected external probe in offline bridge');
};
child.spawn = (cmd, args, options) => {
  if (cmd !== process.execPath) throw Error('Unexpected executable in offline bridge');
  return spawn(process.execPath, [cli, ...args], options);
};
syncBuiltinESMExports();
