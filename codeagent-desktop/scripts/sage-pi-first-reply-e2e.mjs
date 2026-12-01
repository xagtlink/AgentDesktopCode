import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';

// Runs either against installed Windows products or candidate installer images.
// A new Link identity and desktop profile isolate each run from the owner's data.
const code = process.env.SAGE_CODE_TEST_EXECUTABLE;
const link = process.env.SAGE_LINK_TEST_HOST;
if (!code || !link || !process.env.MODEL_NAME || !process.env.MODEL_API_KEY || !process.env.MODEL_BASE_URL)
  throw new Error('Specify the Sage Code executable, Link Host executable, and model environment.');
const parent = process.env.SAGE_CODE_EVIDENCE_DIR ?? tmpdir();
await mkdir(parent, {recursive:true});
const root = await mkdtemp(path.join(parent,'sage-'));
const tray = process.env.SAGE_LINK_FRESH_USER_APP;
const state = tray ? path.join(process.env.LOCALAPPDATA,'Steercrew','AgentLink') : path.join(root,'link');
const env = {...process.env};
if (tray) {
  if (existsSync(state) || env.AGENT_LINK_WINDOWS_STATE || env.CODEAGENT_DESKTOP_PROFILE_ROOT)
    throw new Error('Installed-product acceptance requires a new Windows user with no Link state.');
} else {
  await mkdir(state);
  await writeFile(path.join(state,'disabled'),'');
  Object.assign(env,{AGENT_LINK_WINDOWS_STATE:state,CODEAGENT_DESKTOP_PROFILE_ROOT:path.join(root,'desktop'),
    CODEAGENT_DESKTOP_PROFILE:'first-reply'});
}
delete env.ELECTRON_RUN_AS_NODE;
const host = spawn(tray ?? link,tray ? ['--background'] : [],{env,windowsHide:true,stdio:'ignore'});
const desktopEnv = {...env};
for (const key of ['MODEL_API_KEY','LLM_HEADER_x_opencode_session']) delete desktopEnv[key];
const marker = 'SAGE-'+randomUUID().slice(0,8);
let child, browser, page;
async function open() {
  child = spawn(code,['--remote-debugging-address=127.0.0.1','--remote-debugging-port=0'],
    {env:desktopEnv, windowsHide:true,stdio:['ignore','ignore','pipe']});
  const lines = createInterface({input:child.stderr});
  try {
    const endpoint = await new Promise((resolve,reject) => {
      const timer = setTimeout(()=>reject(new Error('Desktop renderer did not start')),60000);
      child.once('exit',()=>{clearTimeout(timer);reject(new Error('Desktop exited before connecting'));});
      lines.on('line',line=>{
        const url=line.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/)?.[1];
        if(url){clearTimeout(timer);resolve(url);}
      });
    });
    browser = await chromium.connectOverCDP(endpoint);
    const context = browser.contexts()[0];
    page = context.pages()[0] ?? await context.waitForEvent('page');
  } finally {lines.close();child.stderr.resume();}
}
async function close() {
  if (!child) return;
  const exited = child.exitCode === null ? once(child,'exit') : Promise.resolve();
  if (browser) {await page?.close().catch(()=>{});await browser.close().catch(()=>{});}
  await Promise.race([exited,delay(3000)]);
  if (child.exitCode === null) child.kill();
  await exited;
  child = browser = page = null;
}
try {
  await open();
  const enable = page.getByRole('button',{name:'启用本机 Sage Pi',exact:true});
  await enable.click({timeout:90000});
  await page.getByRole('button',{name:'Sage Pi',exact:true}).click({timeout:180000});
  await page.getByRole('button',{name:'新会话',exact:true}).click();
  await page.getByRole('textbox',{name:'消息'}).fill('Reply exactly '+marker+'. Do not use tools.');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  const reply = () => page.locator('.message.from-agent').filter({hasText:marker});
  await reply().waitFor({timeout:150000});
  await page.screenshot({path:path.join(root,'first-reply.png')});
  await close();
  await open();
  await page.getByRole('button',{name:'Sage Pi',exact:true}).click({timeout:45000});
  await page.locator('.session-row').first().click();
  await reply().waitFor({timeout:30000});
  const db = new DatabaseSync(path.join(state,'sage-pi','state','ledger.sqlite'),{readOnly:true});
  let task;
  try {task = JSON.parse(db.prepare('SELECT value FROM tasks').get().value);} finally {db.close();}
  assert.equal(task.engineId,'sage-pi');
  assert.equal(task.configuredModel,process.env.MODEL_NAME);
  assert(task.publicMessages.some(m=>m.role==='assistant' && m.text.trim()===marker));
  const result = {engine:task.engineId,model:task.configuredModel,taskId:task.taskId,reply:marker,reopened:true};
  await writeFile(path.join(root,'evidence.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify(result));
  if (process.env.SAGE_APPROVAL_TEST_CONFIG) {
    assert(!tray,'Use the isolated QA Link profile for cross-device approval testing');
    const {checkPhoneApproval}=await import('./sage-pi-approval-e2e.mjs');
    await checkPhoneApproval({page,state,root,config:process.env.SAGE_APPROVAL_TEST_CONFIG,
      reopen:async()=>{await close();await open();return page;}});
  }
} catch (error) {
  if (page) {
    await page.screenshot({path:path.join(root,'failure.png')}).catch(()=>{});
    console.error('Desktop status:',await page.locator('.link-setup,.link-notice,.rail-note,.composer small').allTextContents().catch(()=>[]));
  }
  console.error('Evidence directory:',root);
  throw error;
} finally {
  await close();
  if (tray) host.unref();
  else {
    const stop = spawn(link,['--stop'],{env,windowsHide:true,stdio:'ignore'});
    await Promise.race([once(stop,'exit'),delay(12000)]);
    if (host.exitCode === null) {
      await Promise.race([once(host,'exit'),delay(12000)]);
      if (host.exitCode === null) host.kill();
    }
  }
}
