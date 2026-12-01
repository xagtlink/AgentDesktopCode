import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { TuiApi } from '../../../electron/shared/linkWindows';
import '@xterm/xterm/css/xterm.css';
import './terminal.css';

declare global { interface Window { linkTerminal: TuiApi } }
const api = window.linkTerminal;
const terminal = new Terminal({cursorBlink:true,scrollback:3000,fontSize:14,lineHeight:1.18,
  fontFamily:'Cascadia Mono, Consolas, Microsoft YaHei UI, monospace',theme:{background:'#141a22',foreground:'#e2e9f2',
    cursor:'#90e4c4',selectionBackground:'#40566a'}});
const fit = new FitAddon();
terminal.loadAddon(fit);
const screen = document.querySelector<HTMLElement>('#screen')!;
const status = document.querySelector<HTMLElement>('#state')!;
terminal.open(screen);
fit.fit();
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
terminal.onData(text => api.input(text));
terminal.onResize(size => api.resize(size));
new ResizeObserver(() => fit.fit()).observe(screen);
void api.start({cols:terminal.cols,rows:terminal.rows}).then(result => {
  if (!result.ok || !result.info) { status.textContent = '终端启动失败，请检查 Agent Link TUI 和 ConPTY 组件'; return; }
  const {engine,project,sessionId} = result.info;
  const target = document.querySelector<HTMLElement>('#target')!;
  target.textContent = project.split(/[\\/]/).pop() + '  /  ' + engine + '  ·  入口 ' + result.info.title;
  target.title = project + ' · 打开时的会话 ' + sessionId;
  if (!exited) status.textContent = '已连接';
  terminal.focus();
  showFocus();
}).catch(() => { status.textContent = '终端连接失败'; });

