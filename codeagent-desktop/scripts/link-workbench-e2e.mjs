import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { _electron, chromium, expect } from '@playwright/test';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const require = createRequire(import.meta.url);
const root = path.resolve(fileURLToPath(new URL('../',import.meta.url)));
const scratch = await mkdtemp(path.join(tmpdir(),'link-workbench-e2e-'));
const env = {...process.env,CODEAGENT_DESKTOP_PROFILE_ROOT:path.join(scratch,'profiles'),CODEAGENT_DESKTOP_PROFILE:'link-test'};
delete env.ELECTRON_RUN_AS_NODE;
const real = process.argv.includes('--live-readonly');
const packagedExe = process.env.SAGE_CODE_TEST_EXECUTABLE;
if (!real) {
  env.AGENT_LINK_WINDOWS_STATE = path.join(scratch,'host');
  env.LOCALAPPDATA = path.join(scratch,'local');
}
const project = path.join(scratch,'orbit-web');
const git = (...args) => execFileSync('git',args,{cwd:project,encoding:'utf8',windowsHide:true});
const agents = ['codex','claude'].map(engine => ({key:engine+'-a',engine,project,enabled:true,running:true}));
const threadTitles = {codex:'修复搜索面板的键盘焦点',claude:'复核键盘交互'};
const threads = new Map(agents.map(a => [a.key,[{id:'shared-id',title:threadTitles[a.engine],at:'2026-12-01'}]]));
const requests = new Map();
const writes = [];
let server, app, page;
let registered = false;
let sharedSessions = true;
let dropReply = true;
let streamStep = 0;
const streamReply = ['我在核对键盘路径。','关闭搜索后，焦点已经回到原按钮。'];
const run = {taskId:'t',generation:'g',commandId:'c',state:'RUNNING',stop:true,
  requests:[{id:'q',title:'Apply test change?',method:'confirm',options:[],createdAt:'2026-12-01T00:00:00Z'}]};

function handle({operation,id,args = {}}) {
  if (operation === 'managedAgents') return registered ? agents : [];
  if (operation === 'sagePiStatus') return 'missing';
  const sessions = threads.get(id);
  assert(sessions,operation);
  if (operation === 'agentWorkbenchCapabilities') return {sharedSessions,models:[{modelRef:'fixture-model',efforts:['medium']}],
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
  rows[22] = {id:'23',role:'user',text:'关闭搜索后，键盘焦点到了哪里？'};
  rows[23] = {id:'24',role:'assistant',text:'焦点回到了页面顶层。可以保留触发按钮的引用，并补一个键盘测试。'};
  rows.splice(-4,4,
    {id:'25',role:'user',text:'按 Esc 关闭搜索面板后，让焦点回到打开它的按钮，并补一个回归测试。'},
    {id:'26',role:'assistant',kind:'tool_use',tool:'读取文件 · search.ts',text:'查看 closeSearch 和触发按钮的引用。'},
    {id:'27',role:'assistant',text:'搜索面板关闭时，原按钮仍在页面里。可以在关闭面板后恢复焦点。\n\n```ts\nsetOpen(false);\ntriggerRef.current?.focus();\n```'},
    {id:'28',role:'assistant',text:'键盘回归用例已通过。切换到右侧工作区可以核对这次提交包含的文件。'});
  const streamHere = id === 'codex-a' && args.sessionId === 'shared-id';
  if (streamHere && streamStep === 3) rows.push({id:'29',role:'assistant',text:streamReply.join('')});
  const end = args.before ? Number(args.before)-1 : rows.length;
  const start = args.after ? Number(args.after) : Math.max(0,end-20);
  const items = rows.slice(start,Math.min(end,start+20));
  const live = streamHere && streamStep > 0 && streamStep < 3 && !args.before;
  if (live) items.push({id:'live',role:'assistant',text:streamReply.slice(0,streamStep).join(''),seq:streamStep,done:false});
  return {schemaVersion:'worker-vendor-transcript/1',sessionId:args.sessionId,items,live,
    ...(start > 0 && args.after === undefined ? {before:String(start+1)} : {})};
}

async function fixtureHost() {
  await mkdir(project);
  git('init','--quiet','-b','main');
  git('config','user.name','wuzf');
  git('config','user.email','wuzhangf@gmail.com');
  git('config','commit.gpgSign','false');
  await writeFile(path.join(project,'search.ts'),'export const search = true;\n');
  await writeFile(path.join(project,'README.md'),'Other work.\n');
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
// Packaged builds disable the main-process inspector. Exercise their actual
// renderer through a loopback DevTools port and an isolated desktop profile.
async function launchPackaged(exe) {
  const child = spawn(exe,['--remote-debugging-address=127.0.0.1','--remote-debugging-port=0'],{
    cwd:path.dirname(exe),env,windowsHide:true,stdio:['ignore','ignore','pipe']
  });
  const exited = once(child,'exit');
  const lines = createInterface({input:child.stderr});
  try {
    const endpoint = await new Promise((resolve,reject) => {
      const timer = setTimeout(() => reject(new Error('Packaged renderer did not start')),25000);
      lines.on('line',line => {
        const url = line.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/)?.[1];
        if (url) { clearTimeout(timer); resolve(url); }
      });
      exited.then(() => {clearTimeout(timer); reject(new Error('Packaged app exited'));},
        error => {clearTimeout(timer); reject(error);});
    });
    const browser = await chromium.connectOverCDP(endpoint);
    const context = browser.contexts()[0];
    page = context.pages()[0] ?? await context.waitForEvent('page',{timeout:25000});
    app = {close:async () => {
      try { await page.close(); }
      finally {
        try { await Promise.race([exited, new Promise(resolve => setTimeout(resolve,3000).unref())]); }
        finally { if (child.exitCode === null) child.kill(); await exited; await browser.close(); }
      }
    }};
  } catch (error) {
    child.kill();
    await exited.catch(() => {});
    throw error;
  } finally { lines.close(); child.stderr.resume(); }
}
async function launch() {
  if (packagedExe) return launchPackaged(packagedExe);
  app = await _electron.launch({executablePath:require('electron'),args:[root],cwd:root,env,timeout:25000});
  page = await app.firstWindow();
}
async function expectWorkbench() {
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
  await expect(page.getByRole('heading',{name:threadTitles.codex})).toBeVisible();
  await button('读取更早的消息').click();
  await expect(page.locator('.history-button')).toHaveCount(0);
  await page.locator('.request-card').getByRole('button',{name:'确认',exact:true}).click();
  await expect(page.locator('.request-card')).toHaveCount(0);
  await button('停止本轮').click();
  await expect(button('停止本轮')).toHaveCount(0);
  if (process.env.LINK_CONVERSATION_SCREENSHOT) {
    const latest = page.getByRole('button',{name:/回到最新/});
    if (await latest.isVisible()) await latest.click();
    await expect(page.locator('.message').last()).toBeInViewport();
    await page.screenshot({path:process.env.LINK_CONVERSATION_SCREENSHOT});
  }
  await page.locator('.review-toggle').click();
  await button('暂存 search.ts').click();
  await page.getByLabel('提交说明',{exact:true}).fill('Add search');
  if (process.env.LINK_REVIEW_SCREENSHOT) {
    await page.locator('.review-file-select').filter({hasText:'search.ts'}).click();
    await expect(page.locator('.review-patch .diff-line.add')).toBeVisible();
    const jump = page.getByRole('button',{name:/回到最新/});
    if (await jump.isVisible()) await jump.click();
    await expect(page.locator('.message').filter({hasText:'键盘回归用例已通过'})).toBeInViewport();
    await page.screenshot({path:process.env.LINK_REVIEW_SCREENSHOT});
  }
  await button('提交已暂存的 1 个文件').click();
  await expect.poll(()=>git('status','--porcelain').trim()).toBe('?? README.md');
  assert.equal(git('show','HEAD:search.ts').trim(),'export const search = true;');
  await button('本轮变更').click();
  await page.locator('.workspace-review .diff-line.add').click();
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue(/demo\.ts:9/);
  await button('关闭变更').click();
  await page.getByLabel('消息',{exact:true}).fill('codex draft');
  await page.getByRole('button',{name:'执行记录',exact:true}).click();
  await expect(page.getByRole('button',{name:'执行记录',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue('codex draft');
  streamStep = 1;
  await page.getByRole('button',{name:'刷新 Link 连接和会话'}).click();
  const live = page.locator('.message[data-writing]');
  await expect(live).toContainText(streamReply[0]);
  streamStep = 2;
  await expect(live).toContainText(streamReply.join(''));
  streamStep = 3;
  await expect(page.locator('[data-vrow-id="29"]')).toContainText(streamReply.join(''));
  await expect(live).toHaveCount(0);
  await expect(page.locator('.content-renderer').filter({hasText:streamReply.join('')})).toHaveCount(1);
  const size = await page.evaluate(() => ({width:innerWidth,height:innerHeight}));
  await page.setViewportSize({width:740,height:size.height});
  await button('工作区导航').click();
  await expect(button('新会话')).toBeVisible();
  await button('收起导航').click({position:{x:650,y:100}});
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue('codex draft');
  await page.setViewportSize(size);
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox',{name:'搜索会话、Agent 或操作'}).fill(threadTitles.codex);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await button('Claude Code').click();
  await page.locator('.session-row').click();
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue('');
  await button('Codex').click();
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue('codex draft');
  await button('全部 Agent').click();
  await button('新会话').click();
  await page.locator('.target-picker').getByRole('button',{name:/Claude Code/}).click();
  await expect(page.getByRole('heading',{name:'从哪里开始？'})).toBeVisible();
  await expect(page.getByLabel('消息',{exact:true})).toBeFocused();
  if (process.env.LINK_DRAFT_SCREENSHOT) await page.screenshot({path:process.env.LINK_DRAFT_SCREENSHOT});
  await button('了解项目').click();
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue(/项目.*入口/);
  await expect(page.getByLabel('消息',{exact:true})).toBeFocused();
  assert.equal(writes.length,0);
  await button('切换深色主题').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue(/项目.*入口/);
  await page.getByLabel('模型',{exact:true}).selectOption('fixture-model');
  await page.getByLabel('推理强度').selectOption('medium');
  await page.getByLabel('消息',{exact:true}).fill('New Claude thread');
  await button('发送').click();
  await expect(button('用原请求重试')).toBeVisible();
  await app.close();
  await launch();
  await expectWorkbench();
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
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
  await launch();
  if (!real) {
    await expect(page.getByRole('button',{name:'查看官方下载页'})).toBeVisible({timeout:25000});
    if (process.env.LINK_SETUP_SCREENSHOT) await page.screenshot({path:process.env.LINK_SETUP_SCREENSHOT});
    await fixtureHost();
    await page.getByRole('button',{name:'重新连接'}).click();
    await expect(page.getByRole('heading',{name:'添加第一个工作区'})).toBeVisible();
    registered = true;
    const reconnect = page.getByRole('button',{name:'重新连接'});
    for (const agent of agents) { agent.enabled = false; agent.running = false; }
    await reconnect.click();
    await expect(page.getByText(/在 Agent Link 中启用这个 Agent/)).toBeVisible();
    for (const agent of agents) agent.enabled = true;
    await reconnect.click();
    await expect(page.getByText(/这个工作区的 Worker 未运行/)).toBeVisible();
    sharedSessions = false;
    for (const agent of agents) agent.running = true;
    await reconnect.click();
    await expect(page.getByText(/这个 Agent 未提供共享会话/)).toBeVisible();
    sharedSessions = true;
    await reconnect.click();
  }
  await expectWorkbench();
  if (real) {
    // Read from an existing history only; do not log its title, path or body.
    const rows = page.locator('.session-row');
    await rows.first().click({timeout:45000});
    await expect(page.locator('.message,.activity').first()).toBeVisible({timeout:30000});
    console.log('Live Host: catalog, session list and transcript rendered.');
  } else {
    await exercise();
    console.log('Fixture passed: setup, history, approvals, Git, stream settlement, narrow layout, editable starters, themes, drafts and continuation.');
  }
} finally {
  if (app) await app.close();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  if (path.dirname(scratch) === path.resolve(tmpdir()) && path.basename(scratch).startsWith('link-workbench-e2e-'))
    await rm(scratch,{recursive:true,force:true,maxRetries:3,retryDelay:200});
}
