import { contextBridge, ipcRenderer } from 'electron';
import type { LinkApi } from '../shared/link';

const api: LinkApi = {
  usage:days => ipcRenderer.invoke('link/usage',days),
  quota:() => ipcRenderer.invoke('link/quota'),
  openTui:target => ipcRenderer.invoke('link/open-tui',target),
  tileTui:() => ipcRenderer.invoke('link/tile-tui'),
  tuiWindows:() => ipcRenderer.invoke('link/tui-windows'),
  focusTui:id => ipcRenderer.invoke('link/focus-tui',id),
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
