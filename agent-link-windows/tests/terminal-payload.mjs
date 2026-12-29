import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const { loadHostTerminal } = await import(pathToFileURL(resolve(process.argv[2])));
const cwd = mkdtempSync(join(tmpdir(), 'link 终端 '));
assert.equal(process.env.DEVICE_GATEWAY_WINDOWS_LINK, '1');
assert.equal(process.env.DEVICE_GATEWAY_HOST_TERMINAL, '1');
delete process.env.DEVICE_GATEWAY_HOST_TERMINAL;
assert.equal(await loadHostTerminal(true, cwd), undefined);
process.env.DEVICE_GATEWAY_HOST_TERMINAL = '1';
assert.equal(await loadHostTerminal(false, cwd), undefined);
const service = await loadHostTerminal(true, cwd);
assert.ok(service, 'Windows gateway could not load the packaged terminal');
const owner = new URLSearchParams({ principal: '1'.repeat(64) });
const request = { mode: 'pty', cols: 80, rows: 24, requestKey: 'release-smoke' };
const open = () => service.handle('POST', [], request, owner);
const session = await open();
const call = (method, action, body, query = owner) => service.handle(method, [session.terminalId, action], body, query);
let cursor = 0, output = '';
function read() {
  const query = new URLSearchParams(owner);
  query.set('since', String(cursor));
  const page = call('GET', 'events', undefined, query);
  for (const event of page.items) {
    if (event.data.includes('\x1b[6n')) call('POST', 'input', { data: '\x1b[1;1R' });
    output += event.data;
    cursor = event.seq;
  }
  return page;
}
async function waitFor(pattern) {
  const end = performance.now() + 15000;
  do {
    read();
    const match = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').match(pattern);
    if (match) return match;
    await delay(60);
  } while (performance.now() < end);
  throw new Error('Missing terminal output for ' + pattern);
}
async function waitForExit(pid) {
  for (let step = 0; step < 60; step++) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    await delay(75);
  }
  assert.fail('Test process is still running: ' + pid);
}

const originalNow = Date.now;
try {
  assert.equal(session.cwd, cwd);
  assert.equal((await open()).terminalId, session.terminalId);
  call('POST', 'resize', { cols: 100, rows: 28 });
  await waitFor(/PS /);
  const command = { data: "$n++; Write-Output ('值=' + $n + ';PID=' + $PID + ';')\r", inputSeq: 1, inputId: 'first' };
  await call('POST', 'input', command); // discard this reply as if the phone lost its connection
  assert.equal(read().lastInputId, 'first');
  assert.equal((await call('POST', 'input', command)).inputSeq, 1);
  await assert.rejects(call('POST', 'input', { ...command, data: 'different' }), /TERMINAL_INPUT_CONFLICT/);
  const [, shellPid] = await waitFor(/值=1;PID=(\d+);/);
  await call('POST', 'input', { data: "Write-Output ('CHECK=' + $n + ';'); Start-Sleep -Seconds 45\r", inputSeq: 2, inputId: 'second' });
  await waitFor(/CHECK=1;/);
  output = '';
  await call('POST', 'input', { data: '\x03' });
  await waitFor(/PS .*>/);
  const executable = process.execPath.replaceAll("'", "''");
  writeFileSync(join(cwd, 'foreground.cjs'), "console.log('CHILD='+process.pid+';');setTimeout(()=>{},45000)");
  await call('POST', 'input', { data: "& '" + executable + "' foreground.cjs\r" });
  const [, childPid] = await waitFor(/CHILD=(\d+);/);

  // A foreground viewer keeps the shell alive even without keyboard input.
  let offset = 0;
  Date.now = () => originalNow() + offset;
  for (let i = 0; i < 4; i++) {
    offset += 10 * 60_000;
    assert.equal(read().alive, true);
    assert.equal(read().closing, false);
  }
  assert.equal((await call('POST', 'close', {})).closed, true);
  const ended = read();
  assert.equal(ended.alive, false);
  assert.equal(ended.closing, false);
  await Promise.all([waitForExit(Number(shellPid)), waitForExit(Number(childPid))]);
  const idle = await service.handle('POST', [], { ...request, requestKey: 'detached' }, owner);
  offset += 31 * 60_000;
  const listing = service.handle('GET', [], undefined, owner);
  assert.ok(listing.items.some(item => item.terminalId === idle.terminalId && (!item.alive || item.closing)));
  await service.handle('POST', [idle.terminalId, 'close'], {}, owner);
} finally {
  Date.now = originalNow;
  for (const item of service.handle('GET', [], undefined, owner).items) {
    if (item.alive) await service.handle('POST', [item.terminalId, 'close'], {}, owner);
  }
  try { unlinkSync(join(cwd, 'foreground.cjs')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (let attempt = 0; ; attempt++) {
    try { rmdirSync(cwd); break; }
    catch (error) {
      if (error.code !== 'EBUSY' || attempt === 40) throw error;
      await delay(100);
    }
  }
}
console.log('Windows PTY passed: reconnect, input receipts, Unicode, Ctrl+C, idle expiry and process exit.');
