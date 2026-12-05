import {useRef,useState} from 'react';
import type {PiApi,PiProject} from '../../../electron/shared/piWorkbench';

function explain(e:unknown){
  const message=e instanceof Error?e.message:String(e);
  if(/SELECT_GIT_ROOT|LOCAL_SOURCE_UNAVAILABLE/.test(message))return '请选择已有提交的 Git 仓库根目录。';
  if(/MODEL_|EXECUTION_UNCONFIGURED/.test(message))return '请检查中央配置中的模型、服务地址和访问凭据。';
  return message.replace(/^Error invoking remote method '[^']+': Error: /,'');
}

export function NewTask({api,onCreated}:{api:PiApi;onCreated:(id:string)=>void}){
  const [project,setProject]=useState<PiProject|null>(null);
  const [prompt,setPrompt]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const receipt=useRef<{key:string;text:string;project:string}|null>(null);
  async function choose(){
    setBusy(true);setError('');
    try{const selected=await api.selectProject();if(selected)setProject(selected);}
    catch(e){setError(explain(e));}finally{setBusy(false);}
  }
  async function start(){
    if(!project||!prompt.trim()||busy)return;
    setBusy(true);setError('');
    const text=prompt.trim();
    if(receipt.current?.text!==text||receipt.current.project!==project.projectId)
      receipt.current={key:crypto.randomUUID(),text,project:project.projectId};
    try{const task=await api.createTask(project.projectId,text,receipt.current.key);onCreated(task.taskId);}
    catch(e){setError(explain(e));}finally{setBusy(false);}
  }
  return <main className="new-task"><form onSubmit={ev=>{ev.preventDefault();void start();}}>
    <h1>新建任务</h1>
    <label>工作仓库</label><button className="repo-picker" type="button" disabled={busy} onClick={choose}>{project?project.name:'选择 Git 仓库'}</button>
    {project&&<small>从当前提交创建任务副本。{project.hasUncommittedChanges?'仓库里有未提交改动，本次副本使用 HEAD。':''}</small>}
    <label htmlFor="first-prompt">要让 Sage Pi 做什么？</label>
    <textarea id="first-prompt" rows={5} value={prompt} onChange={ev=>setPrompt(ev.target.value)} placeholder="描述问题、期望结果或需要运行的测试" />
    <button className="primary" disabled={busy||!project||!prompt.trim()}>开始任务</button>
    {busy&&<span role="status">正在处理…</span>}{error&&<p role="alert">{error}</p>}
  </form></main>;
}
