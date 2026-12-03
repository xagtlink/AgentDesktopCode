import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {expect} from '@playwright/test';

export const browserPrompt=location=>
  'This is the '+location+' browser handoff round. First call ask_user(method=confirm, title="Connect browser") and wait. After approval use sage_browser to observe and click the button "Increment" exactly once. Then call ask_user(method=confirm, title="Manual handoff") and wait for the human to take over and change the page. After the second approval, use sage_browser to observe again with fresh session, epoch and observation, click Increment exactly once, observe and report the resulting location and count. Use only ask_user and sage_browser.';

export function counterPage(location){
  return `<!doctype html><meta charset="utf-8"><title>Sage · ${location}</title>
  <style>body{font:36px system-ui;margin:65px;color:white;background:#254059}button{font:24px system-ui;padding:12px 28px}</style>
  <h1>${location} preview</h1><p id="value">Count 0</p><button>Increment</button>
  <script>let count=0;document.querySelector('button').onclick=()=>{count++;document.querySelector('#value').textContent='Count '+count;document.body.style.background=['#254059','#2a6359','#804b2f','#483a79'][count%4]};</script>`;
}
const hash=value=>createHash('sha256').update(value).digest('hex');
function docker(...args){return execFileSync('docker',['--host','npipe:////./pipe/docker_engine',...args],{encoding:'utf8',windowsHide:true,timeout:15000}).trim();}
export async function exerciseBrowserLocations({page,taskUrl,task,auth,run,state,localUrl}){
  const db=new DatabaseSync(join(state,'ledger.sqlite'),{readOnly:true});
  const evidence={task:task.taskId,store:task.storeId,rounds:[]};
  const button=name=>page.getByRole('button',{name,exact:true});
  const get=async path=>{
    const response=await fetch(taskUrl+'/'+path,{headers:auth});
    assert.ok(response.ok,path+' '+response.status);
    return response.json();
  };
  const frame=page.getByAltText('任务浏览器实时画面');
  async function frameHash(){
    const src=await frame.getAttribute('src');
    const buf=Buffer.from(src.split(',')[1],'base64');
    assert.ok(buf.length>1000 && buf.readUInt16BE()===0xffd8);
    return hash(buf);
  }
  try{
    await button('浏览器').click();
    for(const execution of ['local','aio']){
      if(execution==='aio'){
        await page.getByLabel('继续同一会话').fill(browserPrompt(execution));
        await button('发送下一轮').click();
      }
      await button('确认继续').waitFor({timeout:150000});
      const started=await get('workbench-view');
      const round={execution,task:started.taskId,session:started.nativeSessionId,turn:started.targetCommandId,segment:started.segmentId,model:started.model,frames:[]};
      assert.equal(round.task,task.taskId);assert.ok(round.session&&round.turn);
      if(execution==='aio'){
        assert.equal(round.session,evidence.rounds[0].session);
        assert.notEqual(round.turn,evidence.rounds[0].turn);
        await page.getByLabel('执行位置').selectOption('aio');
        await page.getByLabel('静态网页目录').fill('site');
      }else await page.getByLabel('开发服务地址').fill(localUrl);
      await button('打开任务浏览器').click();
      await expect(frame).toBeVisible({timeout:120000});
      const content=page.locator('.surface-text');
      await expect(content).toContainText(execution+' preview');
      await expect(content).toContainText('Count 0');
      const [surface]=await get('surfaces');
      assert.equal(surface.execution,execution);
      let findContainer;
      if(execution==='aio'){
        findContainer=()=>docker('ps','-aq','--no-trunc','--filter','label=sage.pi.store='+task.storeId,'--filter','label=sage.pi.surface='+surface.environmentId);
        const id=findContainer();assert.match(id,/^[a-f0-9]{64}$/);
        const inspect=JSON.parse(docker('inspect','--format','{{json .HostConfig}}',id));
        assert.equal(inspect.NetworkMode,'none');assert.deepEqual(Object.keys(inspect.PortBindings||{}),[]);
        assert.equal(inspect.Privileged,false);assert.equal(inspect.Binds?.length||0,0);
        const image=docker('inspect','--format','{{.Config.Image}}',id);
        assert.match(image,/^ghcr\.io\/agent-infra\/sandbox@sha256:[a-f0-9]{64}$/);assert.equal(image,surface.image);
        const chrome=JSON.parse(docker('exec',id,'curl','-fsS','http://127.0.0.1:9222/json/version')).Browser;
        assert.match(chrome,/Chrome\//);
        assert.equal(docker('exec',id,'sha256sum','/srv/sage-preview/index.html').split(/\s/)[0],hash(counterPage('aio')));
        round.container={id,image,chrome,network:inspect.NetworkMode,hostPorts:0,snapshotDigest:surface.snapshotDigest};
      }
      round.frames.push(await frameHash());
      await button('交给 Pi').click();
      await expect(page.locator('.surface-head')).toContainText('Pi 在控制');
      await button('确认继续').click();
      const history=()=>db.prepare("SELECT value FROM events WHERE task=? ORDER BY seq").all(task.taskId)
        .map(row=>JSON.parse(row.value)).filter(e=>e.kind==='SURFACE_ACTION'&&e.turn===round.turn&&e.status==='APPLIED');
      await expect.poll(()=>history().filter(e=>e.action==='click'&&e.actor==='pi').length,{timeout:150000}).toBe(1);
      await button('确认继续').waitFor({timeout:150000});
      await button('接手').click();
      await expect(content).toContainText('Count 1');
      await expect.poll(frameHash).not.toBe(round.frames[0]);
      round.frames.push(await frameHash());
      await page.locator('.surface-pane li').filter({hasText:'Increment'}).getByRole('button',{name:'点击'}).click();
      await expect(content).toContainText('Count 2');
      await expect.poll(frameHash).not.toBe(round.frames[1]);
      round.frames.push(await frameHash());
      await page.screenshot({path:join(run,execution+'-human.png')});
      await button('Diff').click();
      await button('浏览器').click();
      await expect(frame).toBeVisible();
      assert.equal((await get('surfaces'))[0].session,surface.session);
      await button('观察控件').click();
      await expect(content).toContainText('Count 2');
      round.reattached=true;
      await button('交给 Pi').click();
      await expect(page.locator('.surface-head')).toContainText('Pi 在控制');
      await button('确认继续').click();
      await expect.poll(async()=>(await get('workbench-view')).state,{timeout:180000,intervals:[500,1500]}).toBe('SUCCEEDED');
      await expect.poll(frameHash).not.toBe(round.frames[2]);
      round.frames.push(await frameHash());
      await page.screenshot({path:join(run,execution+'-pi.png')});
      await button('接手').click();
      await expect(content).toContainText('Count 3');
      round.clickActors=history().filter(e=>e.action==='click').map(e=>e.actor);
      assert.deepEqual(round.clickActors,['pi','human','pi']);
      assert.equal(new Set(round.frames).size,4);
      await button('结束共享').click();
      await expect(button('打开任务浏览器')).toBeEnabled({timeout:30000});
      assert.ok(history().some(e=>e.action==='close'),'close receipt must be applied');
      assert.deepEqual(await get('surfaces'),[]);
      if(findContainer){assert.equal(findContainer(),'');round.container.removed=true;}
      evidence.rounds.push(round);
      writeFileSync(join(run,'evidence.json'),JSON.stringify(evidence,null,2));
      console.log('ROUND_PASS '+execution+' '+round.turn+' '+round.session);
    }
    console.log('AIO_BROWSER_PASS '+run);
  }finally{db.close();}
}
