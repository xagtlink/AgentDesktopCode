import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = join(tmpdir(), 'link-transcript-' + randomUUID());
const whoami = join(process.env.SystemRoot, 'System32', 'whoami.exe');
const sid = execFileSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).match(/S-1-[\d-]+/)[0];
const instance = createHash('sha256').update(sid + '\n' + root.toUpperCase()).digest('hex').slice(0, 24).toUpperCase();
const first = 'FIRST-SMOKE-MESSAGE', next = 'NEXT-SMOKE-MESSAGE';
const item = (id, text) => ({id, role: 'assistant', text});
const pipe = createServer(socket => {
  let buffer = Buffer.alloc(0);
  socket.on('data', data => {
    buffer = Buffer.concat([buffer, data]);
    if (buffer.length < 4 || buffer.length < 4 + buffer.readUInt32LE(0)) return;
    const request = JSON.parse(buffer.subarray(4));
    const page = request.args?.after ? [item('1', first), item('2', next)] : [item('1', first)];
    const body = Buffer.from(JSON.stringify({ ok: true,
      data: request.operation === 'managedAgents' ? [] : {live:false,items:page} }));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(body.length);
    socket.end(Buffer.concat([prefix, body]));
  });
});
await new Promise((resolve, reject) => pipe.once('error', reject).listen('\\\\.\\pipe\\Steercrew.AgentLink.' + instance, resolve));
const tui = spawn(resolve(process.argv[2]), ['--agent','fixture','--session','fixture-1'],
  {env: {...process.env, AGENT_LINK_WINDOWS_STATE:root}, windowsHide:true, stdio:['pipe','pipe','pipe']});
const exited = new Promise(resolve => tui.once('exit', resolve));
let output = '', timer;
try {
  await new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Transcript did not render its incremental page')), 12000);
    tui.once('error', reject);
    tui.once('exit', () => reject(new Error('Transcript exited before it rendered')));
    tui.stdout.on('data', data => {
      output += data.toString();
      if (output.includes(next)) resolve();
    });
  });
  assert.equal(output.split(first).length - 1, 1);
  assert.equal(output.split(next).length - 1, 1);
  console.log('Windows TUI: first page and overlapping incremental page rendered once.');
} finally {
  clearTimeout(timer);
  tui.kill();
  await exited;
  pipe.close();
}
