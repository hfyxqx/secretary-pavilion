import { contextBridge, ipcRenderer } from 'electron';

interface RequestOptions {
  baseUrl: string;
  token?: string;
  path: string;
  method?: string;
  body?: unknown;
}

contextBridge.exposeInMainWorld('secretaryPavilion', {
  request: (opts: RequestOptions) => ipcRenderer.invoke('proxy:request', opts),
  getLocalToken: () => ipcRenderer.invoke('proxy:local-token'),
  startStream: (opts: RequestOptions & { id: string }) => ipcRenderer.invoke('proxy:stream:start', opts),
  stopStream: (id: string) => ipcRenderer.invoke('proxy:stream:stop', id),
  onStreamEvent: (cb: (evt: unknown) => void) => {
    const handler = (_e: unknown, evt: unknown) => cb(evt);
    ipcRenderer.on('proxy:stream:event', handler);
    return () => ipcRenderer.removeListener('proxy:stream:event', handler);
  },
});
