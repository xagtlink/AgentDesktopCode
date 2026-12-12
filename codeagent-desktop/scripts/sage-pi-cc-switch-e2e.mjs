import assert from 'node:assert/strict';
import {spawn,execFileSync,execFile} from 'node:child_process';
import {createInterface} from 'node:readline';
import {promisify} from 'node:util';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,copyFileSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium,expect} from '@playwright/test';

const desktop=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const exe=process.env.SAGE_CODE_TEST_EXECUTABLE||createRequire(import.meta.url)('electron');
const parent=process.env.SAGE_PI_EVIDENCE_DIR||tmpdir();mkdirSync(parent,{recursive:true});
const run=mkdtempSync(join(parent,'desktop-p0-')),state=join(run,'state'),repo=join(run,'repository');
const git=(dir,...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8',windowsHide:true}).trimEnd();
mkdirSync(repo);git(repo,'init','-q');git(repo,'-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','--allow-empty','-qm','fixture');
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|COMSPEC|ProgramFiles(?:\(x86\))?|ProgramData|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|USERNAME|LANG)$/i.test(k)));
Object.assign(env,{SAGE_PI_DESKTOP_STATE:state,CODEAGENT_DESKTOP_PROFILE_ROOT:join(run,'profile'),CODEAGENT_DESKTOP_PROFILE:'p0-acceptance'});
const marker=randomUUID(),providers={},hits=[],servers=[],tasks={},secrets=[];
const version=JSON.parse(readFileSync(join(desktop,'package.json'))).version;
Object.assign(env,{AGENT_LINK_WINDOWS_STATE:join(run,'link'),PI_CODING_AGENT_DIR:join(run,'测试 Pi'),
  WORKER_LOCAL_TOKEN:randomUUID(),MODEL_NAME:'control',MODEL_BASE_URL:'http://127.0.0.1:1',MODEL_API_KEY:randomUUID()});
mkdirSync(env.PI_CODING_AGENT_DIR);
const save=()=>writeFileSync(join(env.PI_CODING_AGENT_DIR,'models.json'),JSON.stringify({providers}));
let child,browser,page,release;
const hold=new Promise(r=>release=r);
for(const target of ['A','B']){
  const secret=randomUUID();secrets.push(secret);
  const service=createServer(async(req,res)=>{
    const chunks=[];for await(const ch of req)chunks.push(ch);
    const text=Buffer.concat(chunks).toString(),body=JSON.parse(text);
    const correct=text.includes(marker+target)&&!text.includes(marker+(target==='A'?'B':'A'));
    hits.push({target,model:body.model,correct,auth:req.headers.authorization==='Bearer '+secret});
    if(target==='A'&&hits.length===1)await hold;
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(const [delta,finish_reason] of [[{role:'assistant',content:'reply-'+target},null],[{},'stop']]){
      res.write('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r=>service.listen(0,'127.0.0.1',r));servers.push(service);
  providers[target]={api:'openai-completions',baseUrl:'http://127.0.0.1:'+service.address().port+'/v1',apiKey:secret,
    models:[{id:'shared-model',efforts:['low','medium']}]};
}
save();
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
}
const button=name=>page.getByRole('button',{name,exact:true});
const id=async()=>JSON.parse(await page.getByTestId('identity').textContent());
async function close(){
  const done=new Promise(r=>child.once('exit',r));
  await page.close();await browser.close();
  await Promise.race([done,delay(4000)]);if(child.exitCode===null)child.kill();
}
async function verify(target){
  await expect(button('发送下一轮')).toBeVisible({timeout:45000});
  await expect(page.locator('.task-binding')).toContainText('已绑定 · '+target+' / shared-model');
  await expect(page.locator('.task-binding')).toContainText('本轮实际 · shared-model');
  await expect(page.locator('main')).toContainText('reply-'+target);
  const info=await id();assert.ok(info.session);
  if(tasks[target]){assert.equal(tasks[target].taskId,info.taskId);assert.equal(tasks[target].session,info.session);}
  tasks[target]=info;
}
try{
  await launch();
  await expect(page.getByRole('heading',{name:'新建任务'})).toBeVisible();
  await expect.poll(()=>existsSync(join(state,'endpoint.json')),{timeout:40000}).toBe(true);
  const select=promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-File',join(desktop,'scripts/fixtures/choose-repository.ps1'),'-ApplicationId',String(child.pid),'-Directory',repo],{windowsHide:true,timeout:24000});
  await Promise.all([select,button('选择 Git 仓库').click()]);
  await expect(button('repository')).toBeVisible();
  for(const target of ['A','B']){
    if(target==='B')await button('同项目新建任务').click();
    await page.getByLabel('来源',{exact:true}).selectOption('cc');
    await page.getByLabel('供应商',{exact:true}).selectOption({label:target});
    await page.getByLabel('模型',{exact:true}).selectOption({label:'shared-model'});
    await page.getByLabel('思考强度').selectOption('medium');
    await page.locator('#first-prompt').fill(marker+target);
    await button('开始任务').click();
    await expect(page.locator('.task-binding')).toContainText(target+' / shared-model',{timeout:25000});
    await expect.poll(()=>hits.length,{timeout:35000}).toBe(target==='A'?1:2);
  }
  release();await verify('B');
  await page.locator('.thread').filter({hasText:marker+'A'}).click();await verify('A');
  await close();await launch();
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
  const visible=await page.evaluate(async()=>JSON.stringify([localStorage,await window.sagePi.list(),document.body.innerText]));
  for(const secret of secrets){
    assert.ok(!visible.includes(secret));
    for(const suffix of ['','-wal']){
      const path=join(state,'ledger.sqlite'+suffix);
      if(existsSync(path))assert.ok(!readFileSync(path).includes(secret));
    }
  }
  console.log(JSON.stringify({version,packaged:!!process.env.SAGE_CODE_TEST_EXECUTABLE,hits,reopened:2,staleRejected:true,skipped:0}));
}catch(e){
  console.error('failed',e.message.slice(0,350),JSON.stringify(hits));
  if(page)console.error('alerts',await page.locator('[role=alert]').allTextContents().catch(()=>[]));
  process.exitCode=1;
}finally{
  release();await browser?.close().catch(()=>{});child?.kill();
  for(const server of servers){server.closeAllConnections();server.close();}
  if(existsSync(join(state,'endpoint.json'))){const {pid}=JSON.parse(readFileSync(join(state,'endpoint.json')));if(Number.isInteger(pid))try{process.kill(pid);}catch{}}
}
