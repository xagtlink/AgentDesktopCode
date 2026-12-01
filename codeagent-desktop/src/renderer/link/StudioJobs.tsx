import {useRef,useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import type {LinkAgent,StudioCommand} from '../../../electron/shared/link';
import {errorText} from './state';

async function perform(command:StudioCommand){
  const reply=await window.agentLink.studio(command);
  if(!reply.ok)throw new Error(errorText(reply.error));
  return reply.data;
}

export function StudioJobs({instance,agent}:{instance:string;agent?:LinkAgent}) {
  const [tab,setTab]=useState('会员'), [instruction,setInstruction]=useState(''), [device,setDevice]=useState('');
  const [kind,setKind]=useState('daily'), [clock,setClock]=useState('09:00'), [date,setDate]=useState('');
  const [minutes,setMinutes]=useState(60),[weekday,setWeekday]=useState(1),[problem,setProblem]=useState('');
  const [busy,setBusy]=useState(false),[login,setLogin]=useState(false);
  const receipt=useRef({signature:'',key:''});
  const member=useQuery({queryKey:['studio-member',instance],queryFn:()=>perform({op:'member'}),enabled:tab==='会员',retry:false,refetchInterval:query=>login && !query.state.data?.signedIn ? 2500 : false});
  const directory=useQuery({queryKey:['studio-jobs',instance],queryFn:()=>perform({op:'list'}),enabled:tab!=='会员',retry:false});
  const choice=directory.data?.devices?.find(d=>d.id===device)?.id ?? directory.data?.devices?.[0]?.id;
  const bot=tab==='Bot', account=member.data;
  async function run(command:StudioCommand) {
    if(busy)return;setBusy(true);setProblem('');
    try{await perform(command);
      if(command.op==='login'){setLogin(true);await member.refetch()}
      else{if(command.op==='bot'||command.op==='schedule'){setInstruction('');receipt.current={signature:'',key:''}} await directory.refetch()}
    }catch(error){setProblem(error instanceof Error?error.message:'操作失败。')}finally{setBusy(false)}
  }
  function create(){
    if(!agent?.running || !instruction.trim())return;
    if(bot && (!choice || agent.engine!=='codex'))return;
    if(!bot && kind==='once' && (!date || new Date(date).getTime()<=Date.now())){setProblem('请选择未来的执行时间。');return}
    const plan=kind==='once'?{kind,at:date?new Date(date).toISOString():undefined}:kind==='interval'?{kind,everySeconds:minutes*60}
      :{kind,timeOfDay:clock,...(kind==='weekly'?{dayOfWeek:weekday}:{})};
    const args={instruction,agentKey:agent.key,...(bot?{deviceId:choice}:{timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,schedule:plan})};
    const signature=JSON.stringify([tab,args]);
    if(receipt.current.signature!==signature)receipt.current={signature,key:crypto.randomUUID()};
    void run({...args,op:bot?'bot':'schedule',requestKey:receipt.current.key});
  }
  return <section className="studio-jobs"><nav className="usage-period" aria-label="工作区工具">{['会员','Bot','定时任务'].map(t=><button key={t} aria-pressed={t===tab} onClick={()=>{setTab(t);setProblem('')}}>{t}</button>)}</nav>
    {tab==='会员' ? <>
      {member.isPending?<p>正在读取会员账户…</p>:member.error?<p role="status">{member.error.message}</p>:account?.signedIn?<><h3>{account.plan || '会员账户'}</h3><p>{account.memberId}</p>
        {account.credits!==undefined && <p>模型点数 {account.credits}</p>}
        {account.fileBytes!==undefined && <p>文件空间 {account.fileBytes} B</p>}
        {account.relayBytes!==undefined && <p>中转流量 {account.relayBytes} B</p>}</>:
        <><button disabled={busy} onClick={()=>void run({op:'login'})}>使用手机会员账号登录</button>{(login||account?.userCode) && <p>请在 Agent Link 会员窗口扫码{account?.userCode && ' · '+account.userCode}</p>}</>}
    </>: <>
      {directory.error && <p role="status">{directory.error.message}</p>}
      {bot?directory.data?.bots?.map(b=><p key={b.id}><b>{b.title}</b> · {b.state} · {b.children} 个协作任务</p>):directory.data?.rules?.map(r=><p key={r.id}><b>{r.title}</b> · {r.paused?'已暂停':r.next?new Date(r.next).toLocaleString():'无后续运行'} <button disabled={busy} onClick={()=>void run({op:'pause',ruleId:r.id,revision:r.revision,paused:!r.paused})}>{r.paused?'恢复':'暂停'}</button></p>)}
      {directory.isSuccess && !(bot?directory.data.bots:directory.data.rules)?.length && <p>{bot?'尚无 Bot。':'尚无定时任务。'}</p>}
      <fieldset disabled={busy || !agent?.running}><legend>{bot?'创建 Bot':'新建定时任务'}</legend><p>{agent?.project || '先选择已连接的工作区'}</p>
        {bot?<><select aria-label="关联手机" value={choice ?? ''} onChange={e=>setDevice(e.target.value)}>{!choice && <option value="">请先在 Agent Link 配对手机</option>}{directory.data?.devices?.map(d=><option key={d.id} value={d.id}>{d.label}</option>)}</select>{agent?.engine!=='codex' && <p>选择 Codex 工作区作为主控。</p>}</>:
        <><select aria-label="重复方式" value={kind} onChange={e=>setKind(e.target.value)}>{[['once','一次'],['daily','每天'],['weekly','每周'],['interval','按间隔']].map(([v,t])=><option key={v} value={v}>{t}</option>)}</select>
          {kind==='once'?<input aria-label="执行时间" type="datetime-local" value={date} onChange={e=>setDate(e.target.value)}/>:kind==='interval'?<label>分钟 <input type="number" min={5} max={43200} value={minutes} onChange={e=>setMinutes(Number(e.target.value))}/></label>:<input type="time" aria-label="执行时间" value={clock} onChange={e=>setClock(e.target.value)}/>}
          {kind==='weekly' && <select aria-label="星期" value={weekday} onChange={e=>setWeekday(Number(e.target.value))}>{Array.from('日一二三四五六',(v,i)=><option key={i} value={i}>星期{v}</option>)}</select>}</>}
        <textarea aria-label="任务指令" value={instruction} onChange={e=>setInstruction(e.target.value)}/>
        <button onClick={create} disabled={!instruction.trim() || bot && (!choice || agent?.engine!=='codex')}>{bot?'启动 Bot':'保存定时任务'}</button>
      </fieldset></>}
    {problem && <p role="status">{problem}</p>}
  </section>;
}
