import { contextBridge, ipcRenderer } from 'electron';

type Kind = 'source' | 'document';

contextBridge.exposeInMainWorld('sageCheckpointFiles', {
  choose: (kind: Kind) => ipcRenderer.invoke('cloud-checkpoint:choose', kind),
  read: (kind: Kind) => ipcRenderer.invoke('cloud-checkpoint:read', kind),
  clear: () => ipcRenderer.invoke('cloud-checkpoint:clear'),
});
