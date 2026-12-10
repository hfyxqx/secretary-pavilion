import { app, BrowserWindow, ipcMain } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

interface RequestOptions {
  baseUrl: string;
  token?: string;
  path: string;
  method?: string;
  body?: unknown;
}

interface StreamOptions extends RequestOptions {
  id: string;
}

const streamControllers = new Map<string, AbortController>();

function normalizeBase(baseUrl: string): string {
  const trimmed = String(baseUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) throw new Error('代理地址必须以 http:// 或 https:// 开头');
  return trimmed;
}

function authHeaders(token?: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 920,
    height: 680,
    minWidth: 820,
    minHeight: 600,
    title: 'Intelligent Proxy · 管理端',
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#ffffff', symbolColor: '#4a5568', height: 38 },
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
}

app.whenReady().then(() => {
  // 管理端与代理同机运行：本机窗口自动读取代理配置里的访问口令（远程客户端仍需口令）
  ipcMain.handle('proxy:local-token', () => {
    try {
      const cfgPath = path.resolve(app.getAppPath(), '..', 'server', 'config.json');
      const text = fs.readFileSync(cfgPath, 'utf8');
      const cfg = JSON.parse(text);
      return typeof cfg.authToken === 'string' ? cfg.authToken : '';
    } catch {
      return '';
    }
  });

  ipcMain.handle('proxy:request', async (_e, opts: RequestOptions) => {
    try {
      const base = normalizeBase(opts.baseUrl);
      const res = await fetch(`${base}${opts.path}`, {
        method: opts.method || 'GET',
        headers: { 'Content-Type': 'application/json', ...authHeaders(opts.token) },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
      const text = await res.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { ok: res.ok, status: res.status, json, text: json ? undefined : text };
    } catch (e) {
      return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('proxy:stream:start', async (event, opts: StreamOptions) => {
    try {
      const base = normalizeBase(opts.baseUrl);
      const controller = new AbortController();
      streamControllers.set(opts.id, controller);
      const res = await fetch(`${base}${opts.path}`, {
        method: opts.method || 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(opts.token) },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: controller.signal,
      });
      event.sender.send('proxy:stream:event', { id: opts.id, type: 'status', status: res.status, sessionId: res.headers.get('x-session-id') });
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '');
        event.sender.send('proxy:stream:event', { id: opts.id, type: 'error', message: `HTTP ${res.status} ${text.slice(0, 300)}` });
        streamControllers.delete(opts.id);
        return { ok: false, status: res.status };
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of raw.split(/\r?\n/)) {
            if (line.startsWith(':evt ')) {
              let payload: unknown = line.slice(5);
              try {
                payload = JSON.parse(line.slice(5));
              } catch {
                // keep raw
              }
              event.sender.send('proxy:stream:event', { id: opts.id, type: 'evt', payload });
            } else if (line.startsWith('data:')) {
              const data = line.slice(5).trim();
              if (data === '[DONE]') {
                event.sender.send('proxy:stream:event', { id: opts.id, type: 'done' });
                continue;
              }
              try {
                const frame = JSON.parse(data);
                const choice = frame.choices?.[0];
                if (choice?.delta?.content) {
                  event.sender.send('proxy:stream:event', { id: opts.id, type: 'delta', content: choice.delta.content });
                }
                if (choice?.finish_reason) {
                  event.sender.send('proxy:stream:event', { id: opts.id, type: 'finish', reason: choice.finish_reason });
                }
              } catch {
                // ignore bad frame
              }
            }
          }
        }
      }
      event.sender.send('proxy:stream:event', { id: opts.id, type: 'done' });
      streamControllers.delete(opts.id);
      return { ok: true };
    } catch (e) {
      streamControllers.delete(opts.id);
      const message = e instanceof Error ? e.message : String(e);
      event.sender.send('proxy:stream:event', { id: opts.id, type: 'error', message });
      return { ok: false, error: message };
    }
  });

  ipcMain.handle('proxy:stream:stop', (_e, id: string) => {
    streamControllers.get(id)?.abort();
    streamControllers.delete(id);
    return true;
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
