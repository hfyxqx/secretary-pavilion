import { contextBridge, ipcRenderer } from 'electron';

interface RequestOptions {
  baseUrl: string;
  token?: string;
  path: string;
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

contextBridge.exposeInMainWorld('secretaryPavilion', {
  request: (opts: RequestOptions) => ipcRenderer.invoke('proxy:request', opts),
  getLocalToken: () => ipcRenderer.invoke('proxy:local-token'),
  getLocalConfig: () => ipcRenderer.sendSync('proxy:local-config'),
  appVersion: () => ipcRenderer.invoke('app:version'),
  startStream: (opts: RequestOptions & { id: string }) => ipcRenderer.invoke('proxy:stream:start', opts),
  stopStream: (id: string) => ipcRenderer.invoke('proxy:stream:stop', id),
  // 用系统文件管理器打开一个目录或文档；返回值是主进程那边「到底开没开」的真实结果
  // （见 main/index.ts 的 `shell:open-path`，主进程只放行已知目录与文档类型）。
  openPath: (dir: string): Promise<boolean> => ipcRenderer.invoke('shell:open-path', dir),
  // 管理端打包文件（桥接包 / 助手更新包）下载：在主进程请求并回传字节，渲染层不直接 fetch 代理
  download: (opts: { baseUrl: string; token?: string; path: string }) => ipcRenderer.invoke('proxy:download', opts),
  // 书架批量导出（原格式）：主进程弹文件夹选择框后，请求代理文件列表并逐个写入
  exportFiles: (opts: { baseUrl: string; token?: string; path: string; body?: unknown }) =>
    ipcRenderer.invoke('export:save-files', opts),
  // 渲染端解析出的主题交给主进程，让原生窗口底色与标题栏（caption 按钮）跟着换
  // （见 main/index.ts 的 `theme:native`）。
  setNativeTheme: (theme: 'light' | 'dark') => ipcRenderer.send('theme:native', theme),
  onStreamEvent: (cb: (evt: unknown) => void) => {
    const handler = (_e: unknown, evt: unknown) => cb(evt);
    ipcRenderer.on('proxy:stream:event', handler);
    return () => ipcRenderer.removeListener('proxy:stream:event', handler);
  },
});
