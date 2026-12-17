import { app, BrowserWindow, ipcMain, Menu, nativeImage, nativeTheme, shell, Tray } from 'electron';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TRAY_ICON_DATA_URL } from './trayIcon.js';

interface RequestOptions {
  baseUrl: string;
  token?: string;
  path: string;
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

interface StreamOptions extends RequestOptions {
  id: string;
}

const streamControllers = new Map<string, AbortController>();

// 原生窗口装饰色（窗口底色 + 标题栏覆盖层/caption 按钮）：渲染端是主题的唯一真相，
// 主进程只在创建时按系统明暗预置一份、之后等渲染端上报（见下方 `theme:native`）。
const NATIVE_THEME = {
  light: { background: '#ffffff', overlay: '#ffffff', symbolColor: '#4a5568' },
  dark: { background: '#151a23', overlay: '#151a23', symbolColor: '#e6eaf2' },
} as const;

// 当前创建的窗口（createWindow 里赋值 / closed 时清空），主题 IPC 按它应用。
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let trayBalloonShown = false;
let quitting = false;
let cachedRepoRoot: string | null = null;

/** 管理端与代理同仓：从应用目录向上找包含 server/src/server.js 的仓库根。 */
function repoRoot(): string {
  if (cachedRepoRoot) return cachedRepoRoot;
  const bases = new Set<string>([
    path.resolve(app.getAppPath()),
    path.resolve(process.cwd()),
    path.resolve(app.getAppPath(), '..'),
    path.resolve(process.cwd(), '..'),
  ]);
  for (const base of bases) {
    let cur = base;
    for (let i = 0; i < 5; i += 1) {
      if (fs.existsSync(path.join(cur, 'server', 'src', 'server.js'))) {
        cachedRepoRoot = cur;
        return cur;
      }
      const up = path.dirname(cur);
      if (up === cur) break;
      cur = up;
    }
  }
  cachedRepoRoot = path.resolve(app.getAppPath(), '..');
  return cachedRepoRoot;
}

function pidsFile(): string {
  return path.join(repoRoot(), 'data', 'run', 'pids.json');
}

function readPids(): Record<string, number> {
  try {
    const parsed = JSON.parse(fs.readFileSync(pidsFile(), 'utf8'));
    const out: Record<string, number> = {};
    for (const [name, pid] of Object.entries(parsed || {})) {
      const n = Number(pid);
      if (Number.isInteger(n) && n > 0) out[name] = n;
    }
    return out;
  } catch {
    return {};
  }
}

function savePids(pids: Record<string, number>): void {
  try {
    fs.mkdirSync(path.dirname(pidsFile()), { recursive: true });
    fs.writeFileSync(pidsFile(), `${JSON.stringify(pids, null, 2)}\n`);
  } catch (e) {
    console.warn('[lifecycle] 写入 pids.json 失败:', e);
  }
}

function proxyPort(): number {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(repoRoot(), 'server', 'config.json'), 'utf8'));
    const port = Number(cfg?.port);
    return Number.isInteger(port) && port > 0 ? port : 18787;
  } catch {
    return 18787;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function commandLineOf(pid: number): string {
  try {
    if (process.platform === 'win32') {
      const r = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ],
        { encoding: 'utf8', timeout: 5000 },
      );
      return String(r.stdout || '').trim();
    }
    const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3000 });
    return String(r.stdout || '').trim();
  } catch {
    return '';
  }
}

/** 防止 pids.json 过期导致误杀：必须确认命令行是 server/src/server.js。 */
function looksLikeProxy(pid: number): boolean {
  const cmd = commandLineOf(pid);
  return /server[\\/]src[\\/]server\.js/i.test(cmd);
}

function pidFromPort(): number | null {
  const port = proxyPort();
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', timeout: 5000 });
      for (const line of String(r.stdout || '').split(/\r?\n/)) {
        if (!line.includes(`:${port}`) || !/LISTENING/i.test(line)) continue;
        const parts = line.trim().split(/\s+/);
        const pid = Number(parts[parts.length - 1]);
        if (Number.isInteger(pid) && pid > 0) return pid;
      }
    } else {
      const r = spawnSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 5000 });
      const pid = Number(String(r.stdout || '').trim().split(/\s+/)[0]);
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
  } catch {
    // fall through
  }
  return null;
}

function findProxyPid(): number | null {
  const fromFile = readPids().proxy;
  if (fromFile && isAlive(fromFile) && looksLikeProxy(fromFile)) return fromFile;
  const fromPort = pidFromPort();
  if (fromPort && isAlive(fromPort) && looksLikeProxy(fromPort)) return fromPort;
  return null;
}

function stopProxy(): boolean {
  const pid = findProxyPid();
  if (!pid) {
    console.warn('[lifecycle] 未找到由管理端可停止的代理进程（pids.json / 端口 18787 均未匹配）');
    return false;
  }
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 8000 });
      if (r.status !== 0 && isAlive(pid)) throw new Error(`taskkill 退出码 ${r.status}`);
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch (e) {
    console.warn('[lifecycle] 停止代理失败:', e);
    return false;
  }
  const pids = readPids();
  if (pids.proxy === pid) {
    delete pids.proxy;
    savePids(pids);
  }
  console.log(`[lifecycle] 已停止代理进程 ${pid}`);
  return true;
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  const win = mainWindow;
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function hideMainWindow(): void {
  const win = mainWindow;
  if (win && !win.isDestroyed()) win.hide();
  if (!trayBalloonShown && tray && process.platform === 'win32') {
    trayBalloonShown = true;
    tray.displayBalloon({
      title: '秘书阁已折叠到托盘',
      content: '关闭窗口不会停止代理；要彻底关闭，请右键托盘图标选择「彻底关闭（同时停止代理）」。',
    });
  }
}

async function quitFully(): Promise<void> {
  if (quitting) return;
  quitting = true;
  stopProxy();
  app.quit();
}

/** 已在托盘时再次点桌面快捷方式：启动器写 focus.request，这里监听并唤出窗口。 */
function watchFocusRequest(): void {
  const file = path.join(repoRoot(), 'data', 'run', 'focus.request');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    // ignore
  }
  fs.watchFile(file, { interval: 800 }, () => {
    showMainWindow();
  });
}

function createTray(): void {
  if (tray) return;
  const image = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL).resize({ width: 16, height: 16 });
  tray = new Tray(image);
  tray.setToolTip('秘书阁 · 管理端（关闭窗口后驻留托盘）');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开管理端', click: () => showMainWindow() },
      { label: '仅关闭窗口', click: () => hideMainWindow() },
      { type: 'separator' },
      { label: '彻底关闭（同时停止代理）', click: () => void quitFully() },
    ]),
  );
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
}

function normalizeBase(baseUrl: string): string {
  const trimmed = String(baseUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) throw new Error('代理地址必须以 http:// 或 https:// 开头');
  return trimmed;
}

function authHeaders(token?: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function createWindow(): void {
  // 创建瞬间还不知道用户选的主题，先跟着系统明暗走，避免深色系统下先白后黑的白闪；
  // 渲染端加载后会立即上报解析结果纠正（system 模式也以它为准）。
  const initial = NATIVE_THEME[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];
  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 960,
    minHeight: 640,
    title: '秘书阁 · 管理端',
    autoHideMenuBar: true,
    backgroundColor: initial.background,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: initial.overlay, symbolColor: initial.symbolColor, height: 38 },
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow = win;
  // 点窗口关闭 = 折叠到托盘；只有托盘「彻底关闭」/ 系统退出才真正结束进程并停止代理。
  win.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    hideMainWindow();
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  // 不允许应用内开新窗口：Electron 默认的子窗口会继承 opener 的 webPreferences（含 preload），
  // 那个 preload 能读到本机访问口令。http/https 交给系统浏览器，file:// 交给系统文件管理器。
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      if (/^https?:\/\//i.test(url)) {
        shell.openExternal(url).catch((e) => console.error('打开外部链接失败', url, e));
      } else if (/^file:\/\//i.test(url)) {
        void shell.openPath(fileURLToPath(url));
      }
    } catch (e) {
      console.error('打开外部链接失败', url, e);
    }
    return { action: 'deny' };
  });

  // 渲染层不得把窗口导航去别处（HTML 注入的 meta refresh / 链接能绕过 setWindowOpenHandler）。
  // 应用内 file:// 与开发服务器地址放行，http/https 交给系统浏览器，其余一律拦截。
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  win.webContents.on('will-navigate', (event, url) => {
    if (/^file:\/\//i.test(url)) return;
    if (devUrl && url.startsWith(devUrl)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch((e) => console.error('打开外部链接失败', url, e));
    }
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

  ipcMain.handle('app:version', () => app.getVersion());

  ipcMain.handle('vault:open', async () => {
    if (process.platform !== 'win32') return { ok: false, error: '独立 Obsidian 启动仅支持 Windows' };
    const root = repoRoot();
    const exe = path.join(root, 'tools', 'obsidian', 'Obsidian.exe');
    const vault = path.join(root, 'data', 'wiki');
    if (!fs.existsSync(exe)) {
      return { ok: false, error: '还没有准备独立 Obsidian 副本，请先运行 scripts\\setup-obsidian.ps1' };
    }
    if (!fs.existsSync(vault)) return { ok: false, error: '知识库目录不存在（data\\wiki）' };
    try {
      const profileRoot = path.join(root, 'data', 'obsidian', 'User');
      const env = {
        ...process.env,
        USERPROFILE: profileRoot,
        APPDATA: path.join(profileRoot, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(profileRoot, 'AppData', 'Local'),
        TEMP: path.join(profileRoot, 'Temp'),
        TMP: path.join(profileRoot, 'Temp'),
      };
      const child = spawn(exe, [vault], {
        cwd: path.dirname(exe),
        env,
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('proxy:request', async (_e, opts: RequestOptions) => {
    try {
      const base = normalizeBase(opts.baseUrl);
      // 普通请求 20 秒兜底；大的整批操作（迁移导入/生成计划）可在调用处显式放宽；
      // 启动期健康检查允许 1–5 秒的快失败，便于 Electron 启动画面快速重试。
      const timeoutMs = Math.min(Math.max(Number(opts.timeoutMs) || 20000, 1000), 600000);
      const res = await fetch(`${base}${opts.path}`, {
        method: opts.method || 'GET',
        headers: { ...(opts.headers || {}), 'Content-Type': 'application/json', ...authHeaders(opts.token) },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        // 代理接了连接却一直不答也要有尽头：默认 20 秒后放弃，照常返回 { ok:false, status:0, error }。
        // 没有这个超时的话，渲染端每 15 秒排一个永不结束的请求，顶栏永远显示不出「代理 · 已停止」。
        signal: AbortSignal.timeout(timeoutMs),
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
      const name = e instanceof Error ? e.name : '';
      const timedOut = name === 'TimeoutError' || name === 'AbortError';
      return {
        ok: false,
        status: 0,
        error: timedOut ? '代理在限定时间内没有应答（请求已超时）' : e instanceof Error ? e.message : String(e),
      };
    }
  });

  ipcMain.handle('proxy:stream:start', async (event, opts: StreamOptions) => {
    try {
      const base = normalizeBase(opts.baseUrl);
      const controller = new AbortController();
      streamControllers.set(opts.id, controller);
      const res = await fetch(`${base}${opts.path}`, {
        method: opts.method || 'POST',
        headers: { ...(opts.headers || {}), 'Content-Type': 'application/json', ...authHeaders(opts.token) },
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
      const emitFrame = (raw: string): void => {
        for (const line of raw.split('\n')) {
          if (!line.startsWith(':evt ')) continue;
          let payload: unknown = line.slice(5);
          try {
            payload = JSON.parse(line.slice(5));
          } catch {
            // keep raw
          }
          event.sender.send('proxy:stream:event', { id: opts.id, type: 'evt', payload });
        }
        const payload = raw
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .join('\n');
        if (!payload) return;
        if (payload === '[DONE]') {
          event.sender.send('proxy:stream:event', { id: opts.id, type: 'done' });
          return;
        }
        try {
          const frame = JSON.parse(payload);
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
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        // SSE 权威换行是 CRLF；统一成 LF 再按空行切帧
        if (buf.includes('\r\n')) buf = buf.replace(/\r\n/g, '\n');
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          emitFrame(buf.slice(0, idx));
          buf = buf.slice(idx + 2);
        }
      }
      if (buf.trim()) emitFrame(buf.trim());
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

  // 渲染端没法自己判断「目录到底开没开」：window.open 被 setWindowOpenHandler 一律 deny，
  // 返回值永远是 null。这里直接让系统文件管理器打开，并把真实结果回给渲染端——
  // 成功 true，打不开 / 抛错 false。
  ipcMain.handle('shell:open-path', async (_e, target: unknown) => {
    if (typeof target !== 'string' || !target.trim()) return false;
    try {
      // shell.openPath 成功时返回空串，失败时返回一句错误信息（不 reject）。
      const error = await shell.openPath(target);
      return error === '';
    } catch (e) {
      console.error('打开目录失败', target, e);
      return false;
    }
  });

  // 渲染端解析出主题（light/dark）后上报：窗口底色与标题栏覆盖层一起换，
  // 深色主题下不再留白底外框，缩放/切换时也不闪白。
  ipcMain.on('theme:native', (_e, theme: unknown) => {
    if (theme !== 'light' && theme !== 'dark') return;
    const target = mainWindow;
    if (!target || target.isDestroyed()) return;
    const palette = NATIVE_THEME[theme];
    target.setBackgroundColor(palette.background);
    target.setTitleBarOverlay({ color: palette.overlay, symbolColor: palette.symbolColor });
  });

  createWindow();
  createTray();
  watchFocusRequest();

  app.on('activate', () => {
    if (mainWindow && !mainWindow.isDestroyed()) showMainWindow();
    else createWindow();
  });
});

// 任何真正的退出（托盘「彻底关闭」、系统 Cmd+Q/关机）都先停代理，再退管理端。
app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  void quitFully();
});

app.on('will-quit', () => {
  tray?.destroy();
  tray = null;
});

app.on('window-all-closed', () => {
  // 普通关窗已被拦截并隐藏；只有彻底退出流程才真的走到这里。
  if (quitting && process.platform !== 'darwin') app.quit();
});
