import '../../runtime/await-parent.mjs';
import { pathToFileURL } from 'node:url';

// Enter the Windows Job before loading Pi. This is the Node entry point:
// Pi's git and model children must not inherit a stdin gate via execArgv.
process.argv.splice(1, 1);
await import(pathToFileURL(process.argv[1]).href);
process.stdin.once('end', () => process.emit('SIGTERM'));
process.stdin.resume();
