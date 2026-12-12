import assert from 'node:assert/strict';
import {spawn,execFileSync,execFile} from 'node:child_process';
import {createInterface} from 'node:readline';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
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
const run=mkdtempSync(join(parent,'link-cc-')),state=join(run,'state'),repo=join(run,'repository');
const git=(dir,...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8',windowsHide:true}).trimEnd();
mkdirSync(repo);git(repo,'init','-q');git(repo,'-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','--allow-empty','-qm','fixture');
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|COMSPEC|ProgramFiles(?:\(x86\))?|ProgramData|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|USERNAME|LANG)$/i.test(k)));
Object.assign(env,{SAGE_PI_DESKTOP_STATE:state,CODEAGENT_DESKTOP_PROFILE_ROOT:join(run,'profile'),CODEAGENT_DESKTOP_PROFILE:'p0-acceptance'});
const dir=join(run,'配置 目录'),codex=join(run,'codex'),claude=join(run,'claude');
Object.assign(env,{USERPROFILE:run,HOME:run,CC_SWITCH_DIR:dir,CODEX_HOME:codex,CLAUDE_CONFIG_DIR:claude,AGENT_LINK_WINDOWS_STATE:state});
for(const folder of [dir,codex,claude,state])mkdirSync(folder,{recursive:true});
const link=process.env.CC_TEST_LINK;
const engines=['claude','codex'];
const agents=engines.map(engine=>({engine,key:engine+'-local',executable:process.env['CC_TEST_'+engine.toUpperCase()],project:repo,enabled:true,skipPermissions:false}));
for(const a of agents)assert.ok(existsSync(a.executable));
const hostExe=join(link,'AgentLink.Host.exe');assert.ok(existsSync(hostExe));
writeFileSync(join(state,'agents.json'),JSON.stringify({agents}));
const db=new DatabaseSync(join(dir,'cc-switch.db'));
db.exec('PRAGMA journal_mode=WAL;CREATE TABLE providers(id TEXT,app_type TEXT,name TEXT,is_current INTEGER,settings_config TEXT,meta TEXT)');
const insert=db.prepare("INSERT INTO providers VALUES(?,?,?,?,?,'{}')");
const hits=[],servers=[],profiles={},secrets=[],marker=randomUUID();
let child,browser,page,host;
function response(res,engine,target,model){
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  function emit(type,fields){res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n');}
  const text='CC-reply-'+target,id='msg_'+randomUUID();
  if(engine==='claude'){
    emit('message_start',{message:{id,type:'message',role:'assistant',model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}});
    emit('content_block_start',{index:0,content_block:{type:'text',text:''}});
    emit('content_block_delta',{index:0,delta:{type:'text_delta',text}});
    emit('content_block_stop',{index:0});emit('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}});emit('message_stop',{});
  }else{
    const reply={id:'resp_'+randomUUID(),model,object:'response',created_at:Math.floor(Date.now()/1000)};
    const item={id,type:'message',role:'assistant',content:[{type:'output_text',text,annotations:[]}],status:'completed'};
    emit('response.created',{response:{...reply,status:'in_progress',output:[]}});
    emit('response.output_item.added',{output_index:0,item:{...item,content:[],status:'in_progress'}});
    emit('response.output_text.delta',{item_id:id,output_index:0,content_index:0,delta:text});
    emit('response.output_item.done',{output_index:0,item});
    emit('response.completed',{response:{...reply,status:'completed',output:[item],usage:{input_tokens:10,output_tokens:5,total_tokens:15}}});
  }
  res.end();
}
for(const target of ['A','B']){
  const secret=randomUUID();secrets.push(secret);
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);
    if(!/\/(messages|responses)(\?|$)/.test(req.url)){res.writeHead(404);res.end('{}');return;}
    const engine=req.url.includes('/messages')?'claude':'codex';
    let text=Buffer.concat(chunks);
    if(req.headers['content-encoding']==='zstd')text=(await import('node:zlib')).zstdDecompressSync(text);
    const body=JSON.parse(text);const content=JSON.stringify(body);
    const hit={target,engine,model:body.model,auth:req.headers.authorization==='Bearer '+secret||req.headers['x-api-key']===secret,
      marked:content.includes(marker),correct:content.includes(marker+target)&&!content.includes(marker+(target==='A'?'B':'A'))};
    hits.push(hit);console.log('request',JSON.stringify(hit));response(res,engine,target,body.model);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));servers.push(server);
  const url='http://127.0.0.1:'+server.address().port;
  profiles[target]={claude:{env:{ANTHROPIC_BASE_URL:url,ANTHROPIC_AUTH_TOKEN:secret,ANTHROPIC_DEFAULT_SONNET_MODEL:'model-'+target}},
    codex:{auth:{OPENAI_API_KEY:secret},config:'model="shared-model"\nmodel_provider="local"\n[model_providers.local]\nname="Local"\nbase_url="'+url+'/v1"\nwire_api="responses"\n'}};
  for(const engine of engines)insert.run(target,engine,target,Number(target==='B'),JSON.stringify(profiles[target][engine]));
}
function switchTo(target){
  writeFileSync(join(dir,'settings.json'),JSON.stringify({currentProviderClaude:target,currentProviderCodex:target}));
  const p=profiles[target];
  writeFileSync(join(claude,'settings.json'),JSON.stringify(p.claude));
  writeFileSync(join(codex,'config.toml'),p.codex.config+'\n[windows]\nsandbox="unelevated"\n');
  writeFileSync(join(codex,'auth.json'),JSON.stringify(p.codex.auth));
}
switchTo('B');
async function launch(){
  child=spawn(exe,[...(process.env.SAGE_CODE_TEST_EXECUTABLE?[]:[desktop]),'--agent-link','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0'],{cwd:dirname(exe),env,windowsHide:false,stdio:['ignore','ignore','pipe']});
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
  await expect.poll(()=>browser.contexts()[0].pages().find(p=>p.url()==='app://codeagent/link.html')?.url(),{timeout:30000}).toBe('app://codeagent/link.html');
  page=browser.contexts()[0].pages().find(p=>p.url()==='app://codeagent/link.html');page.setDefaultTimeout(20000);
}
const button=name=>page.getByRole('button',{name,exact:true});
const provider=()=>page.getByLabel('供应商',{exact:true});
const model=()=>page.getByLabel('模型',{exact:true});
async function send(engine,target,turn){
  const previous=hits.filter(h=>h.marked).length;
  if((engine==='claude'||turn===3) && await page.getByLabel('权限模式').inputValue()!=='open'){
    await page.getByLabel('权限模式').selectOption('open');await button('确认').click();
  }
  await page.getByLabel('消息',{exact:true}).fill(marker+target+' '+engine+' '+turn);
  await page.locator('.send').click();
  await expect.poll(()=>hits.filter(h=>h.marked).length,{timeout:35000}).toBeGreaterThan(previous);
  await expect(page.locator('.session-row[aria-current=true]')).toBeVisible({timeout:30000});
  await expect(page.locator('.thread-body')).toContainText('CC-reply-'+target,{timeout:30000});
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue('',{timeout:20000});
  await delay(1600);
}
async function test(engine){
  console.log('testing',engine);
  await button(engine==='claude'?'Claude Code':'Codex').click();
  await page.locator('.new-thread').click();
  await expect(provider()).toBeVisible({timeout:30000});
  await provider().selectOption({label:'A · 仅此会话'});
  await model().selectOption(engine==='claude'?'sonnet':'shared-model');
  await page.getByLabel('推理强度').selectOption('medium');
  await send(engine,'A',1);
  await expect(provider().locator('option:checked')).toHaveText('A · 仅此会话');
  await send(engine,'A',2);
  await page.locator('.new-thread').click();
  await expect(provider()).toHaveValue('follow');
  await button('刷新供应商').click();await delay(600);
  await model().selectOption(engine==='claude'?'sonnet':'shared-model');
  await send(engine,'B',1);
  switchTo('A');
  const start=Date.now();await button('刷新供应商').click();
  await expect(provider().locator('option:checked')).toContainText('跟随本机 · A',{timeout:10000});
  console.log('refresh',Date.now()-start);
  await expect(page.locator('.composer-status')).toContainText('变化');
  switchTo('B');await button('刷新供应商').click();
  await expect(provider().locator('option:checked')).toContainText('跟随本机 · B');
  if(engine==='codex'){
    await page.locator('.new-thread').click();
    await provider().selectOption({label:'A · 仅此会话'});
    await model().selectOption('shared-model');
    await send(engine,'A',3);
  }
}
try{
  host=spawn(hostExe,[],{env,cwd:link,windowsHide:true,stdio:'ignore'});
  console.log('test root',run);
  await delay(5500);await launch();
  for(const engine of engines)if(!process.env.CC_TEST_ENGINE||process.env.CC_TEST_ENGINE===engine)await test(engine);
  const business=hits.filter(h=>h.marked);
  assert.ok(business.every(h=>h.auth&&h.correct&&h.model===(h.engine==='claude'?'model-'+h.target:'shared-model')));
  for(const engine of engines)if(!process.env.CC_TEST_ENGINE||process.env.CC_TEST_ENGINE===engine)assert.deepEqual(business.filter(h=>h.engine===engine).map(h=>h.target),engine==='codex'?['A','A','B','A']:['A','A','B']);
  const ui=await page.evaluate(()=>JSON.stringify([localStorage,document.body.innerText]));
  for(const key of secrets){
    assert.ok(!ui.includes(key));
    for(const a of agents)assert.ok(!readFileSync(join(state,'agents',a.key,'ledger.json')).includes(key));
  }
  assert.ok(!process.env.CC_TEST_ENGINE,'partial engine diagnostic');
  console.log('LINK_PASS',JSON.stringify({packaged:!!process.env.SAGE_CODE_TEST_EXECUTABLE,skipped:0,requests:business.length}));
}catch(e){
  console.error('failed',e.message.slice(0,300),'host',host?.exitCode);
  if(page)console.error('UI',await page.locator('body').innerText({timeout:3000}).then(t=>secrets.some(k=>t.includes(k))?'REDACTED':t.slice(-550)).catch(()=>''));
  process.exitCode=1;
}finally{
  await browser?.close().catch(()=>{});child?.kill();host?.kill();db.close();
  for(const server of servers){server.closeAllConnections();server.close();}
}
