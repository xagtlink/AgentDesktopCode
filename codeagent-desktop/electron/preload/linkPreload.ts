import { contextBridge, ipcRenderer } from 'electron';
import type { LinkApi } from '../shared/link';

const api: LinkApi = {
  installed: () => ipcRenderer.invoke('link/installed'),
  openLink: () => ipcRenderer.invoke('link/open-app'),
  sagePiStatus: () => ipcRenderer.invoke('link/sage-pi-status'),
  startSagePi: () => ipcRenderer.invoke('link/start-sage-pi'),
  openDownloads: () => ipcRenderer.invoke('link/downloads'),
  studio:command=>ipcRenderer.invoke('link/studio',command),
  image:(key,relative)=>ipcRenderer.invoke('link/image',{agent:key,relative}),
  attach:key=>ipcRenderer.invoke('link/attach',key),
  voice:()=>ipcRenderer.invoke('link/voice'),
  files:q=>ipcRenderer.invoke('link/files',q),
  extensions:key=>ipcRenderer.invoke('link/extensions',key),
  gitStatus:target => ipcRenderer.invoke('link/git-status',target),
  gitRefs:target => ipcRenderer.invoke('link/git-refs',target),
  gitDiff:request => ipcRenderer.invoke('link/git-diff',request),
  gitWrite:request => ipcRenderer.invoke('link/git-write',request),
  gitOpenPr:target => ipcRenderer.invoke('link/git-open-pr',target),
  usage:days => ipcRenderer.invoke('link/usage',days),
  usageTrend:() => ipcRenderer.invoke('link/usage-trend'),
  quota:() => ipcRenderer.invoke('link/quota'),
  openTui:target => ipcRenderer.invoke('link/open-tui',target),
  tileTui:() => ipcRenderer.invoke('link/tile-tui'),
  tuiWindows:() => ipcRenderer.invoke('link/tui-windows'),
  focusTui:id => ipcRenderer.invoke('link/focus-tui',id),
  dockTui:request => ipcRenderer.invoke('link/dock-tui',request),
  catalog: () => ipcRenderer.invoke('link/catalog'),
  capabilities: key => ipcRenderer.invoke('link/capabilities', key),
  run: target => ipcRenderer.invoke('link/run', target),
  review: target => ipcRenderer.invoke('link/review', target),
  action: request => ipcRenderer.invoke('link/action', request),
  sessions: agentKey => ipcRenderer.invoke('link/sessions', agentKey),
  transcript: request => ipcRenderer.invoke('link/transcript', request),
  send: request => ipcRenderer.invoke('link/send', request)
};
contextBridge.exposeInMainWorld('agentLink', api);
