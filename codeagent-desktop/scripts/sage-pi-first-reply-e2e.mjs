import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
const funding = process.env.SAGE_PI_TEST_FUNDING ?? 'environment';
const initialModel = funding === 'member'
  ? process.env.SAGE_PI_TEST_MEMBER_MODEL ?? process.env.MODEL_NAME : process.env.MODEL_NAME;
const switchToCustom = funding === 'member' && process.env.SAGE_PI_TEST_SWITCH_CUSTOM === '1';
if (!['environment','custom','member'].includes(funding) || !code || !link || !initialModel ||
    ((funding !== 'member' || switchToCustom) && (!process.env.MODEL_NAME || !process.env.MODEL_API_KEY || !process.env.MODEL_BASE_URL)))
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
if (funding !== 'environment') {
  for (const name of ['MODEL_BASE_URL','MODEL_NAME','MODEL_DEFAULT_MODEL','MODEL_API_KEY','LLM_HEADER_x_opencode_session'])
    delete env[name];
}
const startHost = () => spawn(tray ?? link,tray ? ['--background'] : [],{env,windowsHide:true,stdio:'ignore'});
let host = startHost();
const desktopEnv = {...env};
for (const key of ['MODEL_API_KEY','LLM_HEADER_x_opencode_session']) delete desktopEnv[key];
const marker = 'SAGE-'+randomUUID().slice(0,8);
let child, browser, page;
async function open() {
  child = spawn(code,['--agent-link','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0'],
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
async function stopHost() {
  const stop = spawn(link,['--stop'],{env,windowsHide:true,stdio:'ignore'});
  await Promise.race([once(stop,'exit'),delay(12000)]);
  if (host.exitCode !== null) return;
  const exited = once(host,'exit');
  await Promise.race([exited,delay(12000)]);
  if (host.exitCode === null) host.kill();
  await exited;
}
async function customModel(form) {
  await form.getByRole('radio',{name:'自己的模型'}).check();
  await form.getByLabel('接口地址').fill(process.env.MODEL_BASE_URL);
  await form.getByLabel('模型名称').fill(process.env.MODEL_NAME);
  await form.getByLabel('API 密钥').fill(process.env.MODEL_API_KEY);
  if (new URL(process.env.MODEL_BASE_URL).hostname==='opencode.ai')
    await form.getByLabel('OpenCode 会话标识').fill(process.env.LLM_HEADER_x_opencode_session);
}
try {
  await open();
  if (funding === 'environment') {
    await page.getByRole('button',{name:'启用本机 Sage Pi',exact:true}).click({timeout:90000});
  } else {
    const form = page.getByRole('form',{name:'Sage Pi 模型设置'});
    await form.waitFor({timeout:90000});
    if (funding === 'custom') {
      await customModel(form);
    } else {
      await form.getByRole('button',{name:'登录会员',exact:true}).click();
      const code = form.locator('strong');
      await code.waitFor({timeout:45000});
      if (process.send) process.send({memberUserCode:await code.innerText()});
      if (process.env.SAGE_TEST_DEVICE_CODE_FILE)
        await writeFile(process.env.SAGE_TEST_DEVICE_CODE_FILE,await code.innerText(),{flag:'wx'});
      await form.getByLabel('会员模型').selectOption(initialModel,{timeout:120000});
    }
    await page.screenshot({path:path.join(root,'model-setup.png'),mask:[form.locator('input[type=password],strong')],maskColor:'#35414a'});
    await form.getByRole('button',{name:'保存并启用 Sage Pi'}).click();
  }
  await page.getByRole('button',{name:'Sage Pi',exact:true}).click({timeout:420000});
  await page.getByRole('button',{name:'新会话',exact:true}).click();
  const checkLive = process.env.SAGE_PI_TEST_LIVE_REPLY === '1';
  if (checkLive) {
    await page.evaluate(() => {
      const lengths = new Set();
      const observer = new MutationObserver(() => {
        const row = document.querySelector('.message.from-agent[data-writing]');
        const length = row?.querySelector(':scope > :not(small)')?.textContent?.trim().length;
        if (length) lengths.add(length);
      });
      observer.observe(document.body,{childList:true,subtree:true,characterData:true});
      window.readLiveLengths = () => { observer.disconnect(); return [...lengths]; };
    });
  }
  const prompt = checkLive
    ? 'Write 350 words about how leaves change color, then finish with the exact marker '+marker+'. Do not use tools.'
    : 'Reply exactly '+marker+'. Do not use tools.';
  await page.getByRole('textbox',{name:'消息'}).fill(prompt);
  await page.getByRole('button',{name:'发送',exact:true}).click();
  const reply = () => page.locator('[data-vrow-id]:not([data-vrow-id="live"]) .message.from-agent').filter({hasText:marker});
  await reply().waitFor({timeout:150000});
  const liveLengths = checkLive ? await page.evaluate(() => window.readLiveLengths()) : [];
  if (checkLive) assert(liveLengths.length >= 2,'Expected multiple visible lengths before the durable reply');
  if (funding === 'custom') assert.match(await page.locator('.thread-head').innerText(), /自配模型/);
  await page.screenshot({path:path.join(root,'first-reply.png')});
  await close();
  const restartLink = funding !== 'environment' && !tray;
  if (restartLink) {await stopHost();host = startHost();}
  await open();
  await page.getByRole('button',{name:'Sage Pi',exact:true}).click({timeout:45000});
  await page.locator('.session-row').first().click();
  await reply().waitFor({timeout:30000});
  if (restartLink) {
    const projection = await page.evaluate(()=>window.agentLink.sagePiModel());
    assert(projection.ok && projection.data.mode === funding && projection.data.model === initialModel);
    assert(Object.keys(projection.data).every(k=>['mode','model','endpoint'].includes(k)));
    if (funding === 'custom') {
      const sealed = await readFile(path.join(state,'sage-pi','model.dpapi'));
      const browserData = await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]));
      for (const secret of [process.env.MODEL_API_KEY,process.env.LLM_HEADER_x_opencode_session].filter(Boolean)) {
        assert(!sealed.includes(Buffer.from(secret)) && !browserData.includes(secret),'Model credential persisted in clear');
      }
    }
  }
  const db = new DatabaseSync(path.join(state,'sage-pi','state','ledger.sqlite'),{readOnly:true});
  let task;
  try {task = JSON.parse(db.prepare('SELECT value FROM tasks').get().value);} finally {db.close();}
  assert.equal(task.engineId,'sage-pi');
  assert.equal(task.configuredModel,initialModel);
  const matching = task.publicMessages.filter(m=>m.role==='assistant' && (checkLive ? m.text.includes(marker) : m.text.trim()===marker));
  assert.equal(matching.length,1);
  if (checkLive || task.modelBinding?.funding) assert.equal(task.modelBinding?.funding,funding);
  const result = {funding,engine:task.engineId,model:task.configuredModel,taskId:task.taskId,reply:marker,actualModel:task.actualModel,visibleLengths:liveLengths.length,reopened:true,restartedLink:restartLink};
  if (switchToCustom) {
    if (process.env.SAGE_TEST_BILLING_CHECKPOINT) {
      const checkpoint = process.env.SAGE_TEST_BILLING_CHECKPOINT;
      await writeFile(checkpoint+'.ready',JSON.stringify(result),{flag:'wx'});
      const deadline = Date.now()+120000;
      while (!existsSync(checkpoint+'.continue') && Date.now()<deadline) await delay(200);
      assert(existsSync(checkpoint+'.continue'),'Timed out waiting for the member ledger snapshot');
    }
    await page.getByRole('button',{name:'工作区工具',exact:true}).click();
    await page.getByRole('button',{name:'配置 Sage Pi 模型',exact:true}).click();
    const form = page.getByRole('form',{name:'Sage Pi 模型设置'});
    await customModel(form);
    await form.getByRole('button',{name:'保存并启用 Sage Pi'}).click();
    await form.waitFor({state:'hidden',timeout:30000});
    await page.getByRole('button',{name:'关闭用量'}).click();
    const nextMarker = 'BYOK-'+randomUUID().slice(0,8);
    await page.getByRole('button',{name:'Sage Pi',exact:true}).click({timeout:60000});
    await page.getByRole('button',{name:'新会话',exact:true}).click();
    await page.getByRole('textbox',{name:'消息'}).fill('Reply exactly '+nextMarker+'. Do not use tools.');
    await page.getByRole('button',{name:'发送',exact:true}).click();
    await page.locator('.message.from-agent').filter({hasText:nextMarker}).waitFor({timeout:150000});
    const customDb = new DatabaseSync(path.join(state,'sage-pi','state','ledger.sqlite'),{readOnly:true});
    try {
      const customTask = customDb.prepare('SELECT value FROM tasks').all().map(row=>JSON.parse(row.value))
        .find(t=>t.publicMessages.some(m=>m.role==='assistant' && m.text.trim()===nextMarker));
      assert.equal(customTask?.engineId,'sage-pi');
      assert.equal(customTask.configuredModel,process.env.MODEL_NAME);
      result.customModel = customTask.configuredModel;
    } finally {customDb.close();}
    result.customReplyOnSameAccount = nextMarker;
  }
  await writeFile(path.join(root,'evidence.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify(result));
  if (process.env.SAGE_APPROVAL_TEST_CONFIG || process.env.SAGE_CONTROL_TEST_ROOT) {
    assert(!tray,'Use the isolated QA Link profile for cross-device approval testing');
    const {checkPhoneApproval}=await import('./sage-pi-approval-e2e.mjs');
    await checkPhoneApproval({page,state,root,config:process.env.SAGE_APPROVAL_TEST_CONFIG,
      reopen:async()=>{await close();await open();return page;}});
  }
} catch (error) {
  if (page) {
    await page.screenshot({path:path.join(root,'failure.png'),mask:[page.locator('input[type=password],.link-setup strong')]}).catch(()=>{});
    console.error('Desktop status:',await page.locator('.link-notice,.rail-note,.composer small').allTextContents().catch(()=>[]));
  }
  console.error('Evidence directory:',root);
  throw error;
} finally {
  await close();
  if (tray) host.unref();
  else {
    await stopHost();
    if (funding !== 'environment') await rm(path.join(state,'sage-pi','model.dpapi'),{force:true});
  }
}
