import assert from 'node:assert/strict';
import {probeCommand,watchRenderer} from './cc-switch-sentinel.mjs';
import {spawn,execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium,expect} from '@playwright/test';

const approveProbe=process.argv.includes('--check-approved-tools');
const probeWorkspace=approveProbe||process.argv.includes('--check-workspace-tools');
const probe=probeWorkspace||process.argv.includes('--check-tools');
let verifyRenderer;

const ordinaryLogin=process.argv.includes('--ordinary');
const oldDesktop=process.argv.includes('--old-desktop');
const desktop=oldDesktop?process.env.CC_TEST_OLD_DESKTOP:resolve(dirname(fileURLToPath(import.meta.url)),'..');
if(oldDesktop)assert.ok(desktop&&!process.env.SAGE_CODE_TEST_EXECUTABLE);
const exe=process.env.SAGE_CODE_TEST_EXECUTABLE||createRequire(import.meta.url)('electron');
const parent=process.env.SAGE_PI_EVIDENCE_DIR||tmpdir();mkdirSync(parent,{recursive:true});
const run=mkdtempSync(join(parent,'link-cc-')),state=join(run,'state'),repo=join(run,'repository');
const git=(dir,...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8',windowsHide:true}).trimEnd();
mkdirSync(repo);git(repo,'init','-q');git(repo,'-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','--allow-empty','-qm','fixture');
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|COMSPEC|ProgramFiles(?:\(x86\))?|ProgramData|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|USERNAME|LANG)$/i.test(k)));
Object.assign(env,{SAGE_PI_DESKTOP_STATE:state,CODEAGENT_DESKTOP_PROFILE_ROOT:join(run,'profile'),CODEAGENT_DESKTOP_PROFILE:'p0-acceptance'});
const dir=join(run,'配置 目录'),codex=join(run,'.codex'),claude=join(run,'.claude');
Object.assign(env,{USERPROFILE:run,HOME:run,CC_SWITCH_DIR:dir,CODEX_HOME:codex,CLAUDE_CONFIG_DIR:claude,AGENT_LINK_WINDOWS_STATE:state});
for(const folder of [dir,codex,claude,state])mkdirSync(folder,{recursive:true});
const link=process.env.CC_TEST_LINK;
const engines=['claude','codex'];
const changeModel=process.argv.includes('--switch-model');
const approval=process.argv.includes('--approval');
const terminal=process.argv.includes('--terminal');
const isolation=process.argv.includes('--isolation');
const parallel=process.argv.includes('--parallel');
const {promise:hold,resolve:release}=Promise.withResolvers();
const policy=process.argv.includes('--policy');
const agents=engines.map(engine=>({engine,key:engine+'-local',...(policy?{provider:engine==='codex'?'cc':'official'}:{}),executable:process.env['CC_TEST_'+engine.toUpperCase()],project:repo,enabled:true,skipPermissions:false}));
if(isolation){
  assert.ok(parallel);
  const project=join(run,'other','repository');
  mkdirSync(project,{recursive:true});git(project,'init','-q');
  git(project,'-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','--allow-empty','-qm','fixture');
  agents.push({...agents.find(a=>a.engine==='codex'),key:'codex-peer',project});
}
for(const a of agents)assert.ok(existsSync(a.executable));
const hostExe=join(link,'AgentLink.Host.exe');assert.ok(existsSync(hostExe));
writeFileSync(join(state,'agents.json'),JSON.stringify({agents}));
const db=new DatabaseSync(join(dir,'cc-switch.db'));
db.exec('PRAGMA journal_mode=WAL;CREATE TABLE providers(id TEXT,app_type TEXT,name TEXT,is_current INTEGER,settings_config TEXT,meta TEXT)');
const insert=db.prepare("INSERT INTO providers VALUES(?,?,?,?,?,'{}')");
const hits=[],servers=[],profiles={},secrets=[],marker=randomUUID();
let child,browser,page,host;
function response(res,engine,target,model,tool){
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  function emit(type,fields){res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n');}
  const text='CC-reply-'+target,id='msg_'+randomUUID();
  if(engine==='claude'){
    emit('message_start',{message:{id,type:'message',role:'assistant',model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}});
    if(probe&&tool){
      emit('content_block_start',{index:0,content_block:{type:'tool_use',name:tool,id:'toolu_'+randomUUID(),input:{}}});
      emit('content_block_delta',{index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify({command:probeCommand(secrets)})}});
      emit('content_block_stop',{index:0});
      emit('message_delta',{delta:{stop_reason:'tool_use',stop_sequence:null},usage:{output_tokens:5}});
      emit('message_stop',{});return res.end();
    }
    emit('content_block_start',{index:0,content_block:{type:'text',text:''}});
    emit('content_block_delta',{index:0,delta:{type:'text_delta',text}});
    emit('content_block_stop',{index:0});emit('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}});emit('message_stop',{});
  }else{
    const reply={id:'resp_'+randomUUID(),model,object:'response',created_at:Math.floor(Date.now()/1000)};
    if(tool){
      const command=probe?probeCommand(secrets):'Write-Output cc-approval-fixture';
      const args=tool==='exec_command'?{cmd:command}:{command};
      if(approval||approveProbe)Object.assign(args,{sandbox_permissions:'require_escalated',justification:'Confirm the isolated test output'});
      const call={id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),type:'function_call',status:'completed',
        name:tool,arguments:JSON.stringify(args)};
      emit('response.created',{response:{...reply,status:'in_progress',output:[]}});
      emit('response.output_item.added',{output_index:0,item:{...call,arguments:'',status:'in_progress'}});
      emit('response.function_call_arguments.delta',{item_id:call.id,output_index:0,delta:call.arguments});
      emit('response.output_item.done',{output_index:0,item:call});
      emit('response.completed',{response:{...reply,status:'completed',output:[call],usage:{input_tokens:10,output_tokens:5,total_tokens:15}}});
      return res.end();
    }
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
    if(isolation)hit.images=(content.match(/"type":"input_image"/g)??[]).length;
    hits.push(hit);console.log('request',JSON.stringify(hit));if(parallel&&hit.marked)await hold;
    const first=probe&&hit.marked&&hits.filter(h=>h.engine===engine&&h.marked).length===1;
    const tool=(first||(approval&&hits.length===1))&&body.tools?.find(t=>['Bash','exec_command','shell_command'].includes(t.name))?.name;
    if(probe&&hit.marked)hit.checked=content.includes('cc-tool-clean')&&!content.includes('cc-tool-unsafe');
    if(approval&&hits.length===1)console.log('request approval',tool||'no tool');
    response(res,engine,target,body.model,tool);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));servers.push(server);
  const url='http://127.0.0.1:'+server.address().port;
  profiles[target]={claude:{env:{ANTHROPIC_BASE_URL:url,ANTHROPIC_AUTH_TOKEN:secret,ANTHROPIC_DEFAULT_SONNET_MODEL:'model-'+target,...(changeModel?{ANTHROPIC_DEFAULT_HAIKU_MODEL:'light-'+target}:{})}},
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
if(ordinaryLogin)env.CC_SWITCH_DIR=join(run,'no-cc-switch');
const live=join(dir,'live-state.json');
const attach=(mode='proxy')=>writeFileSync(live,JSON.stringify({apps:{codex:{mode,attached:true,proxy_route:'A'}}}));
if(policy){
  attach();
  db.exec('CREATE TABLE proxy_config(app_type TEXT,listen_address TEXT,listen_port INTEGER,enabled INTEGER);CREATE TABLE settings(key TEXT,value TEXT)');
  db.prepare('INSERT INTO proxy_config VALUES(?,?,?,1)').run('codex','127.0.0.1',servers[0].address().port);
  db.prepare('INSERT INTO settings VALUES(?,?)').run('gateway_token',secrets[0]);
}
async function exerciseApproval(){
  const {LinkHost}=createRequire(import.meta.url)('../dist-electron/electron/main/link/pipe.js');
  process.env.AGENT_LINK_WINDOWS_STATE=state;
  const pipe=new LinkHost(),id='codex-local';
  const call=(operation,args)=>pipe.call({id,operation:'agentWorkbench'+operation,args});
  await expect.poll(async()=>(await call('Capabilities')).data?.providerComposeVersion,{timeout:30000}).toBe(1);
  const info=(await call('Capabilities')).data,{ref,revision}=info.ccSwitch.providers.find(p=>p.name==='A');
  const args={backendStoreId:info.backendStoreId,hostRouteRevision:info.hostRouteRevision,accessMode:'workspace',model:'shared-model',
    text:marker+'A approval test',requestKey:'desktop-'+randomUUID(),workbenchProvider:{ref,revision}};
  const accepted=await call('ProviderCompose',args);
  assert.ok(accepted.ok,accepted.error);
  const taskId=accepted.data.taskId;
  const task=()=>JSON.parse(readFileSync(join(state,'agents',id,'ledger.json'))).tasks[taskId];
  await expect.poll(()=>task()?.nativeSessionId,{timeout:30000}).toBeTruthy();
  const sessionId=task().nativeSessionId;
  const current=async()=>(await call('Run',{sessionId,taskId})).data?.run;
  await expect.poll(async()=>(await current())?.requests?.length,{timeout:20000}).toBe(1);
  db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
  try{
    const busy=await call('Capabilities');
    assert.equal(busy.data.ccSwitch.error,'CC_CATALOG_UNAVAILABLE');
    const active=await current();
    assert.ok(active.stop&&active.requests.length===1);
    const start=Date.now();
    const stopped=await call('Action',{sessionId,taskId,generation:active.generation,commandId:active.commandId,
      requestKey:'desktop-'+randomUUID(),kind:'stop'});
    assert.ok(stopped.ok,stopped.error);
    assert.equal(stopped.data.state,'APPLIED');
    console.log('stop during lock',Date.now()-start);
  }finally{db.exec('ROLLBACK');}
  await expect.poll(()=>task().state,{timeout:15000}).toBe('CANCELLED');
  assert.equal(hits.length,1);
  assert.ok(hits[0].auth&&hits[0].correct&&hits[0].target==='A');
  console.log('APPROVAL_PASS pending native request remains readable with SQLite locked, stop applied without approval');
}
async function exerciseCatalog(){
  const {LinkHost}=createRequire(import.meta.url)('../dist-electron/electron/main/link/pipe.js');
  process.env.AGENT_LINK_WINDOWS_STATE=state;
  const pipe=new LinkHost(),id='codex-local';
  const call=(operation,args)=>pipe.call({id,operation:'agentWorkbench'+operation,args});
  const caps=async()=>{
    const result=await call('Capabilities');
    assert.ok(!secrets.some(s=>JSON.stringify(result).includes(s)));
    return result.data;
  };
  await expect.poll(async()=>(await caps())?.providerComposeVersion,{timeout:30000}).toBe(1);
  const info=await caps(),{ref,revision}=info.ccSwitch.providers.find(p=>p.name==='A');
  const stale=async()=>{
    const args={backendStoreId:info.backendStoreId,hostRouteRevision:info.hostRouteRevision,accessMode:'workspace',model:'shared-model',
      text:marker+'A invalid',requestKey:'desktop-'+randomUUID(),workbenchProvider:{ref,revision}};
    const reply=await call('ProviderCompose',args);
    assert.equal(reply.error,'CC_PROVIDER_CHANGED');
    assert.equal(hits.length,0);
  };
  const update=db.prepare("UPDATE providers SET settings_config=? WHERE id='A' AND app_type='codex'");
  const original=JSON.stringify(profiles.A.codex);
  update.run(original.replace('/v1','/v2'));await stale();
  update.run('{');
  const bad=await caps();
  assert.equal(bad.ccSwitch.providers.find(p=>p.name==='A').models.length,0);
  assert.equal(bad.ccSwitch.providers.find(p=>p.name==='B').models.length,1);
  await stale();
  db.exec("UPDATE providers SET id='replacement' WHERE id='A' AND app_type='codex'");
  db.prepare("UPDATE providers SET settings_config=? WHERE id='replacement'").run(original);
  await stale();
  db.exec("BEGIN");
  for(let n=0;n<260;n++)insert.run('x'+n,'codex','x'+n,0,original);
  db.exec("COMMIT");
  const large=await caps();
  assert.equal(large.ccSwitch.error,'CC_CATALOG_TOO_LARGE');
  assert.deepEqual(large.ccSwitch.providers,[]);
  db.exec("DELETE FROM providers WHERE id LIKE 'x%';PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  const start=Date.now();
  try{
    const busy=await caps();
    assert.equal(busy.ccSwitch.error,'CC_CATALOG_UNAVAILABLE');
    assert.ok(Date.now()-start<5000);
  }finally{db.exec('ROLLBACK');}
  const duration=Date.now()-start;
  assert.equal((await caps()).ccSwitch.providers.length,2);
  assert.equal(hits.length,0);
  console.log('CATALOG_PASS WAL, URL edit, corrupt row, replaced id, >256, busy and recovery',duration);
}
async function exerciseMixed(){
  const {LinkHost}=createRequire(import.meta.url)('../dist-electron/electron/main/link/pipe.js');
  process.env.AGENT_LINK_WINDOWS_STATE=state;
  const pipe=new LinkHost(),id='claude-local';
  const call=(operation,args)=>pipe.call({id,operation,args});
  const caps=async()=>(await call('agentWorkbenchCapabilities')).data;
  await expect.poll(async()=>(await caps())?.providerComposeVersion,{timeout:30000}).toBe(1);
  const info=await caps(),{ref,revision}=info.ccSwitch.providers.find(p=>p.name==='A');
  const common={accessMode:'open',model:'sonnet'};
  const a={...common,text:marker+'A pinned',requestKey:'desktop-'+randomUUID(),workbenchProvider:{ref,revision},
    backendStoreId:info.backendStoreId,hostRouteRevision:info.hostRouteRevision};
  const first=await call('agentWorkbenchProviderCompose',a);
  assert.ok(first.ok,first.error);
  const ledger=()=>Object.values(JSON.parse(readFileSync(join(state,'agents',id,'ledger.json'))).tasks);
  await expect.poll(()=>ledger().at(-1)?.state,{timeout:30000}).toBe('SUCCEEDED');
  const sessionId=ledger().at(-1).nativeSessionId;
  assert.ok(sessionId);
  const ordinary={...common,text:marker+'B ordinary',requestKey:'desktop-'+randomUUID()};
  await expect.poll(async()=>(await call('agentSessionList')).data?.items?.some(t=>t.id===sessionId),{timeout:12000}).toBe(true);
  const forbidden=()=>call('agentWorkbenchCompose',{...ordinary,sessionId,requestKey:'desktop-'+randomUUID()});
  assert.ok(!(await forbidden()).ok,'legacy resume must not override pin');
  async function restart(folder){
    assert.ok(folder&&existsSync(join(folder,'AgentLink.Host.exe')));
    const done=new Promise(resolve=>host.once('exit',resolve));
    host.kill();await done;await delay(1300);
    host=spawn(join(folder,'AgentLink.Host.exe'),[],{env,cwd:folder,windowsHide:true,stdio:'ignore'});
    await delay(4500);
    await expect.poll(async()=>(await caps())?.desktopComposer,{timeout:30000}).toBe(true);
    await expect.poll(async()=>{
      const history=await call('agentSessionList');
      return history.ok ? history.data?.items?.some(t=>t.id===sessionId)||'missing '+history.data?.items?.length : history.error;
    },{timeout:15000}).toBe(true);
    assert.ok(ledger().some(t=>t.taskId===first.data.taskId));
  }
  db.exec("DELETE FROM providers WHERE id='A' AND app_type='claude'");
  await restart(process.env.CC_TEST_OLD_LINK);
  assert.equal((await caps()).providerComposeVersion,undefined);
  assert.ok(!(await call('agentWorkbenchProviderCompose',a)).ok);
  assert.ok(!(await forbidden()).ok);
  console.log('old Host + new bridge: history present, pin guarded');
  await restart(process.env.CC_TEST_OLD_BRIDGE);
  const legacy=await caps();
  assert.equal(legacy.providerComposeVersion,undefined);
  assert.equal(legacy.ccSwitch,undefined);
  assert.ok(!(await call('agentWorkbenchProviderCompose',a)).ok);
  assert.equal(hits.length,1);
  const reply=await call('agentWorkbenchCompose',ordinary);
  assert.ok(reply.ok,reply.error);
  await expect.poll(()=>ledger().at(-1)?.state,{timeout:30000}).toBe('SUCCEEDED');
  await restart(link);
  const restored=await caps();
  assert.equal(restored.providerComposeVersion,1);
  assert.ok(!(await forbidden()).ok);
  const stale=await call('agentWorkbenchProviderCompose',{...a,sessionId,requestKey:'desktop-'+randomUUID(),
    backendStoreId:restored.backendStoreId,hostRouteRevision:restored.hostRouteRevision});
  assert.ok(!stale.ok,'removed provider must not resume with the current default');
  assert.deepEqual(hits.filter(h=>h.marked).map(h=>h.target),['A','B']);
  assert.ok(hits.every(h=>h.auth&&h.correct));
  console.log('MIXED_PASS old Host, old bridge, legacy operation, rollback history and restored guard');
}
async function exerciseParallel(){
  const {LinkHost}=createRequire(import.meta.url)('../dist-electron/electron/main/link/pipe.js');
  process.env.AGENT_LINK_WINDOWS_STATE=state;
  const pipe=new LinkHost(),id='codex-local';
  const call=(operation,args)=>pipe.call({id,operation:'agentWorkbench'+operation,args});
  const caps=async()=>(await call('Capabilities')).data;
  await expect.poll(async()=>(await caps())?.providerComposeVersion,{timeout:30000}).toBe(1);
  const info=await caps(),{ref,revision}=info.ccSwitch.providers.find(p=>p.name==='A');
  const common={backendStoreId:info.backendStoreId,hostRouteRevision:info.hostRouteRevision,accessMode:'workspace',model:'shared-model'};
  const a={...common,text:marker+'A pinned',requestKey:'desktop-'+randomUUID(),workbenchProvider:{ref,revision}};
  const b={...common,text:marker+'B follow',requestKey:'desktop-'+randomUUID(),workbenchProvider:{ref:'follow',revision:info.ccSwitch.revision}};
  if(isolation){
    const path=join(run,'fixture.png');
    writeFileSync(path,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQMHAAAAEEAJGibWOuAAAAAElFTkSuQmCC','base64'));
    const item=await call('Attach',{path});
    assert.ok(item.ok,item.error);
    a.materials=[{materialRef:item.data.materialRef,sha256:item.data.sha256}];
  }
  // Close a real named pipe after writing the frame and before reading the receipt.
  const {createConnection}=await import('node:net');
  const name='\\\\.\\pipe\\Steercrew.AgentLink.'+await pipe.identity();
  const frame=Buffer.from(JSON.stringify({id,operation:'agentWorkbenchProviderCompose',args:a}));
  const size=Buffer.alloc(4);size.writeUInt32LE(frame.length);
  await new Promise((resolve,reject)=>{
    const s=createConnection(name);s.once('error',reject);
    s.once('connect',()=>s.write(Buffer.concat([size,frame]),()=>{s.destroy();resolve();}));
  });
  const receipt=()=>call('ProviderReceipt',{backendStoreId:a.backendStoreId,requestKey:a.requestKey});
  await expect.poll(async()=>(await receipt()).data?.taskId,{timeout:18000}).toBeTruthy();
  const task=(await receipt()).data.taskId;
  assert.equal((await call('ProviderCompose',a)).data.taskId,task);
  const second=await call('ProviderCompose',b);
  assert.ok(second.ok,second.error);
  assert.notEqual(second.data.taskId,task);
  await expect.poll(()=>hits.filter(h=>h.marked).length,{timeout:40000}).toBe(2);
  switchTo('A');
  release();
  await delay(2000);
  if(terminal){
    const taskRow=()=>JSON.parse(readFileSync(join(state,'agents',id,'ledger.json'))).tasks[task];
    await expect.poll(()=>taskRow()?.state,{timeout:35000}).toBe('SUCCEEDED');
    const sessionId=taskRow().nativeSessionId;
    assert.match(sessionId,/^[0-9a-f-]+$/);
    const pty=createRequire(import.meta.url)('node-pty');
    const tui=pty.spawn(agents.find(a=>a.key===id).executable,['--no-daemon','resume',sessionId],{
      name:'xterm-256color',cols:110,rows:30,cwd:repo,env:{...env,TERM:'xterm-256color'}});
    let output=false,closed=false;
    tui.onData(data=>{
      output=true;
      if(data.includes('\x1b[6n'))tui.write('\x1b[1;1R');
    });
    const done=new Promise(resolve=>tui.onExit(()=>{closed=true;resolve();}));
    const attempt={...a,sessionId,requestKey:'desktop-'+randomUUID()};
    try{
      await expect.poll(()=>output&&!closed,{timeout:15000}).toBe(true);
      const line=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
        '(Get-CimInstance Win32_Process -Filter "ProcessId='+tui.pid+'").CommandLine'],{encoding:'utf8',windowsHide:true});
      assert.ok(line.includes(sessionId),'real TUI did not retain the native session');
      assert.ok(!closed);
      const other=info.ccSwitch.providers.find(p=>p.name==='B');
      const conflict=await call('ProviderCompose',{...attempt,workbenchProvider:{ref:other.ref,revision:other.revision}});
      console.log('terminal override',conflict.error,'alive',!closed);
      assert.equal(conflict.error,'MODEL_OVERRIDE_REQUIRES_IDLE');
      assert.ok(!closed);
      assert.equal(hits.filter(h=>h.marked).length,2);
    }finally{
      if(!closed)tui.write('\x03\x03');
      await Promise.race([done,delay(1800)]);
      if(!closed){
        try{process.kill(tui.pid);}catch{}
        await Promise.race([done,delay(3000)]);
      }
    }
    assert.ok(closed);
    const retry=await call('ProviderCompose',{...attempt,requestKey:'desktop-'+randomUUID()});
    assert.ok(retry.ok,retry.error);
    await expect.poll(()=>hits.filter(h=>h.marked).length,{timeout:45000}).toBe(3);
    console.log('TERMINAL_PASS real Codex resume, live override refused, sent after terminal exit');
  }
  if(isolation){
    const peer=(operation,args)=>pipe.call({id:'codex-peer',operation:'agentWorkbench'+operation,args});
    const remote=(await peer('Capabilities')).data;
    assert.notEqual(remote.backendStoreId,info.backendStoreId);
    assert.equal((await peer('ProviderReceipt',{backendStoreId:a.backendStoreId,requestKey:a.requestKey})).error,'STORE_IDENTITY_CHANGED');
    const other=remote.ccSwitch.providers.find(p=>p.name==='A');
    const next={...common,text:a.text,requestKey:'desktop-'+randomUUID(),backendStoreId:remote.backendStoreId,
      hostRouteRevision:remote.hostRouteRevision,workbenchProvider:{ref:other.ref,revision:other.revision}};
    const rejected=await peer('ProviderCompose',{...next,materials:a.materials,requestKey:'desktop-'+randomUUID()});
    assert.ok(!rejected.ok,'foreign attachment accepted');
    console.log('foreign attachment',rejected.error);
    const third=await peer('ProviderCompose',next);
    assert.ok(third.ok,third.error);
    await expect.poll(()=>hits.filter(h=>h.marked).length,{timeout:50000}).toBe(3);
    assert.equal(hits.filter(h=>h.images===1&&h.target==='A').length,1);
    assert.equal(hits.reduce((n,h)=>n+h.images,0),1);
    const list=async key=>(await pipe.call({id:key,operation:'agentSessionList'})).data.items.map(item=>item.taskId);
    await expect.poll(()=>list('codex-peer'),{timeout:15000}).toContain(third.data.taskId);
    assert.ok(!(await list(id)).includes(third.data.taskId));
    assert.ok(!(await list('codex-peer')).includes(task));
    console.log('ISOLATED_PASS same project name and prompt, two stores, image received once');
  }
  const changed=await call('ProviderCompose',{...b,requestKey:'desktop-'+randomUUID()});
  assert.ok(!changed.ok, 'stale follow accepted');console.log('stale follow',changed.error);
  db.prepare('DELETE FROM providers WHERE app_type=? AND id=?').run('codex','A');
  const denied=await call('ProviderCompose',{...a,requestKey:'desktop-'+randomUUID()});
  assert.ok(!denied.ok,'missing pin accepted');console.log('deleted provider',denied.error);
  assert.deepEqual(hits.filter(h=>h.marked).map(h=>h.target).sort(),isolation||terminal?['A','A','B']:['A','B']);
  assert.ok(hits.every(h=>h.auth&&h.correct&&h.model==='shared-model'));
  console.log('PARALLEL_PASS fixed A + follow B, closed pipe recovered once, old selections blocked');
}
async function exercisePolicy(){
  const {LinkHost}=createRequire(import.meta.url)('../dist-electron/electron/main/link/pipe.js');
  process.env.AGENT_LINK_WINDOWS_STATE=state;
  const pipe=new LinkHost();
  const call=(engine,operation,args)=>pipe.call({id:engine+'-local',operation:'agentWorkbench'+operation,args});
  const caps=async engine=>(await call(engine,'Capabilities')).data;
  for(const engine of engines){
    await expect.poll(async()=>(await caps(engine))?.providerComposeVersion,{timeout:30000}).toBe(1);
    const info=await caps(engine);
    assert.deepEqual(info.ccSwitch.providers,[]);
    assert.equal(info.routeMode,engine==='codex'?'proxy':'direct');
    assert.ok(!secrets.some(k=>JSON.stringify(info).includes(k)));
    const args={backendStoreId:info.backendStoreId,hostRouteRevision:info.hostRouteRevision,accessMode:'workspace',model:'shared-model',
      text:marker+'A policy',requestKey:'desktop-'+randomUUID(),workbenchProvider:{ref:'a'.repeat(64),revision:'b'.repeat(64)}};
    assert.equal((await call(engine,'ProviderCompose',args)).error,'CC_POLICY_CONFLICT');
    if(engine!=='codex')continue;
    args.workbenchProvider={ref:'follow',revision:info.ccSwitch.revision};
    assert.equal((await call(engine,'ProviderCompose',{...args,backendStoreId:'other'})).error,'STORE_IDENTITY_CHANGED');
    const receipt={backendStoreId:info.backendStoreId,requestKey:args.requestKey};
    assert.equal((await call(engine,'ProviderReceipt',receipt)).error,'REQUEST_NOT_FOUND');
    const submission=await call(engine,'ProviderCompose',args);assert.ok(submission.ok,submission.error);
    const recovery=await call(engine,'ProviderReceipt',receipt);
    assert.equal(recovery.data.taskId,submission.data.taskId);
    assert.equal((await call(engine,'ProviderReceipt',{...receipt,backendStoreId:'other'})).error,'STORE_IDENTITY_CHANGED');
    assert.equal((await call(engine,'ProviderCompose',args)).data.taskId,submission.data.taskId);
    assert.equal((await call(engine,'ProviderCompose',{...args,text:'conflict'})).error,'IDEMPOTENCY_PAYLOAD_MISMATCH');
    await expect.poll(()=>hits.filter(h=>h.marked).length,{timeout:40000}).toBe(1);
    assert.ok(hits[0].auth&&hits[0].correct&&hits[0].target==='A');
    attach('aggregate');
    assert.equal((await caps(engine)).routeMode,'aggregate');
    assert.equal((await call(engine,'ProviderCompose',{...args,requestKey:randomUUID()})).error,'MODEL_OVERRIDE_REQUIRES_IDLE');
    attach();
    const port=servers[0].address().port;
    servers[0].closeAllConnections();await new Promise(done=>servers[0].close(done));
    assert.equal((await call(engine,'ProviderCompose',{...args,requestKey:randomUUID()})).error,'CC_ROUTE_UNAVAILABLE');
    assert.equal(hits.length,1);
    await new Promise(done=>servers[0].listen(port,'127.0.0.1',done));
    const current=await caps(engine);
    const retry=await call(engine,'ProviderCompose',{...args,requestKey:'desktop-'+randomUUID(),hostRouteRevision:current.hostRouteRevision,
      workbenchProvider:{ref:'follow',revision:current.ccSwitch.revision}});
    assert.ok(retry.ok,retry.error);
    await expect.poll(()=>hits.length,{timeout:40000}).toBe(2);
    assert.ok(hits.every(h=>h.auth&&h.correct&&h.target==='A'));
  }
  console.log('POLICY_PASS reconnected proxy official aggregate disconnected replay conflict store-guard');
}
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
  verifyRenderer=await watchRenderer(page,secrets);
}
const button=name=>page.getByRole('button',{name,exact:true});
const provider=()=>page.getByLabel('供应商',{exact:true});
const model=()=>page.getByLabel('模型',{exact:true});
async function send(engine,target,turn){
  const previous=hits.filter(h=>h.marked).length;
  if(((probe&&!probeWorkspace)||engine==='claude'||turn===3) && await page.getByLabel('权限模式').inputValue()!=='open'){
    await page.getByLabel('权限模式').selectOption('open');await button('确认').click();
  }
  await page.getByLabel('消息',{exact:true}).fill(marker+target+' '+engine+' '+turn);
  await page.locator('.send').click();
  await expect.poll(()=>hits.filter(h=>h.marked).length,{timeout:35000}).toBeGreaterThan(previous);
  await expect(page.locator('.session-row[aria-current=true]')).toBeVisible({timeout:30000});
  if(approveProbe){
    const request=page.locator('.request-actions');
    await expect(request).toHaveCount(1,{timeout:30000});
    await expect(request).toContainText('cc-tool-');
    await request.getByRole('button',{name:'允许',exact:true}).click();
  }
  await expect(page.locator('.thread-body')).toContainText('CC-reply-'+target,{timeout:probeWorkspace?150000:45000});
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue('',{timeout:20000});
  const ledger=()=>Object.values(JSON.parse(readFileSync(join(state,'agents',engine+'-local','ledger.json'))).tasks);
  await expect.poll(()=>ledger().at(-1)?.state,{timeout:30000}).toBe('SUCCEEDED');
  const tasks=ledger();
  if(turn===2)assert.ok(tasks[0].nativeSessionId&&tasks[0].nativeSessionId===tasks[1].nativeSessionId);
  await delay(500);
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
  if(probe){
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM providers WHERE is_current=1 AND id='B'").get().n,2);
    assert.equal(JSON.parse(readFileSync(join(dir,'settings.json'))).currentProviderCodex,'B');
    assert.ok(readFileSync(join(codex,'auth.json')).includes(secrets[1]));
    assert.ok(readFileSync(join(claude,'settings.json')).includes(secrets[1]));
    const requests=hits.filter(h=>h.engine===engine&&h.marked);
    assert.equal(requests.length,2,'missing model request after tool use');
    assert.ok(requests[1].checked,'tool isolation check failed');
    assert.ok(requests.every(h=>h.target==='A'&&h.correct&&h.auth));
    await verifyRenderer();
    console.log('TOOL_AND_DEVTOOLS_PASS',engine);
    return;
  }
  const closed=new Promise(resolve=>child.once('exit',resolve));
  await verifyRenderer();
  await page.close();await browser.close();await Promise.race([closed,delay(4500)]);
  if(child.exitCode===null)child.kill();
  await launch();
  await expect(page.locator('.session-row[aria-current=true]')).toBeVisible({timeout:30000});
  await expect(provider().locator('option:checked')).toHaveText('A · 仅此会话');
  await expect(model()).toHaveValue(engine==='claude'?'sonnet':'shared-model');
  await expect(page.getByLabel('推理强度')).toHaveValue('medium');
  if(changeModel&&engine==='claude'){
    await model().selectOption('haiku');
    await page.getByLabel('推理强度').selectOption('low');
  }
  await send(engine,'A',2);
  const previous=hits.length;
  const rotate=db.prepare('UPDATE providers SET settings_config=? WHERE id=? AND app_type=?');
  const rotated=randomUUID();secrets.push(rotated);
  const changed=JSON.stringify(profiles.A[engine]).replace(secrets[0],rotated);
  rotate.run(changed,'A',engine);
  await button('刷新供应商').click();
  await expect(page.locator('.composer-status')).toContainText('变化',{timeout:10000});
  await page.getByLabel('消息',{exact:true}).fill('blocked');
  await page.locator('.send').click();await delay(300);assert.equal(hits.length,previous);
  await expect(page.getByLabel('消息',{exact:true})).toHaveValue('blocked');
  rotate.run(JSON.stringify(profiles.A[engine]),'A',engine);
  await button('刷新供应商').click();
  await expect(page.locator('.composer-status')).not.toContainText('原供应商');
  await page.getByLabel('消息',{exact:true}).fill('');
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
  const manifest=JSON.parse(readFileSync(join(link,'release-manifest.json'),'utf8').replace(/^\uFEFF/,''));
  const versions=agents.slice(0,2).map(a=>execFileSync(a.executable,['--version'],{env,cwd:repo,encoding:'utf8',windowsHide:true,timeout:15000,stdio:['ignore','pipe','pipe']}).match(/\d+\.\d+\.\d+/)?.[0]);
  assert.ok(versions.every(Boolean));
  console.log('test root',run,'Link',manifest.version,'bridge',manifest.cliBridgeRevision?.slice(0,7),'Claude/Codex',versions.join('/'));
  await delay(5500);
  if(approval)await exerciseApproval();
  else if(process.argv.includes('--catalog'))await exerciseCatalog();
  else if(process.argv.includes('--mixed'))await exerciseMixed();
  else if(parallel)await exerciseParallel();
  else if(policy)await exercisePolicy();
  else if(oldDesktop||ordinaryLogin){
    await launch();
    await button('Claude Code').click();
    await page.locator('.new-thread').click();
    await expect(model()).toBeVisible({timeout:30000});
    if(oldDesktop)await expect(provider()).toHaveCount(0);
    else{
      await expect(provider()).toHaveValue('follow');
      await expect(provider().locator('option')).toHaveCount(1);
    }
    await model().selectOption('sonnet');
    await send('claude','B',1);
    await send('claude','B',2);
    assert.deepEqual(hits.filter(h=>h.marked).map(h=>h.target),['B','B']);
    assert.ok(hits.every(h=>h.auth&&h.correct&&h.model==='model-B'));
    console.log(oldDesktop?'OLD_DESKTOP_PASS':'ORDINARY_PASS',JSON.parse(readFileSync(join(desktop,'package.json'))).version,'ordinary new + resume, skipped 0');
  }
  else if(probe){
    await launch();
    for(const engine of probeWorkspace?['codex']:engines)await test(engine);
    console.log('LINK_PROBE_PASS',JSON.stringify({probeWorkspace,approveProbe,skipped:0,packaged:!!process.env.SAGE_CODE_TEST_EXECUTABLE}));
  }
  else{
    await launch();
    for(const engine of engines)if(!process.env.CC_TEST_ENGINE||process.env.CC_TEST_ENGINE===engine)await test(engine);
    const business=hits.filter(h=>h.marked);
    assert.ok(business.every(h=>h.auth&&h.correct));
    assert.deepEqual(business.filter(h=>h.engine==='claude').map(h=>h.model),['model-A',changeModel?'light-A':'model-A','model-B']);
    assert.ok(business.filter(h=>h.engine==='codex').every(h=>h.model==='shared-model'));
    for(const engine of engines)if(!process.env.CC_TEST_ENGINE||process.env.CC_TEST_ENGINE===engine)assert.deepEqual(business.filter(h=>h.engine===engine).map(h=>h.target),engine==='codex'?['A','A','B','A']:['A','A','B']);
    await verifyRenderer();
    const ui=await page.evaluate(()=>JSON.stringify([localStorage,document.body.innerText]));
    for(const key of secrets){
      assert.ok(!ui.includes(key));
      for(const a of agents)assert.ok(!readFileSync(join(state,'agents',a.key,'ledger.json')).includes(key));
    }
    assert.ok(!process.env.CC_TEST_ENGINE,'partial engine diagnostic');
    console.log('LINK_PASS',JSON.stringify({version:JSON.parse(readFileSync(join(desktop,'package.json'))).version,changeModel,reopened:2,rotationsRejected:2,packaged:!!process.env.SAGE_CODE_TEST_EXECUTABLE,skipped:0,requests:business.length}));
  }
}catch(e){
  console.error('failed',secrets.some(k=>e.message.includes(k))?'REDACTED':e.message.slice(0,300),'host',host?.exitCode);
  if(page)console.error('UI',await page.locator('body').innerText({timeout:3000}).then(t=>secrets.some(k=>t.includes(k))?'REDACTED':t.slice(-550)).catch(()=>''));
  process.exitCode=1;
}finally{
  await browser?.close().catch(()=>{});release();child?.kill();host?.kill();db.close();
  for(const server of servers){server.closeAllConnections();server.close();}
  if(terminal)setTimeout(()=>process.exit(process.exitCode||0),1000).unref();
}
