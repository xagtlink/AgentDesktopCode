import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { TuiApi } from '../../../electron/shared/linkWindows';
import '@xterm/xterm/css/xterm.css';
import './terminal.css';

declare global { interface Window { linkTerminal: TuiApi } }
const api = window.linkTerminal;
const terminal = new Terminal({cursorBlink:!matchMedia('(prefers-reduced-motion: reduce)').matches,cursorStyle:'bar',scrollback:3000,fontSize:15,lineHeight:1.23,
  fontFamily:'Cascadia Mono, Consolas, Microsoft YaHei UI, monospace',theme:{background:'#141a22',foreground:'#e2e9f2',
    cursor:'#90e4c4',selectionBackground:'#40566a'}});
const fit = new FitAddon();
terminal.loadAddon(fit);
const screen = document.querySelector<HTMLElement>('#screen')!;
const status = document.querySelector<HTMLElement>('#state')!;
terminal.open(screen);
fit.fit();
function setSize(size: number) {
  terminal.options.fontSize=Math.min(24,Math.max(11,size));
  document.getElementById('size')!.textContent=String(terminal.options.fontSize);
  fit.fit();
  terminal.focus();
}
document.getElementById('larger')!.onclick=()=>setSize(terminal.options.fontSize!+1);
document.getElementById('smaller')!.onclick=()=>setSize(terminal.options.fontSize!-1);
document.getElementById('size')!.onclick=()=>setSize(15);
let wheelDelta=0;
terminal.attachCustomWheelEventHandler(event=>{
  if (exited || terminal.buffer.active.type!=='alternate' || event.ctrlKey) return true;
  wheelDelta+=event.deltaY * (event.deltaMode===1?16:event.deltaMode===2?screen.clientHeight:1);
  if (Math.abs(wheelDelta)>=45) {
    api.input(wheelDelta>0?'\x1b[1;5B':'\x1b[1;5A');
    wheelDelta=0;
  }
  return false;
});
let exited = false;
const showFocus = () => document.body.classList.toggle('input-focus',!exited && document.hasFocus());
window.addEventListener('focus',showFocus);
window.addEventListener('blur',showFocus);
api.onData(data => terminal.write(data));
api.onExit(code => {
  exited = true;
  status.textContent = code === 0 ? '终端已退出' : '终端已退出 · ' + code;
  terminal.options.disableStdin = true;
  document.body.classList.remove('input-focus');
});
terminal.attachCustomKeyEventHandler(event=>{
  if (!event.ctrlKey || event.altKey || event.shiftKey || terminal.buffer.active.type!=='alternate') return true;
  const key=event.key.toLowerCase();
  if (key!=='enter' && key!=='s' && key!=='q') return true;
  event.preventDefault();
  if(event.type==='keydown') api.input(key==='q'?'\x1b[20~':'\x1b[19~');
  return false;
});
terminal.onData(text => api.input(text));
terminal.onResize(size => api.resize(size));
new ResizeObserver(() => fit.fit()).observe(screen);
void api.start({cols:terminal.cols,rows:terminal.rows}).then(result => {
  if (!result.ok || !result.info) { status.textContent = '终端启动失败，请检查 Agent Link TUI 和 ConPTY 组件'; return; }
  const {engine,project,sessionId} = result.info;
  const target = document.querySelector<HTMLElement>('#target')!;
  target.textContent = project.split(/[\\/]/).pop() + '   /   ' + engine;
  target.title = project + ' · 打开时的会话 ' + sessionId;
  if (!exited) status.textContent = '已连接';
  terminal.focus();
  showFocus();
}).catch(() => { status.textContent = '终端连接失败'; });

