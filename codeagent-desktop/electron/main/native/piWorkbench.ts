import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {randomUUID} from 'node:crypto';
import { NativeTaskEventClient } from '../transport/nativeTaskEvents';
import type { PiAction, PiPush } from '../../shared/piWorkbench';

function id(value:unknown):string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(value)) throw new Error('无效的任务或请求标识');
  return value;
}
export function registerPiWorkbench(window:()=>BrowserWindow|null) {
  const argument = (name:string) => process.argv.find(arg=>arg.startsWith(name+'='))?.slice(name.length+1);
  const selected = argument('--pi-task');
  let store = argument('--pi-store');
  let stream:NativeTaskEventClient | undefined;
  let subscription = 0;
  function connect(path:string, init:RequestInit = {}) {
    const endpoint = new URL(argument('--pi-url') || process.env.SAGE_PI_URL || 'http://127.0.0.1:0');
    if (endpoint.hostname !== '127.0.0.1' || endpoint.protocol !== 'http:' || endpoint.username || endpoint.password || endpoint.pathname!=='/' || endpoint.search || endpoint.hash) throw new Error('Pi 地址必须为本机回环地址');
    const token = process.env.WORKER_LOCAL_TOKEN;
    if (!token) throw new Error('缺少本机 Pi 连接凭据');
    return fetch(endpoint.origin+'/local/v1/'+path,{...init,redirect:'error',headers:{authorization:'Bearer '+token,...(store ? {'x-worker-local-store':store} : {}),...init.headers}});
  }
  async function json(path:string, body?:Record<string,unknown>,timeout=20000) {
    const r = await connect(path,{method:body?'POST':'GET',signal:AbortSignal.timeout(timeout),
      headers:body?{'content-type':'application/json','idempotency-key':String(body.requestKey)}:undefined,body:body?JSON.stringify(body):undefined});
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
  handle('list',async()=>{
    const identity = await json('identity');
    if (store && store!==identity.storeId) throw new Error('Pi 状态库已改变');
    store=id(identity.storeId);
    const page=await json('tasks?limit=50');
    return {selected,items:page.items};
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
        let refresh=false;
        for(const frame of frames) {
          const payload=frame.payload as {delta?:unknown};
          if(frame.type==='OUTPUT_DELTA' && typeof payload?.delta==='string') deltas.push({cursor:frame.cursor,text:payload.delta});
          else if(frame.type!=='THINKING_DELTA') refresh=true;
        }
        if(deltas.length||refresh) emit({taskId,deltas,refresh,surfaceChanged:frames.some(frame=>frame.type==='SURFACE_ACTION'||frame.type==='SURFACE_CLOSED')});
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
    if(input.question) {
      if(typeof input.answer!=='string' && typeof input.answer!=='boolean')throw new Error('无效答复');
      return compact(await json(base+'/input-requests/'+id(input.question)+'/responses',{...guard,requestKey,response:{value:input.answer}}));
    }
    if(typeof input.text!=='string'||!input.text.trim()||Buffer.byteLength(input.text)>16384)throw new Error('补充内容为空或过长');
    return compact(await json(base+'/messages',{...guard,requestKey,kind:input.intent==='followUp'?'NATIVE_FOLLOW_UP':'NATIVE_STEER',content:input.text,reviewAnchor:input.reviewAnchor}));
  });
  app.once('before-quit',()=>{subscription++;stream?.stop();frames?.abort();});
}
