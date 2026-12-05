import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {_electron, expect} from '@playwright/test';
import electron from 'electron';

const desktop=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const worker=process.env.SAGE_PI_WORKER_ROOT;
if(!worker||!process.env.MODEL_NAME||!process.env.MODEL_API_KEY||!process.env.MODEL_BASE_URL) throw Error('Set the Worker package path and centralized model environment');
const twoTurns=process.argv.includes('--two-turns');
const parent=process.env.SAGE_PI_EVIDENCE_DIR||tmpdir();
mkdirSync(parent,{recursive:true});
const run=mkdtempSync(path.join(parent,'repair-'));
const source=path.join(run,'source'), stateDir=path.join(run,'state');
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']}).trimEnd();
const node=(args,env)=>execFileSync(process.execPath,args,{cwd:worker,env,windowsHide:true,encoding:'utf8',timeout:90000,stdio:['ignore','pipe','pipe']}).trim();
const runtimeEnvironment = /^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|ProgramFiles(?:\(x86\))?|ProgramData|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|HOMEDRIVE|HOMEPATH|USERNAME|LANG|SystemDrive)$/i;
const publicEnv=Object.fromEntries(Object.entries(process.env).filter(([name])=>runtimeEnvironment.test(name)));
const token=randomUUID()+randomUUID();
const hostEnv={...publicEnv, MODEL_API_KEY:process.env.MODEL_API_KEY, MODEL_BASE_URL:process.env.MODEL_BASE_URL,
  MODEL_DEFAULT_MODEL:process.env.MODEL_NAME, WORKER_LOCAL_TOKEN:token};
for(const [k,v] of Object.entries(process.env)) if(k.startsWith('LLM_HEADER_')) hostEnv[k]=v;
const hostMain=path.join(worker,'dist/host/main.js'), cli=path.join(worker,'dist/host/task-cli.js');
const record={run, base:'', task:null, before:null, after:null, baselineFailed:false};
const save=(name,value)=>writeFileSync(path.join(run,name),JSON.stringify(value,null,2));
console.log('REPAIR_DIRECTORY '+run);
// Use the actual revision of the Sage Code repository exhibiting the defect.
const revision=process.env.SAGE_PI_REPAIR_REF||'4af229a';
record.base=git('-C',path.dirname(desktop),'rev-parse',revision+'^{commit}');
if(twoTurns) {
  // Import the exact product file at the pinned revision into a minimal repo.
  // This isolates the two source changes from other desktop suites and tools.
  const file='codeagent-desktop/electron/main/transport/nativeTaskEvents.ts';
  git('init','--quiet',source);
  mkdirSync(path.dirname(path.join(source,file)),{recursive:true});
  const bytes=execFileSync('git',['-C',path.dirname(desktop),'show',record.base+':'+file],{windowsHide:true});
  writeFileSync(path.join(source,file),bytes);
  git('-C',source,'add','--',file);
} else {
  git('clone','--quiet','--shared','--no-checkout',path.dirname(desktop),source);
  git('-C',source,'checkout','--quiet','--detach',record.base);
}
copyFileSync(path.join(desktop,'scripts/fixtures/native-cursor-resume.test.mjs'),path.join(source,'cursor-resume.test.mjs'));
git('-C',source,'add','--','cursor-resume.test.mjs');

git('-C',source,'-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','--quiet','-m','Reproduce missed first cursor after reconnect');
try {execFileSync(process.execPath,['--test','cursor-resume.test.mjs'],{cwd:source,encoding:'utf8',stdio:'pipe'});}
catch(e){record.baselineFailed=e.status===1 && /strict resume detects the first missing cursor/.test(e.stdout) && /ERR_ASSERTION/.test(e.stdout);writeFileSync(path.join(run,'baseline-test.txt'),e.stdout);}
assert.equal(record.baselineFailed,true,'expected original product source to fail the cursor test');
console.log('BASELINE_FAIL_CONFIRMED');
node([hostMain,'init','--state',stateDir,'--project',source,'--project-id','sage-code'],hostEnv);
const host=spawn(process.execPath,[hostMain,'serve','--state',stateDir,'--discovery','standalone','--task-deadline-ms','900000'],{cwd:worker,env:hostEnv,windowsHide:true,stdio:['ignore','pipe','pipe']});
host.stderr.resume();
let app, launchEnv, taskId;
async function openDesktop(){
  const a=await _electron.launch({executablePath:process.env.SAGE_CODE_TEST_EXECUTABLE||electron,
    args:[desktop,'--sage-pi','--pi-task='+taskId,'--pi-store='+record.task.storeId],
    cwd:desktop,env:launchEnv,timeout:60000});
  app=a;
  return a.firstWindow();
}
try {
  const lines=createInterface({input:host.stdout});
  const url=await new Promise((resolve,reject)=>{
    const t=setTimeout(()=>reject(Error('Host readiness timed out')),60000);
    host.once('exit',code=>{clearTimeout(t);reject(Error('Host exited '+code));});
    lines.on('line',line=>{if(line.startsWith('LOCAL_TASK_READY ')){clearTimeout(t);resolve(JSON.parse(line.slice('LOCAL_TASK_READY '.length)).url);}});
  });
  lines.close();host.stdout.resume();
  const env={...publicEnv,SAGE_PI_URL:url,WORKER_LOCAL_TOKEN:token};
  launchEnv={...env,CODEAGENT_DESKTOP_PROFILE_ROOT:path.join(run,'desktop'),CODEAGENT_DESKTOP_PROFILE:'pi-direct-demo'};
  const call=(action,...args)=>JSON.parse(node([cli,action,...args,'--json'],env));
  const instruction='Fix the real missed-event bug in codeagent-desktop/electron/main/transport/nativeTaskEvents.ts: the first event after reconnect can skip a persisted nonzero cursor silently. First execute the exact standalone command node --test cursor-resume.test.mjs to reproduce the failure. Then call the ask_user tool with method confirm, title "修复边界", before editing, so I can provide compatibility requirements. After confirmation, fix the source, preserve the original failing assertion, run node --test cursor-resume.test.mjs as its own bash command, then report the result. Only edit the relevant source and its regression test.';
  const firstPrompt = twoTurns ? instruction + ' Strict mode should compare the incoming cursor to this.cursor + 1, including the first resumed frame. This minimal repo has exactly one production source file and one test. No other investigation is needed.' : instruction;
  record.task=call('start','--project','sage-code','--request','repair-'+randomUUID(),'--prompt',firstPrompt);
  taskId=record.task.taskId;
  console.log('CLI_STARTED '+JSON.stringify(record.task));
  const status=()=>call('status','--task',taskId);
  const page=await openDesktop();
  const waitFor=async(check,description,timeout=300000)=>{
    const deadline=Date.now()+timeout;
    let last='';
    while(Date.now()<deadline){
      if(await check())return;
      const s=status();
      if(last!==s.state){last=s.state;console.log('PI_STATE '+s.state);}
      if(['FAILED','CANCELLED','BUDGET_EXCEEDED','BINDING_UNAVAILABLE'].includes(s.state))throw Error(description+' '+JSON.stringify(s));
      await delay(1200);
    }
    throw Error('Timeout '+description+' '+JSON.stringify(status()));
  };
  await waitFor(()=>page.getByRole('button',{name:'确认继续',exact:true}).isVisible(),'等待原生工具确认');
  record.before=status();
  const identity=JSON.parse(await page.getByTestId('identity').textContent());
  for(const key of ['taskId','turn','storeId'])assert.equal(identity[key],record.before[key]);
  assert.equal(identity.session,record.before.nativeSessionId);
  assert.equal(identity.segment,record.before.segmentId);
  assert.equal(record.before.state,'RUNNING');
  console.log('ELECTRON_ATTACHED_TO_ACTIVE_TURN');
  const testTitle='lenient resume accepts a non-contiguous cursor';
  const steer='补充当前轮：请保留 strictCursor:false 允许初始跳号的行为。请在 cursor-resume.test.mjs 用现有 observe(false) 添加名为 "'+testTitle+'" 的测试，断言 received 为 [6] 且 gaps 为空，再运行两个测试。';
  await page.getByLabel('补充当前轮').fill(steer);
  await page.getByRole('button',{name:'发送纠偏'}).click();
  await expect(page.getByTestId('receipt')).toHaveText(/已受理|已入队|已消费/,{timeout:35000});
  await page.screenshot({path:path.join(run,'during-steer.png')});
  const beforeResponse=status();
  assert.equal(beforeResponse.turn,record.before.turn);
  await page.getByRole('button',{name:'确认继续',exact:true}).click();
  console.log('DESKTOP_STEER_ACCEPTED');
  await waitFor(()=>status().state==='SUCCEEDED','运行结束',720000);
  record.after=status();
  for(const key of ['taskId','storeId','turn','segmentId','nativeSessionId'])assert.equal(record.before[key],record.after[key]);
  const review=call('review','--task',taskId);
  save('review.json',review);
  const checkout=path.join(stateDir,'workspaces',taskId);
  const rerun=execFileSync(process.execPath,['--test','cursor-resume.test.mjs'],{cwd:checkout,encoding:'utf8',windowsHide:true});
  assert.ok(rerun.includes(testTitle) && /(?:pass 2|# pass 2)/.test(rerun),'steer regression must pass independently');
  writeFileSync(path.join(run,'independent-test.txt'),rerun);
  assert.deepEqual(review.files.map(f=>f.path).sort(),['codeagent-desktop/electron/main/transport/nativeTaskEvents.ts','cursor-resume.test.mjs']);
  const testFile=readFileSync(path.join(checkout,'cursor-resume.test.mjs'),'utf8');
  assert.ok(testFile.includes('observe(true)') && testFile.includes('observe(false)'));
  assert.ok(review.tests.some(t=>t.status==='FAILED')&&review.tests.some(t=>t.status==='PASSED'),'expected actual failing and passing tool results');
  assert.ok(review.files.every(f=>f.patch.includes('@@')),'expected readable patches from task checkout');
  const patch=git('-C',checkout,'diff','--no-ext-diff','HEAD');
  writeFileSync(path.join(run,'repair.patch'),patch+'\n');
  await expect(page.getByTestId('diff')).toContainText('nativeTaskEvents.ts',{timeout:30000});
  await expect(page.getByTestId('tests')).toContainText('通过');
  await page.screenshot({path:path.join(run,'completed.png')});
  await app.close();app=undefined;
  const restored=await openDesktop();
  await expect(restored.getByTestId('diff')).toContainText('nativeTaskEvents.ts',{timeout:30000});
  await expect(restored.getByTestId('tests')).toContainText('通过');
  assert.equal(JSON.parse(await restored.getByTestId('identity').textContent()).turn,record.before.turn);
  const snapshot=await (await fetch(url+'/local/v1/tasks/'+taskId+'/workbench-view',{headers:{authorization:'Bearer '+token}})).json();
  const input=snapshot.activity.find(x=>x.kind==='INPUT_ACCEPTED'&&x.inputKind==='NATIVE_STEER');
  assert.ok(input);
  record.receipt=call('receipt','--task',taskId,'--request',input.requestKey);
  record.reopened=true;record.reviewDigest=review.digest;
  if(twoTurns) {
    const file='codeagent-desktop/electron/main/transport/nativeTaskEvents.ts';
    const turnOne=record.after.turn;
    const first=call('review','--task',taskId,'--turn',turnOne);
    assert.equal(first.coverage,'CAPTURED');
    const firstVersion=readFileSync(path.join(checkout,file),'utf8');
    // Supply the next issue's reproducer between turns, as an external test.
    // Its mere arrival must never be attributed to either agent patch.
    copyFileSync(path.join(desktop,'scripts/fixtures/native-gap-tail.test.mjs'),path.join(checkout,'gap-tail.test.mjs'));
    try { execFileSync(process.execPath,['--test','gap-tail.test.mjs'],{cwd:checkout,stdio:'pipe'}); assert.fail('missing second regression'); }
    catch(e){assert.equal(e.status,1);assert.match(e.stdout.toString(),/ERR_ASSERTION/);}
    const prompt='第二轮继续修同一个 nativeTaskEvents.ts 的另一处缺陷。一个 chunk 中游标为 5、7、6，从 4 恢复时遇到 7 已经报告 gap，之后的 6 不应送出。先独立执行 node --test gap-tail.test.mjs 复现，再只改产品源文件，不改测试，最后用相同的独立命令重新执行测试并报告。';
    await restored.getByLabel('继续同一会话').fill(prompt);
    await restored.getByRole('button',{name:'发送下一轮'}).click();
    await waitFor(()=>{const s=status();return s.turn!==turnOne && s.state==='RUNNING';},'第二轮开始');
    await restored.getByRole('button',{name:'审阅第 1 轮变更',exact:true}).click();
    await restored.getByRole('button',{name:'审阅文件 cursor-resume.test.mjs',exact:true}).click();
    await waitFor(()=>{const s=status();return s.turn!==turnOne&&s.state==='SUCCEEDED';},'第二轮完成',720000);
    await expect(restored.getByLabel('审阅轮次')).toHaveValue(turnOne);
    await expect(restored.getByLabel('文件差异 cursor-resume.test.mjs',{exact:true})).toBeVisible();
    await restored.getByRole('button',{name:'跟随最新',exact:true}).click();
    const next=status();
    assert.equal(next.taskId,taskId);assert.equal(next.storeId,record.after.storeId);
    assert.equal(next.nativeSessionId,record.after.nativeSessionId);assert.notEqual(next.segmentId,record.after.segmentId);
    const second=call('review','--task',taskId,'--turn',next.turn);
    assert.equal(second.coverage,'CAPTURED');
    assert.deepEqual(second.files.map(f=>f.path),[file]);
    const gapTests=second.tests.filter(t=>t.command==='node --test gap-tail.test.mjs');
    assert.ok(gapTests.findIndex(t=>t.status==='FAILED')>=0 && gapTests.at(-1)?.status==='PASSED');
    const firstIds=new Set(first.tests.map(t=>t.id));
    assert.ok(second.tests.every(t=>!firstIds.has(t.id)),'A repeated command must have its own invocation in this turn');
    assert.ok(first.tests.some(t=>t.command==='node --test cursor-resume.test.mjs' && t.status==='PASSED'));
    const {createRequire}=await import('node:module');
    const {applyPatch}=createRequire(path.join(worker,'package.json'))('diff');
    const norm=s=>s.replace(/\r\n/g,'\n');
    const baseVersion=git('-C',source,'show','HEAD:'+file);
    assert.equal(applyPatch(norm(baseVersion)+'\n',first.files.find(f=>f.path===file).patch),norm(firstVersion));
    assert.equal(applyPatch(norm(firstVersion),second.files[0].patch),norm(readFileSync(path.join(checkout,file),'utf8')));
    assert.deepEqual(call('review','--task',taskId,'--turn',turnOne),first);
    const independent=execFileSync(process.execPath,['--test','cursor-resume.test.mjs','gap-tail.test.mjs'],{cwd:checkout,encoding:'utf8'});
    writeFileSync(path.join(run,'two-turns-test.txt'),independent);
    await app.close();app=undefined;
    const history=await openDesktop();
    const select=history.getByLabel('审阅轮次');
    await expect(select).toHaveValue(next.turn);
    for(const [n,turn,frozen] of [[1,turnOne,first],[2,next.turn,second]]) {
      await history.getByRole('button',{name:'审阅第 '+n+' 轮变更',exact:true}).click();
      await expect(select).toHaveValue(turn);
      const panel=history.getByTestId('diff'), tests=history.getByTestId('tests');
      await panel.getByRole('button',{name:'审阅文件 '+file,exact:true}).click();
      const patchNode=panel.getByLabel('文件差异 '+file,{exact:true});
      const patch=frozen.files.find(f=>f.path===file).patch;
      const additions=patch.split('\n').filter(l=>l.startsWith('+')&&!l.startsWith('+++')).map(l=>l.slice(1));
      assert.deepEqual(await patchNode.locator('[data-kind="add"] code').allTextContents(),additions);
      await expect(tests.locator('summary')).toHaveCount(frozen.tests.length);
      for(const [i,t] of frozen.tests.entries()) await expect(tests.locator('summary').nth(i)).toContainText((t.status==='FAILED'?'失败':'通过')+' · '+t.command);
      await history.screenshot({path:path.join(run,'turn-'+n+'.png')});
      save('turn-'+n+'.json',frozen);
    }
    const previous=history.getByRole('button',{name:'审阅第 1 轮变更',exact:true});
    await previous.click();
    await history.getByRole('button',{name:'审阅文件 cursor-resume.test.mjs',exact:true}).click();
    await history.getByRole('button',{name:/引用第 .* 行/}).first().click();
    await expect(history.getByTestId('review-reference')).toHaveText(/第 1 轮 · cursor-resume\.test\.mjs:/);
    await history.getByRole('button',{name:'工作区',exact:true}).click();
    await expect(history.getByTestId('diff')).toContainText('gap-tail.test.mjs');
    await previous.click();
    await history.getByRole('button',{name:'审阅文件 cursor-resume.test.mjs',exact:true}).click();
    await history.reload();
    await expect(history.getByLabel('审阅轮次')).toHaveValue(turnOne);
    await expect(history.getByLabel('文件差异 cursor-resume.test.mjs',{exact:true})).toBeVisible();
    await history.getByRole('button',{name:'跟随最新',exact:true}).click();
    await expect(history.getByLabel('审阅轮次')).toHaveValue(next.turn);
    record.twoTurns={session:next.nativeSessionId,first:turnOne,second:next.turn,firstDigest:first.digest,secondDigest:second.digest,reopened:true,patchesAppliedExactly:true,reviewSelectionRestored:true,workspaceScopeChecked:true,quotedLine:true};
    console.log('TWO_TURN_DESKTOP_PASS '+JSON.stringify(record.twoTurns));
    const getView=async()=> (await fetch(url+'/local/v1/tasks/'+taskId+'/workbench-view',{headers:{authorization:'Bearer '+token}})).json();
    await previous.click();
    await history.getByRole('button',{name:'审阅文件 '+file,exact:true}).click();
    await history.locator('.patch-line.add button').first().click();
    const comment='请确认已收到这条行评，仅回复所引用的文件和行号。无需修改文件或执行命令。';
    const composer=history.getByLabel('继续同一会话');
    const send=history.getByRole('button',{name:'发送下一轮'});
    await composer.fill(comment);
    await send.click();
    await expect(history.getByRole('alert')).toContainText('文件已变化');
    await expect(composer).toHaveValue(comment);
    assert.equal(status().turn,next.turn);
    await history.screenshot({path:path.join(run,'stale-comment.png')});
    // A different file in the very same historical turn still matches. Keep
    // the user's draft and replace just its attachment, then follow the receipt.
    const stable='cursor-resume.test.mjs';
    await history.getByRole('button',{name:'审阅文件 '+stable,exact:true}).click();
    const row=history.getByLabel('文件差异 '+stable,{exact:true}).locator('.patch-line.add').filter({has:history.locator('code',{hasText:/\S/})}).first();
    const line=Number(await row.locator('span').nth(1).textContent());
    const text=await row.locator('code').textContent();
    await row.getByRole('button').click();
    await expect(history.getByTestId('review-reference')).toHaveText('第 1 轮 · '+stable+':'+line);
    await expect(composer).toHaveValue(comment);
    const before=await getView();
    await send.click();
    await waitFor(async()=>{
      const receipt=await history.getByTestId('receipt').textContent();
      if (receipt==='未发送' || receipt==='待核对') throw Error('行评未受理 '+receipt+' '+(await history.getByRole('alert').allTextContents()).join(' '));
      const s=status();
      return s.turn!==next.turn && s.state==='SUCCEEDED';
    },'行评送达同一会话',300000);
    const third=await getView();
    assert.equal(third.nativeSessionId,next.nativeSessionId);
    const native=await (await fetch(url+'/local/v1/tasks/'+taskId+'/messages',{headers:{authorization:'Bearer '+token}})).json();
    const user=native.items.find(m=>m.role==='user' && m.commandId===third.targetCommandId && m.text.includes(comment));
    assert.ok(user?.text.includes('Diff review: '),'expected the native user message to carry the verified source');
    const sourceLine=JSON.parse(user.text.split('Diff review: ').at(-1));
    assert.deepEqual(sourceLine,{taskId,turn:turnOne,path:stable,side:'new',line,tree:first.endTree,text});
    const {generation,nativeSessionId,nativeTurnId,targetCommandId}=before;
    const body={requestKey:third.targetCommandId,kind:'NATIVE_FOLLOW_UP',content:comment,generation,nativeSessionId,nativeTurnId,targetCommandId,
      reviewAnchor:{taskId,turn:turnOne,digest:first.digest,path:stable,side:'new',line}};
    const post=(data)=>fetch(url+'/local/v1/tasks/'+taskId+'/messages',{method:'POST',headers:{authorization:'Bearer '+token,
      'content-type':'application/json','idempotency-key':body.requestKey},body:JSON.stringify(data)});
    const replay=await post(body);
    assert.equal(replay.status,202);assert.equal((await replay.json()).requestKey,third.targetCommandId);
    const conflict=await post({...body,content:comment+'!'});
    assert.equal((await conflict.json()).code,'IDEMPOTENCY_CONFLICT');
    assert.equal(status().turn,third.targetCommandId);
    const delivered=third.messages.find(m=>m.role==='user' && m.turn===third.targetCommandId && m.text===comment);
    assert.deepEqual(delivered?.reviewAnchor,body.reviewAnchor);
    await history.getByRole('button',{name:'第 1 轮 · '+stable+':'+line,exact:true}).click();
    await expect(select).toHaveValue(turnOne);
    await expect(history.locator('.patch-line[data-highlighted] code')).toHaveText(text);
    await history.screenshot({path:path.join(run,'accepted-comment.png')});
    record.reviewComment={stalePath:file,draftPreserved:true,sourceLine,acceptedTurn:third.targetCommandId,session:third.nativeSessionId,replay:replay.status};
    console.log('REVIEW_COMMENT_PASS '+JSON.stringify(record.reviewComment));
  }
  record.result='PASS';
  save('evidence.json',record);
  console.log('SAGE_PI_REPAIR_PASS '+JSON.stringify({run,taskId,turn:record.before.turn,model:record.after.model}));
  if(process.argv.includes('--keep-open')) await app.waitForEvent('close',{timeout:0});
} catch(e) {
  record.result='FAILED';record.error=e.message;save('evidence.json',record);
  if(app){const p=await app.firstWindow().catch(()=>null);if(p)await p.screenshot({path:path.join(run,'failure.png')}).catch(()=>{});}
  throw e;
} finally {
  if(app)await app.close().catch(()=>{});
  host.kill();
}
