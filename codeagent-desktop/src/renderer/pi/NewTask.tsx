import {useEffect,useRef,useState} from 'react';
import type {PiApi,PiOptions,PiSelection,PiProject} from '../../../electron/shared/piWorkbench';

export function explain(e:unknown){
  const message=e instanceof Error?e.message:String(e);
  if(/SELECT_GIT_ROOT|LOCAL_SOURCE_UNAVAILABLE/.test(message))return '请选择已有提交的 Git 仓库根目录。';
  if(/PREFLIGHT_CHANGED|MODEL_REF_|MODEL_EFFORT/.test(message))return '项目、模型或强度已变化，请刷新并重新选择。';
  if(/MODEL_BINDING_CHANGED|MODEL_AUTH_UNAVAILABLE/.test(message))return '原模型配置已失效。请恢复原配置或在同项目新建任务。';
  if(/STORE_IDENTITY_CHANGED/.test(message))return '工作区连接已变化，请重新选择原工作区。';
  if(/CC_UNSUPPORTED/.test(message))return '请在任务结束后重新连接兼容的 Pi 运行时。';
  if(/MODEL_|EXECUTION_UNCONFIGURED/.test(message))return '请检查当前模型的服务地址和访问凭据。';
  return message.replace(/^Error invoking remote method '[^']+': Error: /,'');
}
const reasons:Record<string,string>={
  missing:'未检测到 Pi 配置。请在 CC Switch 的 Pi 页启用供应商并配置模型。',
  'cli-only':'请在 CC Switch 的 Pi 页启用供应商并配置模型，也可进入 Agent Link 使用原 CLI。',
  empty:'Pi 配置中还没有供应商。','no-models':'已找到供应商，尚无可选模型。',
  command:'此配置依赖密钥命令，Sage Code 不会执行。请在 CC Switch 启用兼容的直连配置。',
  unsupported:'此配置需要当前版本不支持的认证或协议。',read:'暂时无法读取 CC Switch，请检查 Pi 配置目录。',
  source:'当前来源不支持本机 CC Switch 模型。'
};
const effortNames:Record<string,string>={off:'关闭',minimal:'极低',low:'低',medium:'中',high:'高',xhigh:'极高'};
interface Draft {
  id:string;project?:PiProject;prompt:string;cc?:boolean;provider?:string;model?:string;effort?:string;revision?:string;
  pending?:{key:string;text:string;selection?:PiSelection};
}
function restore(store:string,seed?:PiProject):Draft{
  if(!seed && store)try{
    const key=localStorage.getItem('sage.pi.new/'+store);
    if(key?.startsWith('sage.pi.new/'+store+'/')){
      const saved=JSON.parse(localStorage.getItem(key)||'null');
      if(saved?.id && typeof saved.prompt==='string')return saved;
    }
  }catch{}
  return {id:crypto.randomUUID(),project:seed,prompt:''};
}
export function NewTask({api,store,seed,onCreated}:{api:PiApi;store:string;seed?:PiProject;onCreated:(id:string)=>void}){
  const [draft,set]=useState(()=>restore(store,seed));
  const {project,prompt,cc,provider,model,effort,pending}=draft;
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const [options,setOptions]=useState<PiOptions>(),[refresh,setRefresh]=useState(0);
  const [loading,setLoading]=useState(false);
  const pointer='sage.pi.new/'+store;
  const key=pointer+'/'+(project?.projectId||'-')+'/'+draft.id;
  const completed=useRef(false);
  function save(value:Draft){if(store){localStorage.setItem(key,JSON.stringify(value));localStorage.setItem(pointer,key);}}
  useEffect(()=>{if(!completed.current)try{save(draft);}catch{setError('无法保存草稿，请检查桌面存储。');}},[draft,store]);
  useEffect(()=>{
    if(!project)return;
    let alive=true;setLoading(true);
    api.modelOptions(project.projectId).then(o=>{if(alive&&o.storeId===store){setOptions(o);setError('');}})
      .catch(e=>{if(alive){setOptions(undefined);setError(explain(e));}}).finally(()=>{if(alive)setLoading(false);});
    return ()=>{alive=false;};
  },[project,refresh,store]);
  const models=options?.models??[];
  const providers=new Map(models.map(m=>[m.providerRef,m.providerName]));
  const chosen=models.find(m=>m.providerRef===provider&&m.modelRef===model);
  const stale=cc&&model&&(!chosen||options?.optionsRevision!==draft.revision||effort&&!chosen.efforts.includes(effort));
  async function choose(){
    setBusy(true);setError('');
    try{const selected=await api.selectProject();if(selected){setOptions(undefined);set({id:crypto.randomUUID(),project:selected,prompt});}}
    catch(e){setError(explain(e));}finally{setBusy(false);}
  }
  const blocked=busy||!store||!project||!prompt.trim()||(!pending&&cc&&(loading||!chosen||!!stale));
  async function start(){
    if(!project||blocked)return;
    setBusy(true);setError('');
    const request=pending??{key:crypto.randomUUID(),text:prompt.trim(),selection:cc&&chosen&&options?
      {storeId:store,optionsRevision:options.optionsRevision,modelRef:chosen.modelRef,effort:effort||undefined}:undefined};
    try{
      const next={...draft,pending:request};
      save(next);set(next);
      const task=await api.createTask(project.projectId,request.text,request.key,request.selection);
      completed.current=true;
      localStorage.removeItem(key);if(localStorage.getItem(pointer)===key)localStorage.removeItem(pointer);
      onCreated(task.taskId);
    }catch(e){
      if(/PI_REJECTED/.test(String(e)))set({...draft,pending:undefined});
      setError(explain(e));
    }finally{setBusy(false);}
  }
  return <main className="new-task"><form onSubmit={ev=>{ev.preventDefault();void start();}}>
    <h1>新建任务</h1>
    <label>工作仓库</label><button className="repo-picker" type="button" disabled={busy||!!pending||!store} onClick={choose}>{project?project.name:'选择 Git 仓库'}</button>
    {project&&<small>从当前提交创建任务副本。{project.hasUncommittedChanges?'仓库里有未提交改动，本次副本使用 HEAD。':''}</small>}
    <label htmlFor="first-prompt">要让 Sage Pi 做什么？</label>
    <textarea id="first-prompt" rows={5} value={prompt} disabled={busy||!!pending} onChange={ev=>set({...draft,prompt:ev.target.value})} placeholder="描述问题、期望结果或需要运行的测试" />
    {project&&<><fieldset className="model-picks" disabled={busy||!!pending}>
      <label>来源<select aria-label="来源" value={cc?'cc':'default'} onChange={e=>set({...draft,cc:e.target.value==='cc',provider:'',model:'',effort:''})}>
        <option value="default">{{member:'会员',environment:'中央环境',custom:'自配模型'}[options?.source||'']||'新任务默认来源'}</option>
        <option value="cc">CC Switch</option></select></label>
      {cc&&<><label>供应商<select aria-label="供应商" value={provider||''} onChange={e=>set({...draft,provider:e.target.value,model:'',effort:''})}>
        <option value="">选择供应商</option>{[...providers].map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
        <label>模型<select aria-label="模型" disabled={!provider} value={stale?'':model||''} onChange={e=>set({...draft,model:e.target.value,revision:options?.optionsRevision,effort:''})}>
          <option value="">选择模型</option>{models.filter(m=>m.providerRef===provider).map(m=><option value={m.modelRef} key={m.modelRef}>{m.upstreamId}</option>)}</select></label>
        {!!chosen?.efforts.length&&<label>思考强度<select aria-label="思考强度" value={effort||''} onChange={e=>set({...draft,effort:e.target.value})}>
          <option value="">按模型设置</option>{chosen.efforts.map(v=><option key={v} value={v}>{effortNames[v]}</option>)}</select></label>}</>}
      <button type="button" disabled={loading} onClick={()=>setRefresh(n=>n+1)}>刷新</button>
    </fieldset>{cc&&<small>{loading?'正在读取…':stale?'原选择已变化，请重新选择模型和强度。':options?.state==='legacy'?'请在任务结束后升级 Pi 运行时。':reasons[options?.reason||'']||'仅用于此任务 · 由所选供应商计费'}</small>}</>}
    <button className="primary" disabled={blocked}>{pending?'核对创建回执':'开始任务'}</button>
    {busy&&<span role="status">正在处理…</span>}{error&&<p role="alert">{error}</p>}
  </form></main>;
}
