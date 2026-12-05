import assert from 'node:assert/strict';
import {spawn,execFileSync,execFile} from 'node:child_process';
import {createInterface} from 'node:readline';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,copyFileSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium,expect} from '@playwright/test';

const desktop=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const exe=process.env.SAGE_CODE_TEST_EXECUTABLE||join(desktop,'release/win-unpacked/Sage Code.exe');
const parent=process.env.SAGE_PI_EVIDENCE_DIR||tmpdir();mkdirSync(parent,{recursive:true});
const run=mkdtempSync(join(parent,'desktop-p0-')),state=join(run,'state'),repo=join(run,'repository');
const file='codeagent-desktop/electron/main/transport/nativeTaskEvents.ts';
const git=(dir,...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8',windowsHide:true}).trimEnd();
mkdirSync(dirname(join(repo,file)),{recursive:true});
// Use the untouched product revision with the real gap bug even after the fix ships.
const revision='69a69077364882fad68156eb5016915dca1a159b';
writeFileSync(join(repo,file),git(dirname(desktop),'show',revision+':'+file)+'\n');
copyFileSync(join(desktop,'scripts/fixtures/native-gap-tail.test.mjs'),join(repo,'gap.test.mjs'));
git(repo,'init','-q');git(repo,'add','.');
git(repo,'-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','-qm','Reproduce delivery after a cursor gap');
const nodeTest=(dir)=>execFileSync(process.execPath,['--test','gap.test.mjs'],{cwd:dir,encoding:'utf8',stdio:'pipe',windowsHide:true});
assert.throws(()=>nodeTest(repo),e=>e.status===1&&e.stdout.includes('ERR_ASSERTION'));
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|COMSPEC|ProgramFiles(?:\(x86\))?|ProgramData|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|USERNAME|LANG)$/i.test(k)));
Object.assign(env,{SAGE_PI_DESKTOP_STATE:state,CODEAGENT_DESKTOP_PROFILE_ROOT:join(run,'profile'),CODEAGENT_DESKTOP_PROFILE:'p0-acceptance'});
console.log('EVIDENCE '+run);
let child,browser,page,db;
const timings={tools:[],actions:[]};
const evidence={revision,exe:basename(exe),baseline:'FAILED'};
const save=()=>writeFileSync(join(run,'evidence.json'),JSON.stringify(evidence,null,2));
async function launch(){
  child=spawn(exe,['--remote-debugging-address=127.0.0.1','--remote-debugging-port=0'],{cwd:dirname(exe),env,windowsHide:false,stdio:['ignore','ignore','pipe']});
  const lines=createInterface({input:child.stderr});
  try{
    const address=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Packaged renderer did not open its debug endpoint')),60000);
      lines.on('line',line=>{
        const ws=line.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/)?.[1];
        if(ws){clearTimeout(timer);resolve(ws);}
      });
      child.once('exit',()=>{clearTimeout(timer);reject(Error('Packaged app exited'));});
    });
    browser=await chromium.connectOverCDP(address);
  }finally{lines.close();child.stderr.resume();}
  await expect.poll(()=>browser.contexts()[0].pages().find(p=>p.url()==='app://codeagent/pi.html')?.url(),{timeout:30000}).toBe('app://codeagent/pi.html');
  page=browser.contexts()[0].pages().find(p=>p.url()==='app://codeagent/pi.html');page.setDefaultTimeout(20000);
  await page.evaluate(()=>{
    window.qaMetrics={tools:{},actions:[]};
    let pending;
    document.addEventListener('click',e=>{const name=e.target.closest('button')?.textContent;if(['发送纠偏','排入下一轮','停止运行'].includes(name))pending={name,time:performance.now()};},true);
    new MutationObserver(()=>{
      document.querySelectorAll('[data-tool-cursor]').forEach(el=>{const k=el.dataset.toolCursor;window.qaMetrics.tools[k]??=Date.now();});
      if(pending&&document.querySelector('[data-testid=receipt]')?.textContent==='已提交'){
        window.qaMetrics.actions.push(Math.round(performance.now()-pending.time));pending=null;
      }
    }).observe(document.body,{childList:true,subtree:true,characterData:true});
  });
}
const button=name=>page.getByRole('button',{name,exact:true});
const id=async()=>JSON.parse(await page.getByTestId('identity').textContent());
const sql=(query,...args)=>db.prepare(query).all(...args).map(r=>JSON.parse(r.value));
async function collect(){
  const metrics=await page.evaluate(()=>window.qaMetrics);
  for(const [cursor,seen] of Object.entries(metrics.tools)){
    const event=sql('SELECT value FROM events WHERE task=? AND seq=?',evidence.task,Number(cursor))[0];
    if(event&&Date.parse(event.occurredAt)>=pageStarted)timings.tools.push(seen-Date.parse(event.occurredAt));
  }
  timings.actions.push(...metrics.actions);
}
let pageStarted=Date.now();
try{
  await launch();
  await expect(page.getByRole('heading',{name:'新建任务'})).toBeVisible();
  await expect.poll(()=>existsSync(join(state,'endpoint.json')),{timeout:40000}).toBe(true);
  const select=promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-File',join(desktop,'scripts/fixtures/choose-repository.ps1'),'-ApplicationId',String(child.pid),'-Directory',repo],{windowsHide:true,timeout:24000});
  await Promise.all([select,button('选择 Git 仓库').click()]);
  await expect(button('repository')).toBeVisible();
  const prompt='Fix the real event-stream defect in codeagent-desktop/electron/main/transport/nativeTaskEvents.ts: events after a cursor gap in the same chunk can still reach the renderer. This repository contains exactly that source file and gap.test.mjs. Your first tool call must run the exact standalone bash command node --test gap.test.mjs. After the failing test, before editing, call ask_user(method=confirm,title="修复边界") and wait. Then fix the source, preserve the failing test, and run the same standalone command again. Keep the fix small.';
  await page.getByLabel('要让 Sage Pi 做什么？').fill(prompt);await button('开始任务').click();
  await button('确认继续').waitFor({timeout:200000});
  const first=await id();Object.assign(evidence,{task:first.taskId,session:first.session,repairTurn:first.turn});
  await expect(page.getByLabel('工具过程').first()).toContainText('gap.test.mjs');
  await page.screenshot({path:join(run,'live-tools.png')});
  const draft=page.getByLabel('补充当前轮');
  await draft.fill('当前轮请同时保留 strictCursor:false 兼容行为，在 gap.test.mjs 增加名为 "lenient stream keeps newer cursors" 的测试，验证同一块 [5,7,6] 得到 [5,7] 且不报 gap。');
  await button('发送纠偏').click();await expect(draft).toHaveValue('');
  const queued='Second turn: before doing any work, call ask_user(method=confirm,title="复核暂停点") and wait. After approval inspect the previous repair without changing files.';
  await draft.fill(queued);await button('排入下一轮').click();await expect(page.getByLabel('下一轮队列')).toContainText(queued);
  assert.equal((await id()).turn,first.turn);
  db=new DatabaseSync(join(state,'ledger.sqlite'),{readOnly:true});
  await draft.fill('验收草稿');await collect();
  const exited=new Promise(resolve=>child.once('exit',resolve));await page.close();
  await Promise.race([exited,delay(5000)]);if(child.exitCode===null)child.kill();await exited;await browser.close().catch(()=>{});
  pageStarted=Date.now();await launch();await expect(page.getByLabel('补充当前轮')).toHaveValue('验收草稿');
  assert.equal((await id()).session,first.session);await expect(page.getByLabel('下一轮队列')).toContainText(queued);
  evidence.reopened=true;await button('确认继续').click();
  const task=()=>sql('SELECT value FROM tasks WHERE id=?',first.taskId)[0];
  for(let i=0;i<300&&task().currentCommandId===first.turn;i++){
    const t=task();if(['FAILED','CANCELLED','BUDGET_EXCEEDED','UNKNOWN'].includes(t.state)&&t.reasonCode)throw Error(t.state+' '+t.reasonCode);
    await delay(1200);
  }
  assert.notEqual(task().currentCommandId,first.turn);
  await expect(page.getByRole('heading',{name:'复核暂停点'})).toBeVisible({timeout:170000});
  const second=await id();assert.equal(second.session,first.session);assert.equal(second.taskId,first.taskId);
  evidence.queuedTurn=second.turn;
  await button('审阅第 1 轮变更').click();
  await expect(page.getByTestId('diff')).toContainText('nativeTaskEvents.ts');
  await expect(page.getByTestId('tests')).toContainText('通过');
  await page.screenshot({path:join(run,'repair-review.png')});
  const review=JSON.parse(db.prepare('SELECT review FROM turn_reviews WHERE task=? AND turn=?').get(first.taskId,first.turn).review);
  assert.ok(review.files.some(f=>f.path===file&&f.patch.includes('@@')));
  assert.ok(review.tests.some(t=>t.status==='FAILED')&&review.tests.some(t=>t.status==='PASSED'));
  const checkout=task().workspace,output=nodeTest(checkout);
  assert.match(output,/pass 2/);assert.match(output,/lenient stream keeps newer cursors/);
  assert.equal(git(repo,'status','--porcelain'),'');
  writeFileSync(join(run,'repair.patch'),git(checkout,'diff','--no-ext-diff','HEAD')+'\n');
  writeFileSync(join(run,'independent-test.txt'),output);writeFileSync(join(run,'review.json'),JSON.stringify(review,null,2));
  await page.getByLabel('补充当前轮').fill('This queued turn must be cancelled by stop.');await button('排入下一轮').click();await expect(page.getByLabel('下一轮队列')).toContainText('cancelled by stop');
  await button('停止运行').click();await expect.poll(()=>task().state,{timeout:60000}).toBe('CANCELLED');
  await expect.poll(()=>sql('SELECT value FROM operations WHERE task=?',first.taskId).find(o=>o.kind==='STOP')?.state,{timeout:60000}).toBe('APPLIED');
  const ops=sql('SELECT value FROM operations WHERE task=? ORDER BY rowid',first.taskId);
  assert.equal(ops.find(o=>o.kind==='NATIVE_STEER')?.state,'CONSUMED');
  assert.equal(ops.find(o=>o.requestKey===second.turn)?.state,'CONSUMED');
  assert.equal(ops.filter(o=>o.kind==='QUEUED_FOLLOW_UP').at(-1).state,'CANCELLED');
  assert.equal(task().quiescent,true);
  Object.assign(evidence,{model:task().actualModel,steer:'CONSUMED',queue:'CONSUMED',stop:'APPLIED',pendingOnStop:'CANCELLED',independentTests:2,files:review.files.map(f=>f.path),tests:review.tests.map(t=>t.status)});
  await collect();const percentile=v=>{const sorted=v.slice().sort((a,b)=>a-b);return sorted[Math.ceil(sorted.length*.95)-1]??null;};
  evidence.timing={actionSamples:timings.actions.length,actionP95Ms:percentile(timings.actions),toolSamples:timings.tools.length,toolP95Ms:percentile(timings.tools)};
  save();console.log('DESKTOP_PASS '+JSON.stringify(evidence));
}catch(e){console.error('FAILED '+e.message);if(page){console.error('UI '+(await page.locator('[role=alert]').allTextContents().catch(()=>[])).join(' '));await page.screenshot({path:join(run,'failure.png'),timeout:4000}).catch(()=>{});}save();throw e;}
finally{
  db?.close();await browser?.close().catch(()=>{});child?.kill();
  if(existsSync(join(state,'endpoint.json'))){const {pid}=JSON.parse(readFileSync(join(state,'endpoint.json')));if(Number.isInteger(pid))try{process.kill(pid);}catch{}}
}
