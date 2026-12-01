import { BrowserWindow, ipcMain, screen, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import type { IPty } from 'node-pty';
import type { TuiWindowInfo } from '../../shared/linkWindows';
import { buildWebPreferences } from '../security/windowSecurity';
import { linkComponent } from './install';
import type { LinkOperations } from './operations';

const terminalUrl = 'app://codeagent/link-terminal.html';
interface Entry {
  info: TuiWindowInfo;
  agentKey: string;
  win: BrowserWindow;
  process?: IPty;
  exe: string;
}
function geometry(size: unknown): size is {cols: number; rows: number} {
  if (typeof size !== 'object' || !size) return false;
  const {cols,rows} = size as {cols:number;rows:number};
  return Number.isInteger(cols) && cols >= 2 && cols <= 600 && Number.isInteger(rows) && rows >= 1 && rows <= 300;
}
export class TerminalWindows {
  private entries = new Map<number,Entry>();
  constructor(private ops: LinkOperations) {
    ipcMain.handle('tui/start',(event,size:unknown) => {
      const entry = this.owner(event);
      if (!entry || !geometry(size)) return {ok:false};
      try {
        const {win,info,agentKey,exe} = entry;
        if (entry.process) return {ok:false};
        // Lazy-load the native addon so an absent platform binary only affects this window.
        const pty: typeof import('node-pty') = require('node-pty');
        const child = pty.spawn(exe,['--agent',agentKey,'--engine',info.engine,'--session',info.sessionId],{
          ...size,cwd:path.dirname(exe),name:'xterm-256color',useConpty:true
        });
        entry.process = child;
        child.onData(chunk => { if (!win.isDestroyed() && entry.process === child) win.webContents.send('tui/data',chunk); });
        child.onExit(({exitCode}) => {
          if (entry.process !== child) return;
          entry.process = undefined;
          if (!win.isDestroyed()) win.webContents.send('tui/exit',exitCode);
        });
        return {ok:true,info};
      } catch { return {ok:false}; }
    });
    ipcMain.on('tui/input',(event,data:unknown) => {
      if (typeof data === 'string' && data.length <= 65536) this.owner(event)?.process?.write(data);
    });
    ipcMain.on('tui/resize',(event,size:unknown) => {
      if (geometry(size)) this.owner(event)?.process?.resize(size.cols,size.rows);
    });
  }
  private owner(event: IpcMainInvokeEvent | IpcMainEvent) {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || frame.url !== terminalUrl) return;
    return this.entries.get(event.sender.id);
  }
  private stop(entry: Entry) {
    const child = entry.process;
    entry.process = undefined;
    child?.kill();
  }
  list(): TuiWindowInfo[] { return [...this.entries.values()].map(e => e.info); }
  focus(id: unknown) {
    const entry = typeof id === 'number' && this.entries.get(id);
    if (!entry) throw new Error('INVALID_REQUEST');
    if (entry.win.isMinimized()) entry.win.restore();
    entry.win.focus();
    return true;
  }
  tile(main: BrowserWindow | null) {
    const pair = [...this.entries.values()].slice(-2);
    if (pair.length !== 2) throw new Error('INVALID_REQUEST');
    const origin = main && !main.isDestroyed() ? main : pair[0]!.win;
    const area = screen.getDisplayMatching(origin.getBounds()).workArea;
    const vertical = area.width < 840;
    const extent = vertical ? area.height : area.width;
    const half = Math.floor(extent / 2);
    for (const [i,{win}] of pair.entries()) {
      if (win.isMinimized()) win.restore();
      if (win.isMaximized()) win.unmaximize();
      const size = i ? extent - half : half;
      win.setBounds(vertical ? {...area,y:area.y + i*half,height:size} : {...area,x:area.x + i*half,width:size});
      win.moveTop();
    }
    pair[1]!.win.focus();
    return true;
  }
  async open(value: unknown) {
    if (!value || typeof value !== 'object') throw new Error('INVALID_REQUEST');
    const {agentKey,sessionId,title:requestedTitle} = value as Record<string,unknown>;
    if (typeof agentKey !== 'string' || typeof sessionId !== 'string' || !/^[\w.-]{1,128}$/.test(sessionId))
      throw new Error('INVALID_REQUEST');
    const agent = (await this.ops.catalog()).agents.find(a => a.key === agentKey && a.enabled && a.running);
    if (!agent) throw new Error('WORKSPACE_OFFLINE');
    const exe = linkComponent('AgentLink.Tui.exe');
    const label = typeof requestedTitle === 'string' ? requestedTitle.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,90) : '';
    const title = (label || sessionId.slice(-8)) + ' · ' + path.basename(agent.project) + ' · ' + agent.engine + ' TUI';
    const win = new BrowserWindow({width:820,height:570,minWidth:420,minHeight:290,title,backgroundColor:'#141a22',
      show:false,webPreferences:buildWebPreferences(path.resolve(__dirname,'../../preload/tuiPreload.js'))});
    const id = win.webContents.id;
    const info = {id,title:label || sessionId.slice(-8),engine:agent.engine,project:agent.project,sessionId};
    const entry: Entry = {win,info,agentKey,exe};
    this.entries.set(id,entry);
    win.webContents.setWindowOpenHandler(() => ({action:'deny'}));
    win.webContents.on('will-navigate',event => event.preventDefault());
    win.webContents.on('page-title-updated',event => event.preventDefault());
    win.webContents.on('did-start-navigation',(_event,_url,isInPlace,isMainFrame) => {
      if (isMainFrame && !isInPlace) this.stop(entry);
    });
    win.webContents.on('render-process-gone',() => { if (!win.isDestroyed()) win.close(); });
    win.on('closed',() => { this.entries.delete(id); this.stop(entry); });
    try { await win.loadURL(terminalUrl); win.setTitle(title); win.show(); }
    catch { if (!win.isDestroyed()) win.destroy(); throw new Error('LINK_COMPONENT_MISSING'); }
    return info;
  }
}

