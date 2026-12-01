import { BaseWindow, BrowserWindow, WebContentsView, ipcMain, screen, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import type { IPty } from 'node-pty';
import type { TuiDockRequest, TuiWindowInfo } from '../../shared/linkWindows';
import { buildWebPreferences } from '../security/windowSecurity';
import { linkComponent } from './install';
import type { LinkOperations } from './operations';

const terminalUrl = 'app://codeagent/link-terminal.html';
interface Entry {
  info: TuiWindowInfo;
  agentKey: string;
  win: BaseWindow;
  view: WebContentsView;
  dockHost?: BrowserWindow;
  onHostClose?: () => void;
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
        const {view,info,agentKey,exe} = entry;
        if (entry.process) return {ok:false};
        // Lazy-load the native addon so an absent platform binary only affects this window.
        const pty: typeof import('node-pty') = require('node-pty');
        const child = pty.spawn(exe,['--agent',agentKey,'--engine',info.engine,'--session',info.sessionId],{
          ...size,cwd:path.dirname(exe),name:'xterm-256color',useConpty:true
        });
        entry.process = child;
        child.onData(chunk => { if (!view.webContents.isDestroyed() && entry.process === child) view.webContents.send('tui/data',chunk); });
        child.onExit(({exitCode}) => {
          if (entry.process !== child) return;
          entry.process = undefined;
          if (!view.webContents.isDestroyed()) view.webContents.send('tui/exit',exitCode);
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
  dispose() {
    for (const entry of [...this.entries.values()]) {
      this.stop(entry);
      if (!entry.win.isDestroyed()) entry.win.destroy();
    }
  }
  list(): TuiWindowInfo[] { return [...this.entries.values()].map(e => e.info); }
  private fillWindow(entry:Entry) {
    if (entry.dockHost || entry.win.isDestroyed() || entry.view.webContents.isDestroyed()) return;
    const {width,height} = entry.win.getContentBounds();
    entry.view.setBounds({x:0,y:0,width,height});
  }
  private popout(entry:Entry) {
    const host = entry.dockHost;
    if (!host) return;
    if (!host.isDestroyed()) {
      if (entry.onHostClose) host.removeListener('close',entry.onHostClose);
      host.contentView.removeChildView(entry.view);
    }
    entry.dockHost = undefined;
    entry.onHostClose = undefined;
    entry.info.docked = false;
    entry.win.contentView.addChildView(entry.view);
    this.fillWindow(entry);
    entry.view.setVisible(true);
    entry.win.show();
    entry.view.webContents.focus();
  }
  dock(value:unknown,main:BrowserWindow|null) {
    if (!main || main.isDestroyed() || !value || typeof value !== 'object') throw new Error('INVALID_REQUEST');
    const {id,bounds} = value as TuiDockRequest;
    const entry = this.entries.get(id);
    if (!entry) throw new Error('INVALID_REQUEST');
    if (bounds === null) { this.popout(entry); return true; }
    if (!bounds || ![bounds.x,bounds.y,bounds.width,bounds.height].every(Number.isFinite)
      || bounds.width < 0 || bounds.height < 0) throw new Error('INVALID_REQUEST');
    if (!entry.dockHost) {
      for (const other of this.entries.values()) if (other.dockHost === main) this.popout(other);
      entry.win.contentView.removeChildView(entry.view);
      main.contentView.addChildView(entry.view);
      entry.dockHost = main;
      entry.info.docked = true;
      entry.onHostClose = () => this.popout(entry);
      main.once('close',entry.onHostClose);
      entry.win.hide();
    }
    const zoom = main.webContents.getZoomFactor();
    const area = main.getContentBounds();
    const x = Math.max(0,Math.min(area.width,Math.round(bounds.x*zoom)));
    const y = Math.max(0,Math.min(area.height,Math.round(bounds.y*zoom)));
    const right = Math.max(x,Math.min(area.width,Math.round((bounds.x+bounds.width)*zoom)));
    const bottom = Math.max(y,Math.min(area.height,Math.round((bounds.y+bounds.height)*zoom)));
    entry.view.setBounds({x,y,width:right-x,height:bottom-y});
    entry.view.setVisible(right > x && bottom > y);
    return true;
  }
  focus(id: unknown) {
    const entry = typeof id === 'number' && this.entries.get(id);
    if (!entry) throw new Error('INVALID_REQUEST');
    const host = entry.dockHost ?? entry.win;
    if (host.isMinimized()) host.restore();
    host.focus();
    entry.view.webContents.focus();
    return true;
  }
  tile(main: BrowserWindow | null) {
    const pair = [...this.entries.values()].filter(entry=>!entry.dockHost).slice(-2);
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
    const win = new BaseWindow({width:960,height:680,minWidth:420,minHeight:290,title,backgroundColor:'#141a22',show:false});
    const view = new WebContentsView({webPreferences:buildWebPreferences(path.resolve(__dirname,'../../preload/tuiPreload.js'))});
    win.contentView.addChildView(view);
    const contents = view.webContents;
    const id = contents.id;
    const info = {id,title:label || sessionId.slice(-8),engine:agent.engine,project:agent.project,sessionId};
    const entry: Entry = {win,view,info,agentKey,exe};
    this.entries.set(id,entry);
    this.fillWindow(entry);
    win.on('resize',()=>this.fillWindow(entry));
    win.on('focus',()=>{ if (!entry.dockHost && !contents.isDestroyed()) contents.focus(); });
    contents.setWindowOpenHandler(() => ({action:'deny'}));
    contents.on('will-navigate',event => event.preventDefault());
    contents.on('page-title-updated',event => event.preventDefault());
    contents.on('did-start-navigation',(_event,_url,isInPlace,isMainFrame) => {
      if (isMainFrame && !isInPlace) this.stop(entry);
    });
    const closeHost = () => { if (!win.isDestroyed()) win.close(); };
    contents.once('render-process-gone',closeHost);
    contents.once('destroyed',closeHost);
    win.on('closed',() => {
      this.entries.delete(id);
      this.stop(entry);
      if (entry.dockHost && entry.onHostClose && !entry.dockHost.isDestroyed()) {
        entry.dockHost.removeListener('close',entry.onHostClose);
        entry.dockHost.contentView.removeChildView(view);
      }
      if (!contents.isDestroyed()) contents.close();
    });
    try { await contents.loadURL(terminalUrl); win.show(); contents.focus(); }
    catch { if (!win.isDestroyed()) win.destroy(); throw new Error('LINK_COMPONENT_MISSING'); }
    return info;
  }
}

