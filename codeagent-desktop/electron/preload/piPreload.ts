import { contextBridge, ipcRenderer } from 'electron';
import type { PiApi, PiPush } from '../shared/piWorkbench';
const api:PiApi = {
  list:()=>ipcRenderer.invoke('pi/list'),
  snapshot:id=>ipcRenderer.invoke('pi/snapshot', id),
  watch:(id,cursor)=>ipcRenderer.invoke('pi/watch',id,cursor),
  review:(id,turn)=>ipcRenderer.invoke('pi/review',id,turn),
  submit:input=>ipcRenderer.invoke('pi/submit',input),
  receipt:(id,key)=>ipcRenderer.invoke('pi/receipt',id,key),
  onPush(callback) {
    const listener = (_event:unknown, data:PiPush) => callback(data);
    ipcRenderer.on('pi/push',listener);
    return () => {ipcRenderer.removeListener('pi/push',listener);};
  },
};
contextBridge.exposeInMainWorld('sagePi', api);
