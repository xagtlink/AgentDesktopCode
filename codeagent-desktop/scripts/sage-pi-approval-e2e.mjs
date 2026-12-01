import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  await rpc('setWorkspaceAccess',{scope,enabled:true});
  const secret = randomBytes(24).toString('hex');
  const title = '确认预览 '+randomUUID().slice(0,8);
  let opened = false, granted = false, mobile, original;
  const server = createServer(async (req,res)=>{
    try {
      if (req.headers.authorization !== 'Bearer '+secret) {res.writeHead(403).end();return;}
      let data;
      if (req.method==='GET' && req.url==='/invite' && !granted) {
        granted=true;
        data={invite:await rpc('invite'),title,scope};
      } else if (req.method==='GET' && req.url==='/opened') data={opened};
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
  try {
    await writeFile(config,JSON.stringify({SAGE_FIXTURE_PORT:String(server.address().port),SAGE_FIXTURE_KEY:secret}),{flag:'wx'});
    console.log('Approval fixture ready on loopback port',server.address().port);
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
    const evidence={...mobile,title,decision:false,reopened:true};
    await writeFile(path.join(root,'approval-evidence.json'),JSON.stringify(evidence,null,2));
    console.log(JSON.stringify(evidence));
  } finally {
    await unlink(config).catch(()=>{});
    server.closeAllConnections();server.close();
  }
}
