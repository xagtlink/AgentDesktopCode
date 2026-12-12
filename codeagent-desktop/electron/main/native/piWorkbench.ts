import { app, dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {desktopHost} from './piHost';
import type {PiActivity,PiOptions,PiSelection} from '../../shared/piWorkbench';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import { NativeTaskEventClient } from '../transport/nativeTaskEvents';
import type { PiAction, PiPush } from '../../shared/piWorkbench';
import type { LinkOperations } from '../link/operations';

function id(value:unknown):string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(value)) throw new Error('无效的任务或请求标识');
  return value;
}
export function registerPiWorkbench(window:()=>BrowserWindow|null, ops:LinkOperations) {
  const argument = (name:string) => process.argv.find(arg=>arg.startsWith(name+'='))?.slice(name.length+1);
  const selected = argument('--pi-task');
  let store = argument('--pi-store');
  let stream:NativeTaskEventClient | undefined;
  let subscription = 0;
  const host=desktopHost(argument('--pi-url')||process.env.SAGE_PI_URL,()=>ops.piModelRuntime());
  async function connect(path:string,init:RequestInit={},timeout?:number){
    const endpoint=await host.connect();
    try {
      const response=await fetch(endpoint.url+'/local/v1/'+path,{...init,signal:init.signal??(timeout?AbortSignal.timeout(timeout):undefined),redirect:'error',headers:{authorization:'Bearer '+endpoint.token,...(store?{'x-worker-local-store':store}:{}),...init.headers}});
      if(response.status===401)host.invalidate();
      return response;
    }
    catch(e){if(!init.signal?.aborted)host.invalidate();throw e;}
  }
  async function json(path:string, body?:Record<string,unknown>,timeout=20000) {
    const r = await connect(path,{method:body?'POST':'GET',
      headers:body?{'content-type':'application/json',...(body.requestKey?{'idempotency-key':String(body.requestKey)}:{})}:undefined,body:body?JSON.stringify(body):undefined},timeout);
    const data = await r.json() as Record<string, any>;
    if (!r.ok) throw new Error((body && r.status>=400 && r.status<500?'PI_REJECTED ':'')+String(data.code || r.status));
    return data;
  }
  function verify(event:IpcMainInvokeEvent) {
    if (!window() || event.sender !== window()?.webContents || !event.senderFrame || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== 'app://codeagent/pi.html') throw new Error('无效的桌面来源');
  }
  const handle = (name:string, fn:(...args:any[])=>unknown) =>
    ipcMain.handle('pi/'+name,(event,...args)=>{verify(event);return fn(...args);});
  const push = (data:PiPush) => {const w=window();if(w && !w.isDestroyed()) w.webContents.send('pi/push',data);};
  const directory=new AbortController();
  let watching=false;
  async function watchDirectory(){
    if(watching)return;watching=true;
    while(!directory.signal.aborted){
      try{
        const r=await connect('desktop-directory',{signal:directory.signal});
        if(!r.ok||!r.body){if(r.status===404)break;throw Error('目录连接已断开');}
        const reader=r.body.getReader();
        try{while(!(await reader.read()).done){const w=window();if(w&&!w.isDestroyed())w.webContents.send('pi/directory');}}
        finally{reader.releaseLock();}
      }catch{if(directory.signal.aborted)break;}
      await new Promise(done=>setTimeout(done,1000));
    }
    watching=false;
  }
  handle('select-project',async()=>{
    const w=window();if(!w)throw Error('窗口已关闭');
    const choice=await dialog.showOpenDialog(w,{title:'选择 Git 仓库',properties:['openDirectory']});
    if(choice.canceled||!choice.filePaths.length)return null;
    return json('desktop-projects',{path:choice.filePaths[0]});
  });
  async function options(projectId:string):Promise<PiOptions>{
    const identity=await json('identity');
    if(store && identity.storeId!==store)throw Error('STORE_IDENTITY_CHANGED');
    store=id(identity.storeId);
    const pre=await json('task-preflights',{projectId,engineId:'sage-pi'});
    const cc=pre.ccSwitch?.version===1?pre.ccSwitch:undefined;
    const models:PiOptions['models']=[];
    const safe=(v:unknown)=>typeof v==='string' && /^[A-Za-z0-9][A-Za-z0-9_./:@+-]{0,159}$/.test(v);
    if(cc?.state==='ready' && Array.isArray(pre.models))for(const m of pre.models.slice(0,1024)){
      if(m?.source!=='cc-switch'||!safe(m.providerName)||!safe(m.upstreamId)||!safe(m.providerRef)||
         !/^cc-[a-f0-9]{24}$/.test(m.modelRef))continue;
      models.push({providerName:m.providerName,providerRef:m.providerRef,modelRef:m.modelRef,upstreamId:m.upstreamId,
        efforts:Array.isArray(m.efforts)?m.efforts.filter((v:string)=>['off','minimal','low','medium','high','xhigh'].includes(v)):[]});
    }
    return {storeId:store,optionsRevision:id(pre.optionsRevision),source:['member','environment','custom'].includes(pre.models?.[0]?.source)?pre.models[0].source:'unknown',
      state:['ready','empty','unavailable','disabled'].includes(cc?.state)?cc.state:'legacy',
      reason:['source','missing','empty','cli-only','no-models','command','unsupported','read'].includes(cc?.reason)?cc.reason:'',models};
  }
  handle('model-options',project=>options(id(project)));
  handle('create',async(project,text,key,selection?:PiSelection)=>{
    if(typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>16384)throw Error('请输入 16 KiB 以内的任务说明');
    const projectId=id(project),requestKey=id(key);
    if(selection!==undefined){
      if(!selection||typeof selection!=='object'||Object.keys(selection).some(k=>!['storeId','optionsRevision','modelRef','effort'].includes(k))
        ||!/^cc-[a-f0-9]{24}$/.test(id(selection.modelRef))||!id(selection.optionsRevision)
        ||(selection.effort!==undefined&&!id(selection.effort)))throw Error('INVALID_REQUEST');
      if(id(selection.storeId)!==store)throw Error('STORE_IDENTITY_CHANGED');
    }
    // Recover the original creation even if HEAD changed after a lost response.
    try{const prior=await json('task-requests/'+requestKey);
      if(prior.request.projectId!==projectId||prior.request.instruction!==text||
        prior.request.model!==selection?.modelRef||prior.request.effort!==selection?.effort||
        (selection&&prior.request.optionsRevision!==selection.optionsRevision))throw Error('IDEMPOTENCY_CONFLICT');
      return {taskId:prior.taskId};
    }catch(e){if(!(e instanceof Error)||!e.message.includes('REQUEST_NOT_FOUND'))throw e;}
    const preflight=await options(projectId);
    if(selection){
      if(preflight.state==='legacy')throw Error('PI_REJECTED CC_UNSUPPORTED');
      if(preflight.optionsRevision!==selection.optionsRevision)throw Error('PI_REJECTED PREFLIGHT_CHANGED');
      const model=preflight.models.find(m=>m.modelRef===selection.modelRef);
      if(!model)throw Error('PI_REJECTED MODEL_REF_UNKNOWN');
      if(selection.effort&&!model.efforts.includes(selection.effort))throw Error('PI_REJECTED MODEL_EFFORT_UNSUPPORTED');
    }
    const op=await json('tasks',{projectId,engineId:'sage-pi',requestKey,instruction:text,optionsRevision:selection?.optionsRevision??preflight.optionsRevision,model:selection?.modelRef,effort:selection?.effort});
    return {taskId:op.taskId};
  });
  handle('list',async(cursor)=>{
    const identity = await json('identity');
    if (store && store!==identity.storeId) throw new Error('Pi 状态库已改变');
    store=id(identity.storeId);
    void watchDirectory();
    const page=await json('desktop-tasks?limit=50'+(cursor?'&cursor='+id(cursor):''));
    return {storeId:store,selected,items:page.items,pending:page.pendingTasks,nextCursor:page.nextCursor};
  });
  handle('status',async()=>{
    try{const endpoint=await host.connect();return {state:'ready',storeId:endpoint.storeId};}
    catch(e){return {state:'error',detail:e instanceof Error?e.message:String(e)};}
  });
  handle('member',async()=>{
    const models=await ops.sagePiMemberModels();
    const member=await ops.studio({op:'member'}).catch(()=>undefined);
    return {...models,credits:member?.credits,plan:member?.plan};
  });
  handle('member-login',()=>ops.studio({op:'login'}));
  handle('member-cancel',()=>ops.memberCancel());
  handle('member-open-device',async(code)=>{
    if(typeof code!=='string'||!/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code))throw new Error('INVALID_REQUEST');
    const origin=new URL(process.env.AGENT_LINK_MEMBER_ORIGIN||'https://api.steercrew.com');
    if(origin.protocol!=='https:'||origin.username||origin.password)throw new Error('INVALID_REQUEST');
    await shell.openExternal(new URL('/member/device?userCode='+code,origin.origin).href);
    return true;
  });
  handle('model-state',()=>ops.piModelPresets());
  handle('model-preset-save',value=>ops.piModelPresetSave(value));
  handle('model-preset-delete',value=>ops.piModelPresetDelete(value));
  handle('model-select',async(choice)=>{
    if(argument('--pi-url')||process.env.SAGE_PI_URL)throw Error('请在外部 Pi 实例管理默认来源。');
    const operationId=randomUUID();
    const lease=await json('desktop-model-reservation',{operationId});
    if(lease.state!=='held')throw Error('当前 Pi 仍有运行中或未释放的任务，请结束后再切换。');
    try{
      if((await json('identity')).desktopVersion!==1)throw Error('请先升级桌面 Pi 运行时。');
      await ops.piModelSelect(choice);
      await json('desktop-retire',{operationId});
      host.invalidate();
      await delay(300);
      return true;
    }catch(e){await json('update-reservation/release',{operationId}).catch(()=>{});throw e;}
  });
  handle('snapshot',(task)=>json('tasks/'+id(task)+'/workbench-view'));
  const client=randomUUID();
  handle('surfaces',task=>json('tasks/'+id(task)+'/surfaces?client='+client));
  handle('windows',task=>json('tasks/'+id(task)+'/surface-windows'));
  handle('surface-action',(task,key,action)=>json('tasks/'+id(task)+'/surfaces',{...action,client,requestKey:id(key)},action.action==='open'&&action.execution==='aio'?240000:20000));
  let frames:AbortController|undefined;
  handle('frames',async(task,session)=>{
    frames?.abort();frames=undefined;
    if(session==null)return;
    const controller=frames=new AbortController();
    const response=await connect('tasks/'+id(task)+'/surface-frames?session='+id(session),{signal:controller.signal});
    if(!response.ok || !response.body)throw Error('页面画面不可用');
    const reader=response.body.getReader(),decoder=new TextDecoder();
    const emit=(data:object)=>{const w=window();if(frames===controller&&w&&!w.isDestroyed())w.webContents.send('pi/frame',{task,session,...data});};
    void (async()=>{
      let buffer='';
      try{
        for(;;){
          const chunk=await reader.read();if(chunk.done)break;
          buffer+=decoder.decode(chunk.value,{stream:true});
          if(buffer.length>4_000_000)throw Error('FRAME_TOO_LARGE');
          const parts=buffer.split('\n');buffer=parts.pop()!;
          const jpeg=parts.at(-1);if(jpeg)emit({jpeg});
        }
      }catch{/* Closing a tab aborts its frame subscription. */}
      finally{emit({closed:true});reader.releaseLock();}
    })();
  });
  handle('review',(task,turn)=>json('tasks/'+id(task)+'/workspace-review'+(turn==null?'':'?turn='+id(turn))));
  handle('watch',(task,cursor)=>{
    const taskId=id(task);
    if (!Number.isSafeInteger(cursor)||cursor<0) throw new Error('无效游标');
    const current=++subscription;
    stream?.stop();
    const emit=(update:PiPush)=>{if(current===subscription) push(update);};
    stream=new NativeTaskEventClient({initialCursor:cursor,batchIntervalMs:30,
      open:(after,signal)=>connect('tasks/'+taskId+'/events?cursor='+after,{signal,headers:{accept:'text/event-stream'}}),
      onEvents(frames) {
        const deltas:{cursor:number;text:string}[]=[];
        const tools:PiActivity[]=[];
        let refresh=false;
        for(const frame of frames) {
          const payload=frame.payload as {delta?:unknown};
          if(frame.type==='OUTPUT_DELTA' && typeof payload?.delta==='string') deltas.push({cursor:frame.cursor,text:payload.delta});
          else if(frame.type==='TOOL_START'||frame.type==='TOOL_END'){
            tools.push({...frame.payload as PiActivity,cursor:String(frame.cursor),kind:frame.type});
            if(frame.type==='TOOL_END')refresh=true;
          }else if(frame.type!=='THINKING_DELTA') refresh=true;
        }
        if(deltas.length||tools.length||refresh) emit({taskId,deltas,tools,refresh,surfaceChanged:frames.some(frame=>frame.type==='SURFACE_ACTION'||frame.type==='SURFACE_CLOSED')});
      },
      onStatus:status=>emit({taskId,status}),
      onResync:()=>emit({taskId,status:'RESYNC',refresh:true}),
    });
    stream.start();
  });
  const compact=(op:any)=>({state:op.state,requestKey:op.requestKey});
  handle('receipt',async(task,key)=>compact(await json('tasks/'+id(task)+'/interaction-requests/'+id(key))));
  handle('submit',async(input:PiAction)=>{
    const taskId=id(input.taskId), requestKey=id(input.requestId);
    const {generation,nativeSessionId,nativeTurnId,targetCommandId}=input.guard;
    const guard={generation:id(generation),nativeSessionId:nativeSessionId==null?null:id(nativeSessionId),nativeTurnId:nativeTurnId==null?null:id(nativeTurnId),targetCommandId:id(targetCommandId)};
    const base='tasks/'+taskId;
    if(input.intent==='stop')return compact(await json(base+'/commands',{...guard,requestKey,intent:'STOP'},90000));
    if(input.question) {
      if(typeof input.answer!=='string' && typeof input.answer!=='boolean')throw new Error('无效答复');
      return compact(await json(base+'/input-requests/'+id(input.question)+'/responses',{...guard,requestKey,response:{value:input.answer}}));
    }
    if(typeof input.text!=='string'||!input.text.trim()||Buffer.byteLength(input.text)>16384)throw new Error('补充内容为空或过长');
    if(input.intent==='enqueue')return compact(await json(base+'/turn-queue',{...guard,requestKey,content:input.text}));
    return compact(await json(base+'/messages',{...guard,requestKey,kind:input.intent==='followUp'?'NATIVE_FOLLOW_UP':'NATIVE_STEER',content:input.text,reviewAnchor:input.reviewAnchor}));
  });
  app.once('before-quit',()=>{subscription++;stream?.stop();frames?.abort();directory.abort();});
}
