import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';

// The companion Flutter test uses the real paired Control client. This loopback
// fixture exchanges a single-use invitation and synchronizes the two UI clicks.
export async function checkPhoneApproval({page,state,root,reopen,config}) {
  const {linkInstance,exchange} = createRequire(import.meta.url)('../dist-electron/electron/main/link/pipe.js');
  const sid = execFileSync('whoami',['/user','/fo','csv','/nh'],{encoding:'utf8'}).match(/S-1-[\d-]+/)[0];
  const pipe = '\\\\.\\pipe\\Steercrew.AgentLink.'+linkInstance(sid,state);
  async function rpc(operation,args) {
    const reply = await exchange(pipe,{operation,args});
    if (!reply.ok) throw new Error('Link '+operation+' failed');
    return reply.data;
  }
  await rpc('enable');
  const available = (await rpc('workspaceAccess')).available;
  const scope = available.find(s=>s.engineId==='sage-pi' && s.projectId==='pi-workspace');
  assert(scope,'Missing isolated native workspace');
  const desktopOrigin = process.env.SAGE_APPROVAL_FROM_DESKTOP === '1';
  if (!desktopOrigin) await rpc('setWorkspaceAccess',{scope,enabled:true});
  const secret = randomBytes(24).toString('hex');
  const title = '确认预览 '+randomUUID().slice(0,8);
  let opened = false, granted = false, mobile, original, paired = false, revoked = false, denied = false;
  const server = createServer(async (req,res)=>{
    try {
      if (req.headers.authorization !== 'Bearer '+secret) {res.writeHead(403).end();return;}
      let data;
      if (req.method==='GET' && req.url==='/invite' && !granted) {
        granted=true;
        data={invite:await rpc('invite'),title,scope,desktopOrigin};
      } else if (desktopOrigin && req.method==='POST' && req.url==='/paired') { paired=true; data={ok:true}; }
      else if (desktopOrigin && req.method==='GET' && req.url==='/revoked') data={taskId:revoked ? original.taskId : null};
      else if (desktopOrigin && revoked && req.method==='POST' && req.url==='/denied') { denied=true;data={ok:true}; }
      else if (req.method==='GET' && req.url==='/opened') data={opened};
      else if (req.method==='POST' && req.url==='/answered' && opened && !mobile) {
        let payload='';
        for await (const part of req) {payload+=part;if(payload.length>1000) throw Error();}
        const row=JSON.parse(payload);
        if (row.taskId!==original.taskId || row.inputId!==original.inputId ||
            !['android','ios','windows','linux','macos'].includes(row.platform)) throw Error();
        mobile={taskId:row.taskId,inputId:row.inputId,platform:row.platform};
        data={ok:true};
      } else {res.writeHead(404).end();return;}
      res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(data));
    } catch {res.writeHead(409).end();}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  let companion;
  let companionExit;
  try {
    if (process.env.SAGE_CONTROL_TEST_ROOT) {
      companion=spawn('cmd.exe',['/d','/c','flutter.bat test --no-pub test/sage_code_approval_host_test.dart'],{
        cwd:process.env.SAGE_CONTROL_TEST_ROOT,windowsHide:true,stdio:'inherit',
        env:{...process.env,SAGE_FIXTURE_PORT:String(server.address().port),SAGE_FIXTURE_KEY:secret}});
      companionExit=once(companion,'exit');
    }
    if (config) await writeFile(config,JSON.stringify({SAGE_FIXTURE_PORT:String(server.address().port),SAGE_FIXTURE_KEY:secret}),{flag:'wx'});
    console.log('Approval fixture ready on loopback port',server.address().port);
    if (desktopOrigin) {
      for(let i=0;i<1200 && !paired && companion?.exitCode == null;i++) await delay(500);
      assert(paired,'Control must pair before desktop sharing');
      await page.getByRole('button',{name:'新会话',exact:true}).click();
      await page.getByRole('textbox',{name:'消息'}).fill('调用一次 ask_user，method 为 confirm，标题严格为“'+title+'”。等用户回答后只回复收到。');
      await page.getByRole('button',{name:'发送',exact:true}).click();
    }
    await page.getByRole('button',{name:new RegExp(title+'\\s*待答复')}).click({timeout:600000});
    const card=page.locator('.selected-request').filter({hasText:title});
    await card.getByRole('button',{name:'确认',exact:true}).waitFor();
    original=await page.evaluate(()=>{
      for(let i=0;i<localStorage.length;i++){
        const k=localStorage.key(i);
        if(k?.startsWith('link.workbench.v1.') && k.endsWith(',"view"]')){
          const ref=JSON.parse(localStorage.getItem(k)).selection?.approval;
          if(ref)return ref;
        }
      }
    });
    assert(original?.taskId && original.inputId);
    await page.screenshot({path:path.join(root,'desktop-original.png')});
    if (desktopOrigin) {
      await card.getByRole('button',{name:'交给手机处理'}).click();
      const grant=card.getByRole('button',{name:'授权此设备'});
      await grant.click();
      await card.getByRole('button',{name:'撤回任务授权'}).click();
      await grant.waitFor();
      revoked=true;
      for(let i=0;i<120 && !denied;i++) await delay(500);
      assert(denied,'Control must lose access after revocation');
      await grant.click();
      await card.getByRole('button',{name:'撤回任务授权'}).waitFor();
    }
    opened=true;
    await card.getByText('已处理 · 拒绝',{exact:true}).waitFor({timeout:150000});
    assert.equal(await card.getByRole('button').count(),0);
    await page.locator('.attention-item').filter({hasText:title}).waitFor({state:'detached',timeout:20000});
    await page.locator('.session-row[aria-current="true"]').filter({hasText:'等待答复'}).waitFor({state:'detached',timeout:20000});
    await page.screenshot({path:path.join(root,'desktop-result.png')});
    for(let i=0;i<120 && !mobile;i++) await delay(250);
    assert(mobile,'Missing mobile acknowledgement');
    const again=await reopen();
    await again.locator('.selected-request').filter({hasText:title}).getByText('已处理 · 拒绝',{exact:true}).waitFor({timeout:45000});
    const evidence={...mobile,title,decision:false,reopened:true,desktopOrigin,revocationVerified:denied};
    await writeFile(path.join(root,'approval-evidence.json'),JSON.stringify(evidence,null,2));
    console.log(JSON.stringify(evidence));
    if (companionExit) assert.equal((await companionExit)[0],0,'Control acceptance failed');
  } finally {
    if (companion && companion.exitCode === null) companion.kill();
    if (config) await unlink(config).catch(()=>{});
    server.closeAllConnections();server.close();
  }
}
