import {useEffect,useRef,useState} from 'react';
import type {LinkCapabilities,LinkMaterial} from '../../../electron/shared/link';
import {errorText,type Selection} from './state';
import {Icon} from '../app/Icon';

export interface StudioInput {mode:string;files:LinkMaterial[]}
type Props={target:Selection;label:string;caps:LinkCapabilities;options:StudioInput;save:(v:StudioInput)=>void;
  text:string;update:(v:string)=>void;notice:(v:string)=>void;working:boolean;setWorking:(v:boolean)=>void;locked:boolean};
const modes:Record<string,string>={workspace:'工作区修改',phone:'逐项审批',open:'完全访问'};
export function StudioTools({target,label,caps,options,save,text,update,notice,working,setWorking,locked}:Props) {
  const [open,setOpen]=useState(false),[search,setSearch]=useState<string|null>(null),[tools,setTools]=useState<string[]>([]);
  const mount=useRef(true);
  useEffect(()=>{mount.current=true;return()=>{mount.current=false}},[]);
  useEffect(()=>{
    if(search===null)return;
    let cancelled=false;
    const timer=setTimeout(()=>{if(!search.trim()){setTools([]);return}
      void window.agentLink.files({...target,query:search}).then(r=>{if(!cancelled) {
        if(r.ok)setTools(r.data.map(x=>'@'+(x.includes(' ')?JSON.stringify(x):x)));else notice(errorText(r.error));
      }});
    },160);
    return ()=>{cancelled=true;clearTimeout(timer)};
  },[search,target.agentKey,target.sessionId]);
  async function extensions() {
    setSearch(null);const r=await window.agentLink.extensions(target.agentKey);if(!mount.current)return;
    if(!r.ok){notice(errorText(r.error));return}
    const list=[...r.data.commands.map(x=>'/'+x),...r.data.skills.map(x=>(label.toLowerCase().includes('claude')?'/':'$')+x),...r.data.servers.map(x=>'使用 MCP 服务「'+x+'」')];
    setTools(list);if(!list.length)notice('此工作区没有已配置的命令、Skills 或 MCP 服务。');
  }
  useEffect(()=>{
    if(/(?:^|\s)@$/.test(text)){setSearch('');setTools([])}
    if(caps.extensions && /(?:^|\s)\/$/.test(text))void extensions();
  },[text]);
  async function attach() {
    setWorking(true);
    try{const r=await window.agentLink.attach(target.agentKey);if(mount.current){if(!r.ok)notice(errorText(r.error));else if(r.data)save({...options,files:[...options.files,r.data]})}}
    finally{if(mount.current)setWorking(false)}
  }
  async function voice() {
    setWorking(true);notice('正在听写…');
    try{const r=await window.agentLink.voice();if(mount.current){if(r.ok){update(text+(text?' ':'')+r.data);notice('')}else notice(errorText(r.error))}}
    finally{if(mount.current)setWorking(false)}
  }
  return <fieldset disabled={working || locked} className="studio-input-tools">
    <div className="compose-actions">
      {caps.materials && <button type="button" title="附件 / 图片" aria-label="附件 / 图片" disabled={options.files.length>=8} onClick={()=>void attach()}><Icon name="paperclip"/></button>}
      <button type="button" title="语音输入" aria-label="语音输入" onClick={()=>void voice()}><Icon name="mic"/></button>
      <button type="button" title="@ 文件" aria-label="@ 文件" aria-expanded={search!==null} onClick={()=>{setSearch(search===null?'':null);setTools([])}}>@</button>
      {caps.extensions && <button type="button" title="/ 命令与扩展" aria-label="/ 命令与扩展" onClick={()=>void extensions()}><Icon name="puzzle"/></button>}
      {!!caps.policyModes?.length && <select aria-label="权限模式" value={options.mode} onChange={e=>e.target.value==='open'?setOpen(true):save({...options,mode:e.target.value})}>
        {caps.policyModes.map(m=><option key={m} value={m}>{modes[m] ?? m}</option>)}</select>}
    </div>
    {open && <div>允许执行端完整访问本机？ <button type="button" onClick={()=>{save({...options,mode:'open'});setOpen(false)}}>确认</button> <button type="button" onClick={()=>setOpen(false)}>取消</button></div>}
    {search!==null && <input autoFocus placeholder="查找工作区文件" value={search} onChange={e=>setSearch(e.target.value)}/>}
    {tools.length>0 && <div className="compose-suggestions">{tools.map((t,i)=><button type="button" key={i} onClick={()=>{update(text.replace(/[@/]$/,'')+' '+t+' ');setTools([]);setSearch(null)}}>{t}</button>)}</div>}
    {!!options.files.length && <div>{options.files.map(f=><button type="button" key={f.materialRef} onClick={()=>save({...options,files:options.files.filter(x=>x.materialRef!==f.materialRef)})}>{f.name} ×</button>)}</div>}
  </fieldset>;
}
