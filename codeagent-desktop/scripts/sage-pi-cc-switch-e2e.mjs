import assert from 'node:assert/strict';
import {probeCommand,watchRenderer} from './cc-switch-sentinel.mjs';
import {spawn,execFileSync,execFile} from 'node:child_process';
import {createInterface} from 'node:readline';
import {promisify} from 'node:util';
import {createServer} from 'node:http';
import {createHmac,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium,expect} from '@playwright/test';

const probe=process.argv.includes('--check-tools');
let verifyRenderer;

const desktop=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const exe=process.env.SAGE_CODE_TEST_EXECUTABLE||createRequire(import.meta.url)('electron');
const parent=process.env.SAGE_PI_EVIDENCE_DIR||tmpdir();mkdirSync(parent,{recursive:true});
const run=mkdtempSync(join(parent,'desktop-p0-')),state=join(run,'state'),repo=join(run,'repository');
const git=(dir,...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8',windowsHide:true}).trimEnd();
mkdirSync(repo);git(repo,'init','-q');git(repo,'-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','--allow-empty','-qm','fixture');
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|COMSPEC|ProgramFiles(?:\(x86\))?|ProgramData|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|USERNAME|LANG)$/i.test(k)));
Object.assign(env,{SAGE_PI_DESKTOP_STATE:state,CODEAGENT_DESKTOP_PROFILE_ROOT:join(run,'profile'),CODEAGENT_DESKTOP_PROFILE:'p0-acceptance'});
const legacy=process.argv.includes('--legacy'),external=process.argv.includes('--external');
const extended=process.argv.includes('--extended');
const approval=process.argv.includes('--approval');
const custom=process.argv.includes('--custom'),customKey=randomUUID();
// The first SDK load from a new Windows installation may be slower than a
// warm development checkout. Keep the exact request and routing assertions.
const engineTimeout=process.env.SAGE_CODE_TEST_EXECUTABLE?120000:45000;
const marker=randomUUID(),providers={},hits=[],servers=[],tasks={},secrets=[];
const version=JSON.parse(readFileSync(join(desktop,'package.json'))).version;
const worker=process.env.SAGE_CODE_TEST_EXECUTABLE?join(dirname(exe),'resources','sage-pi'):process.env.SAGE_PI_WORKER_ROOT||resolve(desktop,'../../AgentWorkersCode/pi');
const piVersion=JSON.parse(readFileSync(join(worker,'package.json'))).version;
if(!process.env.SAGE_CODE_TEST_EXECUTABLE&&process.env.SAGE_PI_WORKER_ROOT)env.SAGE_PI_WORKER_ROOT=process.env.SAGE_PI_WORKER_ROOT;
Object.assign(env,{HOME:run,USERPROFILE:run,AGENT_LINK_WINDOWS_STATE:join(run,'link'),PI_CODING_AGENT_DIR:join(run,'测试 Pi'),
  WORKER_LOCAL_TOKEN:randomUUID(),MODEL_NAME:'control',MODEL_BASE_URL:'http://127.0.0.1:1',MODEL_API_KEY:randomUUID()});
mkdirSync(env.PI_CODING_AGENT_DIR);
for(const sub of ['Desktop','Documents','Downloads'])mkdirSync(join(run,sub));
const save=()=>writeFileSync(join(env.PI_CODING_AGENT_DIR,'models.json'),JSON.stringify({providers}));
let child,browser,page,release,oldHost,linkHost;
const hold=new Promise(r=>release=r);
const stopGate=Promise.withResolvers();
for(const target of ['A','B']){
  const secret=randomUUID();secrets.push(secret);
  const service=createServer(async(req,res)=>{
    const chunks=[];for await(const ch of req)chunks.push(ch);
    const text=Buffer.concat(chunks).toString(),body=JSON.parse(text);
    const correct=text.includes(marker+target)&&!text.includes(marker+(target==='A'?'B':'A'));
    hits.push({target,model:body.model,correct,auth:req.headers.authorization==='Bearer '+(custom&&body.model==='custom-test'?customKey:secret)});
    const ask=(approval||probe)&&target==='A'&&hits.length===1;
    if(probe&&hits.length===2)hits[1].checked=text.includes('cc-tool-clean')&&!text.includes('cc-tool-unsafe');
    if(!probe&&!legacy&&target==='A'&&hits.length===1)await hold;
    if(extended&&hits.length===5)await stopGate.promise;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const message=ask?{role:'assistant',content:null,tool_calls:[{index:0,id:'call_'+randomUUID(),type:'function',
      function:probe?{name:'bash',arguments:JSON.stringify({command:probeCommand(secrets)})}:{name:'ask_user',arguments:JSON.stringify({method:'confirm',title:'Confirm A only'})}}]}:
      {role:'assistant',content:'reply-'+target};
    for(const [delta,finish_reason] of [[message,null],[{},ask?'tool_calls':'stop']]){
      res.write('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r=>service.listen(0,'127.0.0.1',r));servers.push(service);
  providers[target]={api:'openai-completions',baseUrl:'http://127.0.0.1:'+service.address().port+'/v1',apiKey:secret,
    models:[{id:'shared-model',efforts:['low','medium']}]};
}
if(!extended)save();
async function launch(){
  child=spawn(exe,[...(process.env.SAGE_CODE_TEST_EXECUTABLE?[]:[desktop]),'--remote-debugging-address=127.0.0.1','--remote-debugging-port=0'],{cwd:dirname(exe),env,windowsHide:false,stdio:['ignore','ignore','pipe']});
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
  verifyRenderer=await watchRenderer(page,secrets);
}
const button=name=>page.getByRole('button',{name,exact:true});
const id=async()=>JSON.parse(await page.getByTestId('identity').textContent());
async function close(){
  const done=new Promise(r=>child.once('exit',r));
  await verifyRenderer();
  await page.close();await browser.close();
  await Promise.race([done,delay(4000)]);if(child.exitCode===null)child.kill();
}
async function verify(target){
  await expect(button('发送下一轮')).toBeVisible({timeout:engineTimeout});
  await expect(page.locator('.task-binding')).toContainText('已绑定 · '+target+' / shared-model');
  await expect(page.locator('.task-binding')).toContainText('本轮实际 · shared-model');
  await expect(page.locator('main')).toContainText('reply-'+target,{timeout:engineTimeout});
  const info=await id();assert.ok(info.session);
  if(tasks[target]){assert.equal(tasks[target].taskId,info.taskId);assert.equal(tasks[target].session,info.session);}
  tasks[target]=info;
}
try{
  if(custom){
    const link=process.env.CC_TEST_LINK;
    assert.ok(link&&existsSync(join(link,'AgentLink.Host.exe')));
    const {LinkHost}=createRequire(import.meta.url)('../dist-electron/electron/main/link/pipe.js');
    process.env.AGENT_LINK_WINDOWS_STATE=env.AGENT_LINK_WINDOWS_STATE;
    mkdirSync(env.AGENT_LINK_WINDOWS_STATE);
    writeFileSync(join(env.AGENT_LINK_WINDOWS_STATE,'agents.json'),JSON.stringify({agents:[]}));
    linkHost=spawn(join(link,'AgentLink.Host.exe'),[],{env,cwd:link,windowsHide:true,stdio:'ignore'});
    await delay(4500);
    const host=new LinkHost();
    const call=(operation,args)=>host.call({operation,args});
    secrets.push(customKey);
    const result=await call('piModelPresetSave',{id:'custom-test',label:'Custom',endpoint:providers.B.baseUrl,model:'custom-test',key:customKey});
    assert.ok(result.ok,result.error);
    const selected=await call('piModelSelect',{supplier:'custom',presetId:'custom-test'});
    assert.ok(selected.ok,selected.error);
    const publicView=await call('piModelPresets');
    assert.ok(!JSON.stringify(publicView).includes(customKey));
    assert.equal(publicView.data.supplier,'custom');
  }
  if(legacy){
    const root=process.env.CC_TEST_OLD_PI;
    assert.ok(root&&existsSync(join(root,'dist/host/main.js')));
    Object.assign(env,{MODEL_BASE_URL:providers.A.baseUrl,MODEL_API_KEY:secrets[0],MODEL_DEFAULT_MODEL:'control'});
    oldHost=spawn(process.execPath,[join(root,'dist/host/main.js'),'serve','--state',state,'--discovery','desktop'],
      {cwd:root,env,windowsHide:true,stdio:'ignore'});
    await expect.poll(()=>existsSync(join(state,'endpoint.json')),{timeout:45000}).toBe(true);
    const card=JSON.parse(readFileSync(join(state,'endpoint.json')));
    assert.equal(card.pid,oldHost.pid);
    if(external){
      assert.match(card.url,/^http:\/\/127\.0\.0\.1:\d+\/?$/);
      env.SAGE_PI_URL=card.url;
      env.WORKER_LOCAL_TOKEN=createHmac('sha256',env.WORKER_LOCAL_TOKEN).update('sage-pi/desktop/1/'+card.nonce).digest('hex');
    }
  }
  await launch();
  await expect(page.getByRole('heading',{name:'新建任务'})).toBeVisible();
  await expect.poll(()=>existsSync(join(state,'endpoint.json')),{timeout:engineTimeout}).toBe(true);
  const select=promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-File',join(desktop,'scripts/fixtures/choose-repository.ps1'),'-ApplicationId',String(child.pid),'-Directory',repo],{windowsHide:true,timeout:24000});
  await Promise.all([select,button('选择 Git 仓库').click()]);
  await expect(button('repository')).toBeVisible();
  if(legacy){
    const source=page.getByLabel('来源',{exact:true});
    await source.selectOption('cc');
    await expect(page.locator('main')).toContainText('升级 Pi 运行时');
    await page.locator('#first-prompt').fill(marker+'A legacy');
    await expect(button('开始任务')).toBeDisabled();
    await expect(page.getByLabel('供应商',{exact:true}).locator('option')).toHaveCount(1);
    assert.equal(hits.length,0);
    await source.selectOption('default');
    await button('开始任务').click();
    await expect(page.locator('main')).toContainText('reply-A',{timeout:engineTimeout});
    assert.deepEqual(hits,[{target:'A',model:'control',correct:true,auth:true}]);
    assert.equal(oldHost.exitCode,null);
    console.log('LEGACY_PASS',JSON.stringify({version,external,packaged:!!process.env.SAGE_CODE_TEST_EXECUTABLE,skipped:0}));
  }else if(custom){
    const source=page.getByLabel('来源',{exact:true});
    await expect(source.locator('option:checked')).toHaveText('自配模型');
    await page.locator('#first-prompt').fill(marker+'B custom');
    await button('开始任务').click();
    await expect(page.locator('main')).toContainText('reply-B',{timeout:engineTimeout});
    await expect(button('发送下一轮')).toBeVisible();
    await button('同项目新建任务').click();
    await source.selectOption('cc');
    await page.getByLabel('供应商',{exact:true}).selectOption({label:'A'});
    await page.getByLabel('模型',{exact:true}).selectOption({label:'shared-model'});
    await page.locator('#first-prompt').fill(marker+'A pin');
    await button('开始任务').click();
    await verify('A');
    assert.deepEqual(hits.map(h=>h.model),['custom-test','shared-model']);
    assert.ok(hits.every(h=>h.auth&&h.correct));
    await button('同项目新建任务').click();
    await expect(source.locator('option:checked')).toHaveText('自配模型');
    const visible=await page.evaluate(async()=>JSON.stringify([localStorage,await window.sagePi.list(),document.body.innerText]));
    assert.ok(!secrets.some(k=>visible.includes(k)));
    console.log('CUSTOM_PASS protected custom model B and independent CC selection A, unchanged default, skipped 0');
  }else await exercisePi();
}catch(e){
  const alerts=page?await page.locator('[role=alert]').allTextContents().catch(()=>[]):[];
  const diagnostic=JSON.stringify([e.message,alerts]);
  console.error('failed',secrets.some(key=>diagnostic.includes(key))?'REDACTED':diagnostic.slice(0,450),JSON.stringify(hits));
  process.exitCode=1;
}finally{
  release();stopGate.resolve();await browser?.close().catch(()=>{});child?.kill();
  for(const server of servers){server.closeAllConnections();server.close();}
  linkHost?.kill();
  if(oldHost)oldHost.kill();
  else if(existsSync(join(state,'endpoint.json'))){
    const {pid}=JSON.parse(readFileSync(join(state,'endpoint.json')));
    if(Number.isInteger(pid)&&pid>0)try{process.kill(pid);}catch{}
  }
}
async function exercisePi(){
  if(extended){
    const source=page.getByLabel('来源',{exact:true});
    await expect(source.locator('option:checked')).toHaveText('中央环境');
    await source.selectOption('cc');
    const check=async message=>{
      await button('刷新').click();
      await expect(page.locator('main')).toContainText(message);
      await expect(page.getByLabel('供应商',{exact:true}).locator('option')).toHaveCount(1);
      assert.equal(hits.length,0);
    };
    await check('未检测到 Pi 配置');
    mkdirSync(join(run,'.cc-switch'));
    writeFileSync(join(run,'.cc-switch','cc-switch.db'),'');
    await check('也可进入 Agent Link');
    const file=join(env.PI_CODING_AGENT_DIR,'models.json');
    for(const [config,message] of [['{}','还没有供应商'],['{"providers":{"only":{"modelOverrides":{}}}}','尚无可选模型'],
      ['{"providers":{"one":{"apiKey":"!blocked","models":[{"id":"x"}]}}}','不会执行'],['{','暂时无法读取']]){
      writeFileSync(file,config);await check(message);
    }
    save();await button('刷新').click();
    await expect(page.getByLabel('供应商',{exact:true}).locator('option')).toHaveCount(3);
    console.log('STATES_PASS missing cli-only empty overrides command malformed recovered');
  }
  for(const target of ['A','B']){
    if(target==='B')await button('同项目新建任务').click();
    await page.getByLabel('来源',{exact:true}).selectOption('cc');
    await page.getByLabel('供应商',{exact:true}).selectOption({label:target});
    await page.getByLabel('模型',{exact:true}).selectOption({label:'shared-model'});
    await page.getByLabel('思考强度').selectOption('medium');
    await page.locator('#first-prompt').fill(marker+target);
    if(target==='B'){
      git(repo,'-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','--allow-empty','-qm','new head');
      await button('开始任务').click();
      await expect(page.getByRole('alert')).toContainText('已变化');
      assert.equal(hits.length,1);
      await button('刷新').click();
      await expect(page.getByLabel('模型',{exact:true})).toHaveValue('');
      await page.getByLabel('模型',{exact:true}).selectOption({label:'shared-model'});
      await page.getByLabel('思考强度').selectOption('medium');
    }
    await button('开始任务').click();
    await expect(page.locator('.task-binding')).toContainText(target+' / shared-model',{timeout:25000});
    if(probe){
      await verify('A');
      assert.equal(hits.length,2);
      assert.ok(hits[1].checked,'tool isolation check failed');
      assert.ok(readFileSync(join(env.PI_CODING_AGENT_DIR,'models.json'),'utf8')===JSON.stringify({providers}));
      assert.ok(hits.every(h=>h.auth&&h.correct&&h.target==='A'));
      await verifyRenderer();
      console.log('TOOL_AND_DEVTOOLS_PASS',JSON.stringify({version,piVersion,packaged:!!process.env.SAGE_CODE_TEST_EXECUTABLE,skipped:0}));
      return;
    }
    await expect.poll(()=>hits.length,{timeout:engineTimeout}).toBe(target==='A'?1:2);
    if(target==='A'&&!approval){
      for(const text of ['queued-first','queued-second']){
        await page.locator('#steer').fill(text);
        await button('排入下一轮').click();
        await expect(page.getByLabel('下一轮队列')).toContainText(text);
      }
    }
  }
  if(approval){
    await verify('B');
    await page.locator('#steer').fill('private draft B');
    release();
    await delay(1000);
    await expect(page.locator('.question')).toHaveCount(0);
    const select=async target=>page.locator('.thread').filter({hasText:marker+target}).click();
    await select('A');
    await expect(page.locator('.question')).toContainText('Confirm A only',{timeout:20000});
    await expect(page.locator('#steer')).not.toHaveValue('private draft B');
    assert.equal(hits.length,2);
    await button('确认继续').click();
    await verify('A');
    await select('B');await verify('B');
    await expect(page.locator('#steer')).toHaveValue('private draft B');
    await close();await launch();
    for(const target of ['A','B']){
      await select(target);await verify(target);
      if(target==='B')await expect(page.locator('#steer')).toHaveValue('private draft B');
      const previous=tasks[target].turn;
      await page.locator('#steer').fill('Continue '+marker+target);
      await button('发送下一轮').click();
      await expect.poll(async()=>(await id()).turn,{timeout:20000}).not.toBe(previous);
      await verify(target);
    }
    assert.deepEqual(hits.map(h=>h.target),['A','B','A','A','B']);
    assert.ok(hits.every(h=>h.correct&&h.auth&&h.model==='shared-model'));
    console.log('APPROVAL_PASS',JSON.stringify({version,piVersion,packaged:!!process.env.SAGE_CODE_TEST_EXECUTABLE,hits,skipped:0}));
    return;
  }
  const original=providers.A;delete providers.A;save();
  release();await verify('B');
  await page.locator('.thread').filter({hasText:marker+'A'}).click();await verify('A');
  await expect(page.getByText('取回文字')).toHaveCount(2);
  assert.equal(hits.length,2);
  providers.A=original;save();
  await close();
  if(extended){
    const {url,nonce,pid,storeId}=JSON.parse(readFileSync(join(state,'endpoint.json')));
    assert.ok(Number.isInteger(pid)&&pid>0);
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/?$/);
    const token=createHmac('sha256',env.WORKER_LOCAL_TOKEN).update('sage-pi/desktop/1/'+nonce).digest('hex');
    const operationId=randomUUID();
    const post=async path=>{
      const response=await fetch(new URL('/local/v1/'+path,url),{method:'POST',redirect:'error',
        headers:{authorization:'Bearer '+token,'x-worker-local-store':storeId,'content-type':'application/json'},
        body:JSON.stringify({operationId})});
      assert.ok(response.ok,'retire '+response.status);
      return response.json();
    };
    assert.equal((await post('desktop-model-reservation')).state,'held');
    assert.equal((await post('desktop-retire')).retiring,true);
    await expect.poll(()=>{try{process.kill(pid,0);return false;}catch{return true;}},{timeout:20000}).toBe(true);
  }
  await launch();
  for(const target of ['A','B']){
    await page.locator('.thread').filter({hasText:marker+target}).click();
    await verify(target);const previous=tasks[target].turn;
    await page.locator('#steer').fill('Continue '+marker+target);
    await button('发送下一轮').click();
    await expect.poll(async()=>(await id()).turn,{timeout:20000}).not.toBe(previous);
    await verify(target);
  }
  assert.deepEqual(hits.map(h=>h.target),['A','B','A','B']);
  assert.ok(hits.every(h=>h.correct&&h.auth&&h.model==='shared-model'));
  delete providers.B;save();
  await page.locator('#steer').fill('invalid '+marker+'B');
  await button('发送下一轮').click();
  await expect(page.locator('main')).toContainText('失效',{timeout:8000});
  assert.equal(hits.length,4);
  if(extended){
    await page.locator('.thread').filter({hasText:marker+'A'}).click();
    await expect(page.locator('.task-binding')).toContainText('A / shared-model');
    await page.locator('#steer').fill('Stop '+marker+'A');
    await button('发送下一轮').click();
    await expect.poll(()=>hits.length,{timeout:engineTimeout}).toBe(5);
    await page.locator('#steer').fill('Queued instruction');
    await button('发送纠偏').click();
    await expect(page.locator('#steer')).toHaveValue('');
    await button('停止运行').click();
    await expect(page.locator('main')).toContainText('已停止',{timeout:30000});
    stopGate.resolve();
    assert.equal(hits.length,5);
    assert.ok(hits[4].auth&&hits[4].correct&&hits[4].target==='A');
    console.log('STOP_PASS host restarted, steer accepted, live request stopped');
  }
  await verifyRenderer();
  const visible=await page.evaluate(async()=>JSON.stringify([localStorage,await window.sagePi.list(),document.body.innerText]));
  for(const secret of secrets){
    assert.ok(!visible.includes(secret));
    for(const suffix of ['','-wal']){
      const path=join(state,'ledger.sqlite'+suffix);
      if(existsSync(path))assert.ok(!readFileSync(path).includes(secret));
    }
  }
  console.log(JSON.stringify({version,piVersion,extended,packaged:!!process.env.SAGE_CODE_TEST_EXECUTABLE,hits,reopened:2,held:2,headChangeRejected:true,staleRejected:true,skipped:0}));
}
