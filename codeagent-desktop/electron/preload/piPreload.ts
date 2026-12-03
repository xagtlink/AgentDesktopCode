import { contextBridge, ipcRenderer } from 'electron';
import type { PiApi, PiPush } from '../shared/piWorkbench';
const api:PiApi = {
  selectProject:()=>ipcRenderer.invoke('pi/select-project'),
  createTask:(project,text,key)=>ipcRenderer.invoke('pi/create',project,text,key),
  onDirectory(callback) {
    const listener = () => callback();
    ipcRenderer.on('pi/directory', listener);
    return () => { ipcRenderer.off('pi/directory', listener); };
  },
  list:cursor=>ipcRenderer.invoke('pi/list',cursor),
  surfaces:task=>ipcRenderer.invoke('pi/surfaces',task),
  windows:task=>ipcRenderer.invoke('pi/windows',task),
  surfaceAction:(task,key,action)=>ipcRenderer.invoke('pi/surface-action',task,key,action),
  frames:(task,session)=>ipcRenderer.invoke('pi/frames',task,session),
  onFrame(cb){
    const listener=(_e:unknown,data:Parameters<typeof cb>[0])=>cb(data);
    ipcRenderer.on('pi/frame',listener);return ()=>{ipcRenderer.off('pi/frame',listener);};
  },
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
