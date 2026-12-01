import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {mkdtemp,mkdir,copyFile,rm} from 'node:fs/promises';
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
const titles=['修复搜索面板的键盘焦点','审阅搜索面板交互'];
const draft='请保留键盘焦点。\n再跑一次回归测试。';
let app,server;
function handle(req) {
  const {operation,id,args} = req;
  switch (operation) {
    case 'managedAgents': return rows;
    case 'agentWorkbenchCapabilities': return {sharedSessions:true,models:[]};
    case 'agentWorkbenchRun': return {sessionId:args.sessionId,run:null};
    case 'agentSessionList': return {items:[{id:'thread-'+id,title:titles[rows.findIndex(a=>a.key===id)],at:'2026-12-01T10:00:00Z'}]};
    case 'agentSessionTranscript': {
      const assistant='关闭面板时先恢复触发按钮的焦点，再卸载搜索组件。\n\n'+
        ['```diff','- setOpen(false);','+ triggerRef.current?.focus();','+ setOpen(false);','```'].join('\n');
      if (args.before) return {schemaVersion:'worker-vendor-transcript/1',sessionId:args.sessionId,
        items:[{id:'100',role:'assistant',text:Array.from({length:140},(_,n)=>'历史回归记录 '+(n+1)).join('\n')}]};
      const items=[
        {id:'101',role:'user',text:'按 Esc 关闭搜索后，让焦点回到打开面板的按钮。'},
        {id:'102',role:'assistant',kind:'tool_use',tool:'read',text:'src/SearchPanel.tsx\nDETAIL-ONLY'},
        {id:'103',role:'assistant',text:assistant}
      ];
      return {schemaVersion:'worker-vendor-transcript/1',sessionId:args.sessionId,live:true,actualModel:'gpt-5.6-sol',actualEffort:'medium',
        before:args.after?undefined:'101',items:args.after ? [{id:'live',seq:1,role:'assistant',text:'正在验证 Escape 键与焦点恢复逻辑。'}] : items};
    }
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
  if(!live) {
    await fixture();
    const exeIndex=process.argv.indexOf('--tui');
    if(exeIndex>=0){
      env.LOCALAPPDATA=path.join(scratch,'local');
      const install=path.join(env.LOCALAPPDATA,'Programs','Steercrew','AgentLink');
      await mkdir(install,{recursive:true});
      await copyFile(path.resolve(process.argv[exeIndex+1]),path.join(install,'AgentLink.Tui.exe'));
    }
  }
  app=await _electron.launch({executablePath:require('electron'),args:[root],cwd:root,env});
  const main=await app.firstWindow();
  const sessions=main.locator('.session-row');
  await expect(sessions.first()).toBeVisible({timeout:35000});
  const panes=[];
  for (let i=0;i<2;i++){
    const row=live?sessions.nth(i):sessions.filter({hasText:titles[i]});
    await row.click();
    const created=app.context().waitForEvent('page',{timeout:25000});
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
      await expect(output).toContainText('triggerRef.current',{timeout:20000});
      await expect(output).toContainText('正在验证 Escape',{timeout:20000});
      await expect(output).toContainText('F8 发送');
      await expect(output).not.toContainText('DETAIL-ONLY');
    }
    assert.equal(await pane.evaluate(()=>typeof window.agentLink),'undefined');
    const shot=process.env.AGENT_LINK_TUI_SCREENSHOT;
    if (!live && i===0 && shot) await pane.screenshot({path:shot});
  }
  await main.getByRole('button',{name:'双窗并排'}).click();
  const bounds = await app.evaluate(({BaseWindow})=>BaseWindow.getAllWindows()
    .filter(w=>w.contentView.children.some(v=>v.webContents?.getURL().endsWith('/link-terminal.html'))).map(w=>w.getBounds()));
  assert.equal(bounds.length,2);
  assert.ok(bounds[0].x !== bounds[1].x || bounds[0].y !== bounds[1].y,'Terminals have distinct tiled positions');
  if(!live){
    const pane=panes[0];
    const input=pane.locator('.xterm-helper-textarea');
    await input.press('F3');
    await expect(pane.locator('.xterm-rows')).toContainText('历史回归记录 140');
    await input.press('PageUp');
    await expect(pane.locator('.xterm-rows')).not.toContainText('历史回归记录 140');
    await expect(pane.locator('.xterm-rows')).toContainText('历史回归记录');
    await input.press('Control+End');
    await expect(pane.locator('.xterm-rows')).toContainText('正在验证 Escape');
    await input.press('F2');
    await expect(pane.locator('.xterm-rows')).toContainText('DETAIL-ONLY');
    await pane.keyboard.press('F2');
    await pane.keyboard.insertText(draft.split('\n')[0]);
    await pane.keyboard.press('Enter');
    await pane.keyboard.insertText(draft.split('\n')[1]);
    await expect(pane.locator('.xterm-rows')).toContainText(draft.split('\n')[1]);
    assert.equal(writes.length,0);
    await pane.getByRole('button',{name:'放大字号'}).click();
    await expect(pane.locator('#size')).toHaveText('16');
    await expect(pane.locator('.xterm-rows')).toContainText(draft.split('\n')[0]);
    const id=await main.evaluate(async()=> (await window.agentLink.tuiWindows()).data.find(w=>w.sessionId==='thread-codex-demo').id);
    // The native surface migrates with its original renderer, scrollback, font
    // size, and unsent input. The fixture sees exactly one write after pop-out.
    await input.press('PageUp');
    await expect(pane.locator('.xterm-rows')).toContainText('历史回归记录');
    const historyLine=(await pane.locator('.xterm-rows').innerText()).match(/历史回归记录\s*\d+/u)?.[0];
    assert.ok(historyLine,'a visible history anchor before docking');
    await main.getByRole('button',{name:'停靠 '+titles[0],exact:true}).click();
    const isDocked=()=>app.evaluate(({BrowserWindow},id)=>BrowserWindow.getAllWindows()
      .some(w=>w.webContents.getURL().endsWith('/link.html') && w.contentView.children.some(v=>v.webContents?.id===id)),id);
    await expect.poll(isDocked).toBe(true);
    await expect(pane.locator('#size')).toHaveText('16');
    await expect(pane.locator('.xterm-rows')).toContainText(draft.split('\n')[1]);
    await expect(pane.locator('.xterm-rows')).toContainText(historyLine);
    await main.getByRole('button',{name:'弹出为独立窗口'}).click();
    await expect.poll(isDocked).toBe(false);
    await expect(pane.locator('.xterm-rows')).toContainText(historyLine);
    await input.press('Control+End');
    assert.equal(writes.length,0);
    await expect(pane.locator('.xterm-rows')).toContainText(draft.split('\n')[0]);
    await pane.locator('.xterm-helper-textarea').press('Control+Enter');
    await expect.poll(()=>writes.length).toBe(1);
    assert.equal(writes[0].args.text,draft);
    assert.equal(writes[0].args.sessionId,'thread-codex-demo');
    assert.equal(writes[0].id,'codex-demo');
  }
  await panes[1].locator('.xterm-helper-textarea').press('Control+q');
  await expect(panes[1].locator('#state')).toHaveText('终端已退出');
  await expect(panes[0].locator('#state')).toHaveText('已连接');
  await panes[1].close();
  await expect.poll(async()=>main.evaluate(async()=>(await window.agentLink.tuiWindows()).data.length),{timeout:12000}).toBe(1);
  await main.locator('.window-list button').filter({hasText:live?'':titles[0]}).first().click();
  if(live){
    await main.getByRole('button',{name:'用量与额度'}).click();
    await expect(main.locator('.usage-figures')).toBeVisible({timeout:40000});
    await main.getByRole('button',{name:'近 7 天'}).click();
    await expect(main.locator('.usage-figures')).toBeVisible({timeout:40000});
    await expect(main.locator('.usage-view article').first()).toBeVisible({timeout:48000});
  }
  console.log(live?'Live Host: two distinct session windows, TUI input/exit, sibling isolation, usage and quota verified.'
    :'Two engines: dock/pop-out retained the terminal, history position and draft, delivered input only to the selected fixture session, and preserved sibling isolation.');
} finally {
  if(app)await app.close();
  if(server)await new Promise(ok=>server.close(ok));
  await rm(scratch,{recursive:true,force:true,maxRetries:4,retryDelay:150});
}

