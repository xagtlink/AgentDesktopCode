import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { _electron, expect } from '@playwright/test';

const require = createRequire(import.meta.url);
const root = path.resolve(fileURLToPath(new URL('../',import.meta.url)));
const scratch = await mkdtemp(path.join(tmpdir(),'link-workbench-e2e-'));
const env = {...process.env,CODEAGENT_DESKTOP_PROFILE_ROOT:path.join(scratch,'profiles'),CODEAGENT_DESKTOP_PROFILE:'link-test'};
delete env.ELECTRON_RUN_AS_NODE;
const real = process.argv.includes('--live-readonly');
const agents = ['codex','claude'].map(engine => ({key:engine+'-a',engine,project:'C:\\Example',enabled:true,running:true}));
const threads = new Map(agents.map(a => [a.key,[{id:'shared-id',title:a.engine+' history',at:'2026-12-01'}]]));
const requests = new Map();
const writes = [];
let server, app, page;
let dropReply = true;
const run = {taskId:'t',generation:'g',commandId:'c',state:'RUNNING',stop:true,
  requests:[{id:'q',title:'Apply test change?',method:'confirm',options:[],createdAt:'2026-12-01T00:00:00Z'}]};

function handle({operation,id,args = {}}) {
  if (operation === 'managedAgents') return agents;
  const sessions = threads.get(id);
  assert(sessions);
  if (operation === 'agentWorkbenchCapabilities') return {sharedSessions:true,models:[{modelRef:'fixture-model',efforts:['medium']}],
    controls:id === 'codex-a',review:id === 'codex-a'};
  if (operation === 'agentWorkbenchRun') return {sessionId:args.sessionId,run};
  if (operation === 'agentWorkbenchReview') return {sessionId:args.sessionId,turnId:'turn',turns:[{id:'turn',at:'2026-12-01'}],
    files:[{path:'demo.ts',kind:'update',patch:'@@ -9 +9 @@\n-old\n+new'}]};
  if (operation === 'agentWorkbenchAction') {
    assert.equal(args.taskId,run.taskId);
    assert.equal(args.commandId,run.commandId);
    assert.equal(args.generation,run.generation);
    if (args.kind === 'respond') {
      assert.equal(args.inputId,'q'); assert.equal(args.answer,'yes'); run.requests=[];
      return {taskId:'t',requestKey:args.requestKey,state:'ACKNOWLEDGED',inputRequestId:'q'};
    }
    assert.equal(args.kind,'stop'); run.stop=false; run.state='CANCELLED';
    return {taskId:'t',requestKey:args.requestKey,state:'APPLIED'};
  }
  if (operation === 'agentSessionList') return {items:sessions};
  if (operation === 'agentSessionSend' || operation === 'agentWorkbenchSend') {
    writes.push({id,...args});
    if (!requests.has(args.requestKey)) {
      const taskId = 'task-' + requests.size;
      requests.set(args.requestKey,{taskId});
      if (!args.sessionId) sessions.unshift({id:'created-session',title:args.text,at:'2026-12-02',taskId});
    }
    return requests.get(args.requestKey);
  }
  assert.equal(operation,'agentSessionTranscript');
  const rows = Array.from({length:28},(_,i) => ({id:String(i+1),role:'assistant',text:id+' message '+(i+1)}));
  const end = args.before ? Number(args.before)-1 : rows.length;
  const start = args.after ? Number(args.after) : Math.max(0,end-20);
  const items = rows.slice(start,Math.min(end,start+20));
  return {schemaVersion:'worker-vendor-transcript/1',sessionId:args.sessionId,items,
    ...(start > 0 && args.after === undefined ? {before:String(start+1)} : {})};
}

async function fixtureHost() {
  env.AGENT_LINK_WINDOWS_STATE = path.join(scratch,'host');
  const user = execFileSync(path.join(process.env.SystemRoot,'System32','whoami.exe'),['/user','/fo','csv','/nh'],{encoding:'utf8',windowsHide:true});
  const sid = user.match(/"(S-1-[\d-]+)"\s*$/i)[1];
  const instance = createHash('sha256').update(sid+'\n'+env.AGENT_LINK_WINDOWS_STATE.toUpperCase()).digest('hex').slice(0,24).toUpperCase();
  server = createServer(socket => {
    let bytes = Buffer.alloc(0);
    socket.on('error',() => {});
    socket.on('data',chunk => {
      bytes = Buffer.concat([bytes,chunk]);
      if (bytes.length < 4 || bytes.length < bytes.readUInt32LE()+4) return;
      const request = JSON.parse(bytes.toString('utf8',4));
      const data = handle(request);
      if (['agentSessionSend','agentWorkbenchSend'].includes(request.operation) && dropReply) { dropReply = false; socket.destroy(); return; }
      const body = Buffer.from(JSON.stringify({ok:true,data}));
      const prefix = Buffer.alloc(4);
      prefix.writeUInt32LE(body.length);
      socket.write(prefix);
      setImmediate(() => socket.end(body));
    });
  });
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen('\\\\.\\pipe\\Steercrew.AgentLink.'+instance,resolve);
  });
}
async function launch() {
  app = await _electron.launch({executablePath:require('electron'),args:[root],cwd:root,env,timeout:25000});
  page = await app.firstWindow();
  await expect(page.getByRole('group',{name:'选择 Agent'})).toBeVisible({timeout:25000});
  await expect(page).toHaveTitle('Sage Code');
  await expect(page.locator('.brand')).toHaveText('Sage Code');
  assert.equal(await page.evaluate(() => typeof window.codeAgentDesktop),'undefined');
}
async function exercise() {
  const button = name => page.getByRole('button',{name,exact:true});
  await button('Codex').click();
  await expect(page.locator('.session-row')).toHaveCount(1);
  await page.locator('.session-row').click();
  await expect(page.getByRole('heading',{name:'codex history'})).toBeVisible();
  await button('读取更早的消息').click();
  await expect(page.locator('.history-button')).toHaveCount(0);
  await page.locator('.request-card').getByRole('button',{name:'确认',exact:true}).click();
  await expect(page.locator('.request-card')).toHaveCount(0);
  await button('停止本轮').click();
  await expect(button('停止本轮')).toHaveCount(0);
  await button('轮次变更').click();
  await page.locator('.diff-line.add').click();
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue(/demo\.ts:9/);
  await button('关闭变更').click();
  await page.getByLabel('消息',{exact:true}).fill('codex draft');
  await button('Claude Code').click();
  await page.locator('.session-row').click();
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue('');
  await button('Codex').click();
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue('codex draft');
  await button('全部 Agent').click();
  await button('新会话').click();
  await page.locator('.target-picker').getByRole('button',{name:/Claude Code/}).click();
  await page.getByLabel('模型',{exact:true}).selectOption('fixture-model');
  await page.getByLabel('推理强度').selectOption('medium');
  await page.getByLabel('消息',{exact:true}).fill('New Claude thread');
  await button('发送').click();
  await expect(button('用原请求重试')).toBeVisible();
  await app.close();
  await launch();
  await expect(button('用原请求重试')).toBeVisible();
  assert.equal(writes.length,1);
  await button('用原请求重试').click();
  await expect(page.getByRole('heading',{name:'New Claude thread',exact:true})).toBeVisible({timeout:15000});
  assert.equal(writes.length,2);
  assert.deepEqual(writes[0],writes[1]);
  assert.equal(writes[0].model,'fixture-model'); assert.equal(writes[0].effort,'medium');
  assert.equal(writes[0].id,'claude-a');
  await page.getByLabel('消息',{exact:true}).fill('Follow up');
  await button('发送').click();
  await expect.poll(() => writes.length).toBe(3);
  assert.equal(writes[2].id,'claude-a');
  assert.equal(writes[2].sessionId,'created-session');
  assert.notEqual(writes[2].requestKey,writes[0].requestKey);
  if (process.env.LINK_FIXTURE_SCREENSHOT) await page.screenshot({path:process.env.LINK_FIXTURE_SCREENSHOT});
}

try {
  if (!real) await fixtureHost();
  await launch();
  if (real) {
    // Read from an existing history only; do not log its title, path or body.
    const rows = page.locator('.session-row');
    await rows.first().click({timeout:20000});
    await expect(page.locator('.message,.activity').first()).toBeVisible({timeout:20000});
    console.log('Live Host: catalog, session list and transcript rendered.');
  } else {
    await exercise();
    console.log('Fixture: filter, pagination, draft isolation, restart, lost receipt, creation and continuation passed.');
  }
} finally {
  if (app) await app.close();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  if (path.dirname(scratch) === path.resolve(tmpdir()) && path.basename(scratch).startsWith('link-workbench-e2e-'))
    await rm(scratch,{recursive:true,force:true,maxRetries:3,retryDelay:200});
}
