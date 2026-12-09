import {app} from 'electron';
import {execFile,spawn} from 'node:child_process';
import {createHmac} from 'node:crypto';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

type Connection={url:string;token:string;storeId?:string};
const run=promisify(execFile);
const environmentKeys=/^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|COMSPEC|ProgramFiles(?:\(x86\))?|ProgramData|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|HOMEDRIVE|HOMEPATH|USERNAME|LANG|PLAYWRIGHT_BROWSERS_PATH|MODEL_API_KEY|MODEL_NAME|MODEL_BASE_URL|LLM_HEADER_[A-Z0-9_]+|WORKER_LOCAL_TOKEN)$/i;
async function hostEnvironment():Promise<NodeJS.ProcessEnv>{
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>environmentKeys.test(key)));
  const config='D:/project/env/env.ps1';
  if(process.platform==='win32'&&existsSync(config)&&(!env.WORKER_LOCAL_TOKEN||!env.MODEL_API_KEY||!env.MODEL_NAME||!env.MODEL_BASE_URL)){
    const script=`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); . 'D:/project/env/env.ps1' *> $null; $config=@{}; Get-ChildItem Env: | Where-Object { $_.Name -match '^(WORKER_LOCAL_TOKEN|MODEL_(NAME|API_KEY|BASE_URL)|LLM_HEADER_[A-Z0-9_]+)$' } | ForEach-Object { $config[$_.Name]=$_.Value }; ConvertTo-Json -Compress $config`;
    const {stdout}=await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:12000});
    for(const [key,value] of Object.entries(JSON.parse(stdout)))if(!env[key]&&typeof value==='string'&&environmentKeys.test(key))env[key]=value;
  }
  if((env.WORKER_LOCAL_TOKEN?.length??0)<24)throw Error('请在本机中央配置中设置至少 24 个字符的 WORKER_LOCAL_TOKEN，再重新连接。');
  return {...env,MODEL_DEFAULT_MODEL:env.MODEL_NAME};
}
function localUrl(value:string){
  const url=new URL(value);
  if(url.hostname!=='127.0.0.1'||url.protocol!=='http:'||!url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('Pi 地址必须为本机回环地址');
  return url.origin;
}
export interface PiRuntime {endpoint:string;model:string;key:string;session?:string}
export function desktopHost(explicit?:string,runtime?:()=>Promise<PiRuntime>){
  let pending:Promise<Connection>|undefined;
  async function open():Promise<Connection>{
    const env=await hostEnvironment(),secret=env.WORKER_LOCAL_TOKEN!;
    if(explicit)return {url:localUrl(explicit),token:secret};
    if(runtime)try{
      const bound=await runtime();
      Object.assign(env,{MODEL_BASE_URL:bound.endpoint,MODEL_API_KEY:bound.key,MODEL_NAME:bound.model,MODEL_DEFAULT_MODEL:bound.model});
      delete env.LLM_HEADER_x_opencode_session;
      if(bound.session)env.LLM_HEADER_x_opencode_session=bound.session;
    }catch{/* The environment model remains when the configured binding is unavailable. */}
    const state=process.env.SAGE_PI_DESKTOP_STATE||join(homedir(),'.sage-pi','desktop');
    async function discover(){
      try{
        const card=JSON.parse(await readFile(join(state,'endpoint.json'),'utf8'));
        if(!/^[a-f0-9-]{36}$/.test(card.nonce)||!card.storeId)return;
        const url=localUrl(card.url),token=createHmac('sha256',secret).update('sage-pi/desktop/1/'+card.nonce).digest('hex');
        const response=await fetch(url+'/local/v1/identity',{headers:{authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(1800)});
        if(response.ok&&(await response.json() as {storeId?:string}).storeId===card.storeId)return {url,token,storeId:card.storeId};
      }catch{/* A stale descriptor is replaced by the next SQLite owner. */}
    }
    const active=await discover();if(active)return active;
    const root=app.isPackaged?join(process.resourcesPath,'sage-pi'):process.env.SAGE_PI_WORKER_ROOT||resolve(app.getAppPath(),'../../AgentWorkersCode/pi');
    const program=join(root,'dist/host/main.js');
    if(!existsSync(program))throw Error('找不到 Sage Pi 运行时。开发环境请构建 AgentWorkersCode/pi 或设置 SAGE_PI_WORKER_ROOT。');
    const node=app.isPackaged?join(root,process.platform==='win32'?'node.exe':'node'):'node';
    const child=spawn(node,[program,'serve','--state',state,'--discovery','desktop'],{cwd:root,env,detached:true,windowsHide:true,stdio:'ignore'});
    let failure=false;child.once('error',()=>{failure=true;});child.unref();
    for(let i=0;i<240&&!failure;i++){await delay(250);const ready=await discover();if(ready)return ready;}
    throw Error('Sage Pi 启动失败，请检查运行时、中央配置及本机状态目录。');
  }
  return {connect(){return pending??=open().catch(e=>{pending=undefined;throw e;});},invalidate(){pending=undefined;}};
}
