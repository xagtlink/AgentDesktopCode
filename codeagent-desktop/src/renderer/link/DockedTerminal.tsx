import { useEffect, useRef } from 'react';
import './docked-terminal.css';

type Props = {id:number; title:string; onPopout:()=>void; onError:(message:string)=>void; occluded?:boolean};

export function DockedTerminal({id,title,onPopout,onError,occluded=false}:Props) {
  const surface = useRef<HTMLDivElement>(null);
  const callbacks = useRef({onError,onPopout});
  callbacks.current = {onError,onPopout};
  const hidden = useRef(occluded);
  hidden.current = occluded;
  const sync = useRef<()=>void>(()=>{});

  useEffect(()=>{
    const node = surface.current!;
    let last = '';
    let alive = true;
    let raf = 0;
    const update = () => {
      raf = 0;
      if (!alive) return;
      const rect = node.getBoundingClientRect();
      const bounds = {x:Math.round(rect.left),y:Math.round(rect.top),
        width:hidden.current ? 0 : Math.round(rect.width),height:Math.round(rect.height)};
      const key = JSON.stringify(bounds);
      if (key === last) return;
      last = key;
      void window.agentLink.dockTui({id,bounds}).then(result=>{
        if (alive && !result.ok) {
          callbacks.current.onError('终端窗口已关闭或无法停靠。');
          callbacks.current.onPopout();
        }
      }).catch(()=>{ if (alive) callbacks.current.onError('无法连接终端窗口。'); });
    };
    const schedule = () => { if (!raf) raf = requestAnimationFrame(update); };
    sync.current = schedule;
    const observer = new ResizeObserver(schedule);
    observer.observe(node);
    document.addEventListener('scroll',schedule,true);
    window.addEventListener('resize',schedule);
    // A sibling can change the slot's position without resizing the slot itself.
    const timer = window.setInterval(schedule,250);
    schedule();
    return () => {
      alive=false;
      sync.current=()=>{};
      observer.disconnect();
      window.clearInterval(timer);
      cancelAnimationFrame(raf);
      document.removeEventListener('scroll',schedule,true);
      window.removeEventListener('resize',schedule);
      void window.agentLink.dockTui({id,bounds:null}).catch(()=>{});
    };
  },[id]);
  useEffect(()=>{sync.current();},[occluded]);
  return <section className="terminal-dock" aria-label="停靠终端">
    <header><strong title={title}>{title}</strong><button type="button" onClick={onPopout}>弹出为独立窗口</button></header>
    <div ref={surface} className="terminal-dock-surface"/>
  </section>;
}
