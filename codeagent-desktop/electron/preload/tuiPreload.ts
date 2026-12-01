import {contextBridge,ipcRenderer} from 'electron';
import type {TuiApi} from '../shared/linkWindows';

const api: TuiApi = {
  start:size => ipcRenderer.invoke('tui/start',size),
  input:text => ipcRenderer.send('tui/input',text),
  resize:size => ipcRenderer.send('tui/resize',size),
  onData:fn => {
    const listener = (_event:unknown,data:string) => fn(data);
    ipcRenderer.on('tui/data',listener);
    return () => ipcRenderer.removeListener('tui/data',listener);
  },
  onExit:fn => {
    const listener = (_event:unknown,code:number) => fn(code);
    ipcRenderer.on('tui/exit',listener);
    return () => ipcRenderer.removeListener('tui/exit',listener);
  }
};
contextBridge.exposeInMainWorld('linkTerminal',api);

