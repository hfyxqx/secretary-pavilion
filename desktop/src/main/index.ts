import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, shell, Tray } from 'electron';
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
// 标题栏覆盖层透明：顶栏状态信息直接画在标题栏这一行（与窗口按钮同级）；
// 拖拽由 CSS 的 -webkit-app-region 顶栏/左侧顶部区域负责。
const NATIVE_THEME = {
  light: { background: '#e7e9ed', overlay: '#00000000', symbolColor: '#3f4652' },
  dark: { background: '#0f141b', overlay: '#00000000', symbolColor: '#e6eaf2' },
} as const;

// 当前创建的窗口（createWindow 里赋值 / closed 时清空），主题 IPC 按它应用。
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let trayBalloonShown = false;
let quitting = false;
let restarting = false;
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

/** 与 server/src/config.js 同口径：数据目录 / 配置文件可通过环境变量覆盖。 */
function dataDir(): string {
  const env = String(process.env.INTELLIGENT_PROXY_DATA || '').trim();
  return env ? path.resolve(env) : path.join(repoRoot(), 'data');
}

function configFile(): string {
  const env = String(process.env.SECRETARY_CONFIG_FILE || '').trim();
  return env ? path.resolve(env) : path.join(repoRoot(), 'server', 'config.json');
}

function readProxyConfig(): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function pidsFile(): string {
  return path.join(dataDir(), 'run', 'pids.json');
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
  const port = Number(readProxyConfig()?.port);
  return Number.isInteger(port) && port > 0 ? port : 18787;
}

function localToken(): string {
  const token = readProxyConfig()?.authToken;
  return typeof token === 'string' ? token : '';
}

/** 给渲染端用的本机代理默认连接信息（地址/口令/路径都随安装位置与配置走）。 */
function localProxyConfig(): { baseUrl: string; token: string; port: number; configFile: string; dataDir: string } {
  const port = proxyPort();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token: localToken(),
    port,
    configFile: configFile(),
    dataDir: dataDir(),
  };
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
    console.warn(`[lifecycle] 未找到由管理端可停止的代理进程（pids.json / 端口 ${proxyPort()} 均未匹配）`);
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function nodeBin(): string {
  return process.platform === 'win32' ? 'node.exe' : 'node';
}

function startProxyDetached(): number | null {
  const root = repoRoot();
  const logPath = path.join(root, 'logs', 'proxy.log');
  let out: number;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    out = fs.openSync(logPath, 'a');
  } catch (e) {
    console.warn('[lifecycle] 打开代理日志失败:', e);
    return null;
  }
  try {
    const child = spawn(nodeBin(), ['server/src/server.js'], {
      cwd: root,
      detached: true,
      stdio: ['ignore', out, out],
      windowsHide: true,
    });
    child.unref();
    if (!child.pid) return null;
    const pids = readPids();
    pids.proxy = child.pid;
    savePids(pids);
    console.log(`[lifecycle] 已启动代理进程 ${child.pid}`);
    return child.pid;
  } catch (e) {
    console.warn('[lifecycle] 启动代理失败:', e);
    return null;
  } finally {
    try {
      fs.closeSync(out);
    } catch {
      // ignore
    }
  }
}

async function waitPortFree(port: number, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidFromPort()) return true;
    await sleep(150);
  }
  return !pidFromPort();
}

async function waitProxyHealthy(port: number, timeoutMs = 15000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        const j = (await res.json().catch(() => null)) as { ok?: boolean; uptime?: number } | null;
        if (j?.ok === true && typeof j.uptime === 'number') return true;
      }
    } catch {
      // 还没起来，继续等
    }
    await sleep(300);
  }
  return false;
}

function notify(title: string, content: string): void {
  if (tray && process.platform === 'win32') tray.displayBalloon({ title, content });
}

async function restartProxy(): Promise<void> {
  if (restarting) return;
  restarting = true;
  try {
    console.log('[lifecycle] 托盘操作：重启代理');
    stopProxy();
    await waitPortFree(proxyPort());
    const pid = startProxyDetached();
    if (!pid) {
      notify('重启代理失败', '未能启动代理进程，请查看 logs/proxy.log');
      return;
    }
    const ok = await waitProxyHealthy(proxyPort());
    if (ok) {
      console.log(`[lifecycle] 代理已重启 (pid ${pid})`);
      notify('代理已重启', '秘书阁代理已重新启动');
    } else {
      console.warn(`[lifecycle] 代理已启动但未就绪 (pid ${pid})`);
      notify('重启代理失败', '代理进程已启动但未就绪，请查看 logs/proxy.log');
    }
  } finally {
    restarting = false;
  }
}

/** 脱离当前 Electron 进程运行启动器：等旧管理端/代理退出并释放端口后，重新拉起代理与管理端。 */
function spawnRelauncher(): boolean {
  const root = repoRoot();
  const oldAdmin = readPids().admin;
  const oldPids = [process.pid, oldAdmin].filter((n): n is number => Number.isInteger(n) && n > 0);
  const helper = `
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const repo = ${JSON.stringify(root)};
const oldPids = ${JSON.stringify(oldPids)};
const port = ${proxyPort()};
const nodeBin = ${JSON.stringify(nodeBin())};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const portFree = () => new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port });
  const done = (v) => { s.destroy(); resolve(v); };
  s.setTimeout(400, () => done(false));
  s.on('connect', () => done(false));
  s.on('error', () => done(true));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const start = Date.now();
  while (Date.now() - start < 20000) {
    if (oldPids.every((p) => !alive(p)) && await portFree()) break;
    await sleep(250);
  }
  await sleep(300);
  const child = spawn(nodeBin, [path.join(repo, 'scripts', 'launch.js')], {
    cwd: repo,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
})().catch(() => process.exit(1));
`;
  try {
    const child = spawn(nodeBin(), ['-e', helper], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch (e) {
    console.warn('[lifecycle] 启动整体重启助手失败:', e);
    return false;
  }
}

async function restartEverything(): Promise<void> {
  if (quitting) return;
  console.log('[lifecycle] 托盘操作：整体重启');
  if (process.env.ELECTRON_RENDERER_URL) {
    // 开发模式由 electron-vite dev 托管管理端：Electron 退出时它也会退出，需由外部助手重新跑 launch.js
    if (!spawnRelauncher()) {
      notify('整体重启失败', '未能启动重启助手，请查看 logs 目录');
      return;
    }
    await quitFully();
    return;
  }
  // 打包/独立运行：先重启代理，再让 Electron 拉起自身新实例
  stopProxy();
  await waitPortFree(proxyPort());
  startProxyDetached();
  app.relaunch();
  app.exit(0);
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
  const file = path.join(dataDir(), 'run', 'focus.request');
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
  const image = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL).resize({ width: 32, height: 32 });
  tray = new Tray(image);
  tray.setToolTip('秘书阁 · 管理端（关闭窗口后驻留托盘）');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开管理端', click: () => showMainWindow() },
      { label: '仅关闭窗口', click: () => hideMainWindow() },
      { type: 'separator' },
      { label: '重启代理', click: () => void restartProxy() },
      { label: '整体重启', click: () => void restartEverything() },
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

/** 只信任主窗口主框架（打包后的 file:// 页面或开发服务器）发来的 IPC，拒绝被注入的子框架/未知来源。 */
function trustedSender(event: { senderFrame?: { url?: string } | null }): boolean {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return false;
  try {
    const frame = event?.senderFrame;
    if (!frame || frame !== win.webContents.mainFrame) return false;
    const url = String(frame.url || '');
    const devUrl = process.env.ELECTRON_RENDERER_URL || '';
    if (devUrl && url.startsWith(devUrl)) return true;
    return /^file:\/\//i.test(url);
  } catch {
    return false;
  }
}

function insideRoot(target: string, root: string): boolean {
  const a = process.platform === 'win32' ? target.toLowerCase() : target;
  const b = process.platform === 'win32' ? root.toLowerCase() : root;
  return a === b || a.startsWith(b + path.sep);
}

/** 允许系统打开的范围：数据目录、仓库根、配置里的意识根/知识库根（都在其中的目录或文档类文件）。 */
function allowedOpenRoots(): string[] {
  const roots = new Set<string>([path.resolve(dataDir()), path.resolve(repoRoot())]);
  const cfg = readProxyConfig();
  const c = cfg?.consciousness && typeof cfg.consciousness === 'object' ? (cfg.consciousness as Record<string, unknown>) : {};
  for (const key of ['root', 'vault']) {
    const v = c[key];
    if (typeof v === 'string' && v.trim()) {
      roots.add(path.isAbsolute(v) ? path.resolve(v) : path.resolve(repoRoot(), v));
    }
  }
  return [...roots];
}

function resolveOpenablePath(target: string): string {
  try {
    const real = fs.realpathSync(target);
    const st = fs.statSync(real);
    if (!allowedOpenRoots().some((r) => insideRoot(real, r))) return '';
    if (st.isDirectory()) return real;
    if (st.isFile() && /\.(html?|xhtml|docx?|rtf|wps|pdf|txt|md|markdown)$/i.test(real)) return real;
    return '';
  } catch {
    return '';
  }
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
    icon: nativeImage.createFromDataURL(TRAY_ICON_DATA_URL),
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
  ipcMain.handle('proxy:local-token', (e) => (trustedSender(e) ? localToken() : ''));
  // 渲染端首次启动的默认连接信息：按实际安装位置找 server/config.json，取其端口与口令
  ipcMain.on('proxy:local-config', (e) => {
    e.returnValue = trustedSender(e) ? localProxyConfig() : null;
  });

  ipcMain.handle('app:version', (e) => (trustedSender(e) ? app.getVersion() : ''));

  ipcMain.handle('proxy:request', async (e, opts: RequestOptions) => {
    if (!trustedSender(e)) return { ok: false, status: 0, error: '请求来源不可信' };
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
    if (!trustedSender(event)) return { ok: false, error: '请求来源不可信' };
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

  ipcMain.handle('proxy:stream:stop', (e, id: string) => {
    if (!trustedSender(e)) return false;
    streamControllers.get(id)?.abort();
    streamControllers.delete(id);
    return true;
  });

  // 管理端打包文件下载走主进程（渲染层不再直接 fetch 本机代理，服务端才能收紧 CORS）：
  // 只允许固定的两个管理端下载路径，其余一律拒绝。
  ipcMain.handle('proxy:download', async (e, opts: { baseUrl?: string; token?: string; path?: string }) => {
    if (!trustedSender(e)) return { ok: false, error: '请求来源不可信' };
    const p = String(opts?.path || '');
    if (!/^\/v1\/admin\/mcp-hands\/(?:bundle|helper-bundle)(?:\?|$)/.test(p)) {
      return { ok: false, error: '不允许下载该路径' };
    }
    try {
      const base = normalizeBase(String(opts?.baseUrl || ''));
      const res = await fetch(`${base}${p}`, {
        headers: authHeaders(opts?.token),
        signal: AbortSignal.timeout(120000),
      });
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      const data = Buffer.from(await res.arrayBuffer());
      const cd = String(res.headers.get('content-disposition') || '');
      const m = /filename="([^"]+)"/i.exec(cd);
      return { ok: true, status: res.status, filename: m ? m[1] : 'download.zip', data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // 三书架批量导出（原格式）：先弹文件夹选择框，再向代理请求所选文件列表并逐个按原文件名写入
  ipcMain.handle(
    'export:save-files',
    async (e, opts: { baseUrl?: string; token?: string; path?: string; body?: unknown }) => {
      if (!trustedSender(e)) return { ok: false, error: '请求来源不可信' };
      const p = String(opts?.path || '');
      if (!/^\/v1\/admin\/(?:skills\/export|consciousness\/kb\/(?:html|word)\/export)(?:\?|$)/.test(p)) {
        return { ok: false, error: '不允许导出的路径' };
      }
      try {
        const options = {
          title: '导出到文件夹',
          properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
        };
        const win = mainWindow;
        const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        if (picked.canceled || !picked.filePaths?.length) return { ok: false, canceled: true };
        const dir = picked.filePaths[0];
        const base = normalizeBase(String(opts?.baseUrl || ''));
        const res = await fetch(`${base}${p}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders(opts?.token) },
          body: JSON.stringify(opts?.body ?? {}),
          signal: AbortSignal.timeout(300000),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          return { ok: false, status: res.status, error: `HTTP ${res.status} ${text.slice(0, 200)}` };
        }
        const json = (await res.json().catch(() => null)) as {
          files?: Array<{ path?: string; dataBase64?: string }>;
          error?: { message?: string } | string;
        } | null;
        const files = Array.isArray(json?.files) ? json.files : [];
        if (!files.length) {
          const msg = typeof json?.error === 'string' ? json.error : json?.error?.message || '没有可导出的文件';
          return { ok: false, error: msg };
        }
        const saved: Array<{ path: string; savedAs: string; bytes: number }> = [];
        const failed: Array<{ path: string; error: string }> = [];
        for (const f of files) {
          try {
            const rel = String(f?.path || '').replace(/\\/g, '/');
            if (
              !rel ||
              rel.startsWith('/') ||
              /^[A-Za-z]:/.test(rel) ||
              rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')
            ) {
              throw new Error('文件名非法');
            }
            const data = Buffer.from(String(f?.dataBase64 || ''), 'base64');
            let target = path.join(dir, ...rel.split('/'));
            if (target !== dir && !target.startsWith(dir + path.sep)) throw new Error('路径越界');
            fs.mkdirSync(path.dirname(target), { recursive: true });
            if (fs.existsSync(target)) {
              const ext = path.extname(target);
              const stem = target.slice(0, target.length - ext.length);
              let n = 2;
              while (fs.existsSync(`${stem} (${n})${ext}`)) n += 1;
              target = `${stem} (${n})${ext}`;
            }
            fs.writeFileSync(target, data);
            saved.push({ path: rel, savedAs: path.relative(dir, target), bytes: data.length });
          } catch (err) {
            failed.push({ path: String(f?.path || ''), error: err instanceof Error ? err.message : String(err) });
          }
        }
        return { ok: saved.length > 0, folder: dir, count: saved.length, saved, failed };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  // 渲染端没法自己判断「目录到底开没开」：window.open 被 setWindowOpenHandler 一律 deny，
  // 返回值永远是 null。这里直接让系统文件管理器打开，并把真实结果回给渲染端——
  // 成功 true，打不开 / 抛错 false。
  ipcMain.handle('shell:open-path', async (e, target: unknown) => {
    if (!trustedSender(e)) return false;
    if (typeof target !== 'string' || !target.trim()) return false;
    const safePath = resolveOpenablePath(target);
    if (!safePath) return false;
    try {
      // shell.openPath 成功时返回空串，失败时返回一句错误信息（不 reject）。
      const error = await shell.openPath(safePath);
      return error === '';
    } catch (err) {
      console.error('打开目录失败', target, err);
      return false;
    }
  });

  // 渲染端解析出主题（light/dark）后上报：窗口底色与标题栏覆盖层一起换，
  // 深色主题下不再留白底外框，缩放/切换时也不闪白。
  ipcMain.on('theme:native', (e, theme: unknown) => {
    if (!trustedSender(e)) return;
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
