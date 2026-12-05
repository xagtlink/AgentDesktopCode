import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {_electron,expect} from '@playwright/test';
import electron from 'electron';
import {browserPrompt,counterPage,exerciseBrowserLocations} from './fixtures/aio-browser.mjs';
const aio=process.argv.includes('--aio');

const desktop=resolve(dirname(fileURLToPath(import.meta.url)),'..'),worker=process.env.SAGE_PI_WORKER_ROOT;
if(process.platform!=='win32'||!worker||!process.env.MODEL_NAME||!process.env.MODEL_API_KEY)throw Error('Windows, a built Pi worker and the central model environment are required');
const parent=process.env.SAGE_PI_EVIDENCE_DIR||tmpdir();
mkdirSync(parent,{recursive:true});
const run=mkdtempSync(join(parent,'surfaces-')),repo=join(run,'source'),state=join(run,'state'),title='Sage QA '+randomUUID().slice(0,8);
console.log('EVIDENCE '+run);
const base=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|COMSPEC|ProgramFiles(?:\(x86\))?|ProgramData|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|LANG|USERNAME|PLAYWRIGHT_BROWSERS_PATH)$/i.test(k)));
const token=randomUUID()+randomUUID(),auth={authorization:'Bearer '+token};
const hostEnv={...base,WORKER_LOCAL_TOKEN:token,MODEL_DEFAULT_MODEL:process.env.MODEL_NAME,MODEL_API_KEY:process.env.MODEL_API_KEY,MODEL_BASE_URL:process.env.MODEL_BASE_URL};
for(const [k,v] of Object.entries(process.env))if(k.startsWith('LLM_HEADER_'))hostEnv[k]=v;
const program=join(worker,'dist/host/main.js'),cli=join(worker,'dist/host/task-cli.js');
mkdirSync(repo);
function git(...args){execFileSync('git',args,{cwd:repo,stdio:'ignore',windowsHide:true});}
git('init','-q');writeFileSync(join(repo,'README.md'),'Sage surface acceptance\n');
if(aio){mkdirSync(join(repo,'site'));writeFileSync(join(repo,'site','index.html'),counterPage('aio'));}
git('add','.');
git('-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','-qm','Local acceptance fixture');
execFileSync(process.execPath,[program,'init','--state',state,'--project',repo,'--project-id','surfaces'],{cwd:worker,env:hostEnv,stdio:'ignore'});
let webCount=0;
const web=createServer((req,res)=>{
  if(req.method==='POST'&&req.url==='/increment'){res.end(String(++webCount));return;}
  if(aio){res.setHeader('Content-Type','text/html; charset=utf-8');res.end(counterPage('local'));return;}
  res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<title>Sage counter</title><button onclick="increment()">Increment web</button><output>Web count 0</output><script>async function increment(){document.querySelector("output").textContent="Web count "+await(await fetch("/increment",{method:"POST"})).text()}</script>');
});
await new Promise(done=>web.listen(0,'127.0.0.1',done));
const fixtures=(aio?[]:[0,1]).map(i=>spawn('powershell.exe',['-NoProfile','-STA','-File',join(desktop,'scripts/fixtures/surface-window.ps1')],{windowsHide:true,env:{...base,SAGE_FIXTURE_TITLE:title,SAGE_FIXTURE_RESULT:join(run,'count-'+i)},stdio:'ignore'}));
const host=spawn(process.execPath,[program,'serve','--state',state,'--discovery','standalone','--task-deadline-ms','600000'],{cwd:worker,env:hostEnv,windowsHide:true,stdio:['ignore','pipe','ignore']});
let app,page,cleanupTaskUrl;
try{
  const lines=createInterface({input:host.stdout});
  const url=await new Promise((yes,no)=>{
    const timer=setTimeout(()=>no(Error('Host readiness timeout')),60000);
    lines.on('line',l=>{if(l.startsWith('LOCAL_TASK_READY ')){clearTimeout(timer);yes(JSON.parse(l.slice(17)).url);}});
    host.once('exit',()=>{clearTimeout(timer);no(Error('Host exited'));});
  });
  lines.close();host.stdout.resume();
  const env={...base,WORKER_LOCAL_TOKEN:token,SAGE_PI_URL:url};
  const prompt='First call ask_user with method confirm and title "Connect fixtures" and wait for permission. After approval use ONLY sage_browser and sage_window, both real surfaces have been shared. On EACH tool: observe, locate the button named Increment web or Increment native respectively, click it exactly once using its element id and the current observation, epoch and session, then observe the updated value. Report both counters. Do not use bash, files or any other tools.';
  const task=JSON.parse(execFileSync(process.execPath,[cli,'start','--project','surfaces','--request',randomUUID(),'--prompt',aio?browserPrompt('local'):prompt,'--json'],{env,cwd:worker,encoding:'utf8'}));
  const taskUrl=url+'/local/v1/tasks/'+task.taskId;
  cleanupTaskUrl=taskUrl;
  app=await _electron.launch({executablePath:electron,args:[desktop,'--sage-pi','--pi-task='+task.taskId,'--pi-store='+task.storeId],cwd:desktop,env:{...env,CODEAGENT_DESKTOP_PROFILE_ROOT:join(run,'profile'),CODEAGENT_DESKTOP_PROFILE:'surfaces'}});
  page=await app.firstWindow();
  if(aio){
    await exerciseBrowserLocations({page,taskUrl,task,auth,run,state,localUrl:'http://127.0.0.1:'+web.address().port});
  }else await exerciseNativeSurfaces();
  async function exerciseNativeSurfaces(){
  const button=(name)=>page.getByRole('button',{name,exact:true});
  await button('浏览器').click();
  await page.getByLabel('开发服务地址').fill('http://127.0.0.1:'+web.address().port);
  await button('打开任务浏览器').click();
  await expect(page.getByAltText('任务浏览器实时画面')).toBeVisible({timeout:30000});
  await expect(page.locator('.surface-pane li')).toContainText(['Increment web']);
  await button('交给 Pi').click();
  await expect(page.locator('.surface-head')).toContainText('Pi 在控制');
  await page.screenshot({path:join(run,'browser.png')});
  await button('原生窗口').click();
  await button('查找 Windows 窗口').click();
  const windows=await (await fetch(taskUrl+'/surface-windows',{headers:auth})).json();
  const target=windows.find(w=>w.title===title && w.pid===fixtures[0].pid);
  assert.ok(target && windows.some(w=>w.title===title && w.pid===fixtures[1].pid),'two distinct native fixture windows');
  await page.getByLabel('测试窗口').selectOption({label:target.title+' · '+target.appName+' · '+target.windowId});
  await page.getByLabel('允许点击此窗口的控件').check();
  await button('共享此窗口十分钟').click();
  await expect(page.locator('.surface-pane li').filter({hasText:'Increment native'})).toBeVisible({timeout:20000});
  await button('交给 Pi').click();
  await expect(page.locator('.surface-head')).toContainText('Pi 在控制');
  await button('确认继续').click({timeout:180000});
  console.log('DESKTOP_SHARED_BOTH');
  const getView=async()=>(await fetch(taskUrl+'/workbench-view',{headers:auth})).json();
  let final;
  for(let i=0;i<220;i++){
    const view=await getView();
    if(view.state==='SUCCEEDED'){final=view;break;}
    if(['FAILED','BUDGET_EXCEEDED','CANCELLED'].includes(view.state))throw Error('Task '+view.state+' '+view.reason);
    await delay(1500);
  }
  assert.ok(final,'model run timed out');
  assert.equal(webCount,1);assert.equal(readFileSync(join(run,'count-0'),'utf8'),'1');assert.equal(existsSync(join(run,'count-1')),false);
  for(const toolName of ['sage_browser','sage_window'])assert.ok(final.activity.some(e=>e.toolName===toolName&&e.kind==='TOOL_END'&&!e.isError));
  await button('接手').click();
  await expect(page.locator('.surface-pane li').filter({hasText:'Native count 1'})).toBeVisible();
  await page.screenshot({path:join(run,'window.png')});
  await button('浏览器').click();await button('接手').click();
  await expect(page.locator('.surface-text')).toContainText('Web count 1');
  await button('结束共享').click();
  await expect(button('打开任务浏览器')).toBeVisible();
  await button('原生窗口').click();await button('结束共享').click();
  await expect(button('查找 Windows 窗口')).toBeVisible();
  assert.deepEqual(await (await fetch(taskUrl+'/surfaces',{headers:auth})).json(),[]);
  const evidence={task:task.taskId,turn:final.targetCommandId,session:final.nativeSessionId,model:final.model,browserCount:webCount,nativeCount:1,otherWindowCount:0,sharingClosed:true,tools:final.activity.filter(e=>e.kind==='TOOL_END').map(e=>({name:e.toolName,error:!!e.isError}))};
  writeFileSync(join(run,'evidence.json'),JSON.stringify(evidence,null,2));
  console.log('SURFACES_PASS '+JSON.stringify(evidence));
  }
}catch(e){console.error('FAILED '+e.message);if(page){await page.screenshot({path:join(run,'failure.png'),timeout:5000}).catch(()=>{});console.error('PANEL '+(await page.locator('.surface-pane [role=alert]').allTextContents()).join(' '));}throw e;}
finally{
  for(const f of fixtures)f.kill();
  if(app){
    const fallback=setTimeout(()=>app.process().kill(),5000);
    try{await app.close().catch(()=>{});}finally{clearTimeout(fallback);}
  }
  try{
    if(aio&&cleanupTaskUrl){
      const get=async path=>(await fetch(cleanupTaskUrl+'/'+path,{headers:auth,signal:AbortSignal.timeout(3000)})).json();
      const view=await get('workbench-view');
      for(const surface of await get('surfaces')){
        await fetch(cleanupTaskUrl+'/surfaces',{method:'POST',headers:{...auth,'content-type':'application/json'},
          body:JSON.stringify({action:'close',kind:surface.kind,session:surface.session,epoch:surface.epoch,turn:view.targetCommandId,client:'fixture-cleanup',requestKey:randomUUID()}),signal:AbortSignal.timeout(15000)});
      }
    }
  }finally{host.kill();web.closeAllConnections();web.close();}
}
