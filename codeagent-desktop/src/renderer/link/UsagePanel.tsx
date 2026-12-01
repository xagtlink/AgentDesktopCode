import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {StudioJobs} from './StudioJobs';
import {PiModelSetup} from './PiModelSetup';
import type {LinkAgent} from '../../../electron/shared/link';
import {Icon} from '../app/Icon';
import {engineLabel,errorText} from './state';
import type {LinkResult} from '../../../electron/shared/link';

async function read<T>(request:Promise<LinkResult<T>>) {
  const reply = await request;
  if (!reply.ok) throw new Error(errorText(reply.error));
  return reply.data;
}
const number = new Intl.NumberFormat('zh-CN');
export function UsagePanel({instance,agent,close}:{instance:string;agent?:LinkAgent;close():void}) {
  const [modelOpen,setModelOpen] = useState(false);
  const [days,setDays] = useState<1|7>(1);
  const [dayIndex,setDayIndex] = useState(6);
  const trend = useQuery({queryKey:['usage-trend',instance],queryFn:() => read(window.agentLink.usageTrend()),staleTime:60000});
  const peak = Math.max(1,...(trend.data?.days.map(d=>d.requests) ?? []));
  const highlighted = trend.data?.days[dayIndex];
  const usage = useQuery({queryKey:['local-usage',instance,days],queryFn:() => read(window.agentLink.usage(days)),staleTime:60000,
    retry:1,retryDelay:700});
  const quota = useQuery({queryKey:['account-quota',instance],queryFn:() => read(window.agentLink.quota()),staleTime:300000});
  const totals = usage.data?.engines.reduce((s,row) => ({requests:s.requests+row.requests,input:s.input+row.inputTokens,output:s.output+row.outputTokens}),
    {requests:0,input:0,output:0});
  return <section className="usage-view" aria-label="用量与额度">
    <header><div><small>本机 · Agent Link</small><h2>用量与额度</h2></div>
      <button aria-label="刷新用量和额度" disabled={usage.isFetching || quota.isFetching || trend.isFetching} onClick={() => {void usage.refetch();void quota.refetch();void trend.refetch();}}><Icon name="refresh"/></button>
      <button autoFocus aria-label="关闭用量" onClick={close}><Icon name="x"/></button></header>
    <div className="usage-scroller">
      {typeof window.agentLink.sagePiModel === 'function' && <section>
        <button onClick={()=>setModelOpen(!modelOpen)} aria-expanded={modelOpen}>配置 Sage Pi 模型</button>
        {modelOpen && <PiModelSetup instance={instance} done={()=>setModelOpen(false)}/>}
      </section>}
      {typeof window.agentLink.studio === "function" && <StudioJobs instance={instance} agent={agent}/>}
      <section><h3>代理用量</h3><p>CC Switch 代理记录</p><div className="usage-period">{([1,7] as const).map(d =>
        <button key={d} aria-pressed={days===d} onClick={() => setDays(d)}>{d===1?'近 24 小时':'近 7 天'}</button>)}</div>
        {usage.error ? <p role="status">{usage.error.message}</p> : usage.isPending ? <p>正在读取用量…</p> :
          usage.data?.state !== 'ready' ? <p>{usage.data?.state==='missing'?'本机没有 CC Switch 统计库。':'暂时无法读取代理记录。'}</p> :
          totals && <><div className="usage-figures">{[[totals.requests,'请求'],[totals.input,'输入 Token'],[totals.output,'输出 Token']].map(([n,label]) =>
            <div key={label}><strong>{number.format(Number(n))}</strong><small>{label}</small></div>)}</div>
            {usage.data.engines.length ? <table><thead><tr><th>Agent</th><th>请求</th><th>输入</th><th>输出</th></tr></thead><tbody>
              {usage.data.engines.map(row=><tr key={row.engine}><td>{engineLabel(row.engine)}</td><td>{number.format(row.requests)}</td><td>{number.format(row.inputTokens)}</td><td>{number.format(row.outputTokens)}</td></tr>)}</tbody></table>
              : <p>所选时段没有代理请求。</p>}</>}
      </section>
      <section><h3>每日请求</h3><p>最近 7 个本地自然日 · CC Switch</p>
        {trend.data?.state==='ready' ? <>
          <div className="usage-bars" role="group" aria-label="选择日期查看请求和 Token">
            {trend.data.days.map((day,i)=><button key={day.day} aria-pressed={i===dayIndex}
              aria-label={day.day+'，'+day.requests+' 个请求'} onFocus={()=>setDayIndex(i)} onClick={()=>setDayIndex(i)} onMouseEnter={()=>setDayIndex(i)}>
              <b>{number.format(day.requests)}</b><span className="usage-bar-track"><i style={{height:(100*day.requests/peak)+'%'}}/></span><small>{day.day.slice(5)}</small>
            </button>)}</div>
          {highlighted && <p>{highlighted.day} · 输入 {number.format(highlighted.inputTokens)} Token · 输出 {number.format(highlighted.outputTokens)} Token</p>}
        </> : <p role="status">{trend.isPending?'正在读取每日统计…':trend.data?.state==='missing'?'本机没有 CC Switch 统计库。':'暂时无法读取每日统计。'}</p>}
      </section>
      <section><h3>订阅额度</h3><p>本机已登录账户 · Agent Link 网关{quota.dataUpdatedAt > 0 && ' · 读取于 ' + new Date(quota.dataUpdatedAt).toLocaleTimeString('zh-CN')}</p>
        {quota.error ? <p role="status">{quota.error.message}</p> : quota.isPending ? <p>正在查询账户…</p> :
          quota.data?.length ? quota.data.map((account,i)=><article key={i}><h4>{account.provider} <small>{account.plan}</small></h4>
            {account.status!=='available' ? <p>额度暂不可用，请检查该账户的登录状态。</p> :
             account.windows.length ? account.windows.map((w,j)=><div key={j} className="quota-window"><div>{w.label}<b>{w.remaining===null?'余量未知':'剩余 '+w.remaining+'%'}</b></div>
               {w.remaining!==null && <progress value={w.remaining} max={100}/>}
               {w.resetsAt && <small>{new Date(w.resetsAt).toLocaleString('zh-CN')} 重置</small>}</div>) : <p>此账户没有返回限额窗口。</p>}
            {account.status==='available' && account.credits!==undefined && <div className="quota-window"><div>账户点数<b>{number.format(account.credits)} Credits</b></div></div>}</article>)
          : <p>没有发现可读取额度的订阅账户。</p>}
      </section>
    </div>
  </section>;
}

