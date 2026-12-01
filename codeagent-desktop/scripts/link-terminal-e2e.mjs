import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {_electron,expect} from '@playwright/test';

const require = createRequire(import.meta.url);
const root = path.resolve(fileURLToPath(new URL('../',import.meta.url)));
const scratch = await mkdtemp(path.join(tmpdir(),'link-tui-'));
const env = {...process.env,CODEAGENT_DESKTOP_PROFILE_ROOT:path.join(scratch,'profiles'),CODEAGENT_DESKTOP_PROFILE:'tui-check'};
delete env.ELECTRON_RUN_AS_NODE;
const live = process.argv.includes('--live-readonly');
const rows = ['codex','claude'].map(engine=>({key:engine+'-demo',engine,enabled:true,running:true,project:'C:\\sample'}));
const writes=[];
let app,server;
function handle(req) {
  const {operation,id,args} = req;
  switch (operation) {
    case 'managedAgents': return rows;
    case 'agentWorkbenchCapabilities': return {sharedSessions:true,models:[]};
    case 'agentWorkbenchRun': return {sessionId:args.sessionId,run:null};
    case 'agentSessionList': return {items:[{id:'thread-'+id,title:id+' work',at:'2026-12-01T10:00:00Z'}]};
    case 'agentSessionTranscript': return {schemaVersion:'worker-vendor-transcript/1',sessionId:args.sessionId,
      items:args.after?[]:[{id:'1',role:'assistant',kind:'text',text:'fixture '+id}]};
    case 'agentSessionSend': writes.push(req);return {taskId:'test-send'};
    case 'localUsage': return {state:'ready',engines:[]};
    default:return null;
  }
}
async function fixture() {
  env.AGENT_LINK_WINDOWS_STATE = path.join(scratch,'state');
  const who=execFileSync(path.join(process.env.SystemRoot,'System32','whoami.exe'),['/user','/fo','csv','/nh'],{encoding:'utf8',windowsHide:true});
  const sid=who.match(/"(S-1-[\d-]+)"\s*$/i)[1];
  const instance=createHash('sha256').update(sid+'\n'+env.AGENT_LINK_WINDOWS_STATE.toUpperCase()).digest('hex').slice(0,24).toUpperCase();
  server=createServer(s=>{
    let b=Buffer.alloc(0);
    s.on('error',()=>{});
    s.on('data',part=>{
      b=Buffer.concat([b,part]);
      if(b.length<4||b.length!==b.readUInt32LE()+4)return;
      const data=handle(JSON.parse(b.subarray(4).toString()));
      const body=Buffer.from(JSON.stringify(data===null?{ok:false,error:'NOT_FOUND'}:{ok:true,data}));
      const h=Buffer.alloc(4);h.writeUInt32LE(body.length);s.end(Buffer.concat([h,body]));
    });
  });
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen('\\\\.\\pipe\\Steercrew.AgentLink.'+instance,ok);});
}
try {
  if(!live) await fixture();
  app=await _electron.launch({executablePath:require('electron'),args:[root],cwd:root,env});
  const main=await app.firstWindow();
  const sessions=main.locator('.session-row');
  await expect(sessions.first()).toBeVisible({timeout:35000});
  const panes=[];
  for (let i=0;i<2;i++){
    const row=live?sessions.nth(i):sessions.filter({hasText:rows[i].key+' work'});
    await row.click();
    const created=app.waitForEvent('window');
    await main.getByRole('button',{name:'在 TUI 窗口打开'}).click();
    const pane=await created;panes.push(pane);
    await expect(pane.locator('#state')).toHaveText('已连接',{timeout:20000});
    const output=pane.locator('.xterm-rows');
    if (live) {
      const entry = await pane.locator('#target').getAttribute('title');
      const sessionId = entry.split(' · 打开时的会话 ').at(-1);
      const signatures = await main.evaluate(async sid => {
        const open = (await window.agentLink.tuiWindows()).data.find(w=>w.sessionId===sid);
        const agent = (await window.agentLink.catalog()).data.agents.find(a=>a.engine===open.engine && a.project===open.project);
        const page = await window.agentLink.transcript({agentKey:agent.key,sessionId:sid});
        return page.ok ? page.data.items.filter(m=>['user','assistant'].includes(m.role))
          .map(m=>m.text.replace(/[^\p{L}\p{N}]/gu,'').slice(0,18)).filter(s=>s.length>=7) : [];
      },sessionId);
      assert.ok(signatures.length,'Live thread must contain recognizable messages');
      await expect.poll(async()=>{
        const shown=(await output.innerText()).replace(/[^\p{L}\p{N}]/gu,'');
        return signatures.some(s=>shown.includes(s));
      },{timeout:20000,message:'TUI displays a message from the selected host transcript'}).toBe(true);
    } else {
      await expect(output).toContainText('fixture '+rows[i].key,{timeout:20000});
    }
    assert.equal(await pane.evaluate(()=>typeof window.agentLink),'undefined');
  }
  await main.getByRole('button',{name:'双窗并排'}).click();
  const bounds = await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()
    .filter(w=>w.webContents.getURL().endsWith('/link-terminal.html')).map(w=>w.getBounds()));
  assert.equal(bounds.length,2);
  assert.ok(bounds[0].x !== bounds[1].x || bounds[0].y !== bounds[1].y,'Terminals have distinct tiled positions');
  if(!live){
    await panes[0].locator('.xterm-helper-textarea').press('i');
    await panes[0].keyboard.type('only-first-window');
    await panes[0].keyboard.press('Enter');
    await expect.poll(()=>writes.length).toBe(1);
    assert.equal(writes[0].args.text,'only-first-window');
    assert.equal(writes[0].args.sessionId,'thread-codex-demo');
    assert.equal(writes[0].id,'codex-demo');
  }
  await panes[1].locator('.xterm-helper-textarea').press('q');
  await expect(panes[1].locator('#state')).toHaveText('终端已退出');
  await expect(panes[0].locator('#state')).toHaveText('已连接');
  await panes[1].close();
  await expect(main.locator('.window-list button')).toHaveCount(1,{timeout:12000});
  await main.locator('.window-list button').click();
  if(live){
    await main.getByRole('button',{name:'用量与额度'}).click();
    await expect(main.locator('.usage-figures')).toBeVisible({timeout:40000});
    await main.getByRole('button',{name:'近 7 天'}).click();
    await expect(main.locator('.usage-figures')).toBeVisible({timeout:40000});
    await expect(main.locator('.usage-view article').first()).toBeVisible({timeout:48000});
  }
  console.log(live?'Live Host: two distinct session windows, TUI input/exit, sibling isolation, usage and quota verified.'
    :'Two engines: real TUI input delivered only to the selected fixture session. Window exit and focus verified.');
} finally {
  if(app)await app.close();
  if(server)await new Promise(ok=>server.close(ok));
  await rm(scratch,{recursive:true,force:true,maxRetries:4,retryDelay:150});
}

