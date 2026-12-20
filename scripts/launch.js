import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const adminOnly = args.includes('--admin-only');
const withAdmin = !args.includes('--no-admin');
const withMock = args.includes('--with-mock');
const stopping = args.includes('--stop');

const dataDir = process.env.INTELLIGENT_PROXY_DATA ? path.resolve(process.env.INTELLIGENT_PROXY_DATA) : path.join(root, 'data');
const runDir = path.join(dataDir, 'run');
const logDir = path.join(root, 'logs');
const pidFile = path.join(runDir, 'pids.json');
const configFile = process.env.SECRETARY_CONFIG_FILE ? path.resolve(process.env.SECRETARY_CONFIG_FILE) : path.join(root, 'server', 'config.json');
function readProxyPort() {
  try {
    const port = Number(JSON.parse(fs.readFileSync(configFile, 'utf8'))?.port);
    if (Number.isInteger(port) && port > 0) return port;
  } catch {
    // 配置不存在或无效时沿用默认端口
  }
  return 18787;
}
const proxyPort = readProxyPort();
fs.mkdirSync(runDir, { recursive: true });
fs.mkdirSync(logDir, { recursive: true });

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = (val) => {
      socket.destroy();
      resolve(val);
    };
    socket.setTimeout(800);
    socket.on('connect', () => done(true));
    socket.on('timeout', () => done(false));
    socket.on('error', () => done(false));
  });
}

/** 端口开放不等于代理在跑：请求 /v1/health 确认是秘书阁代理（返回 ok + uptime）才算已在运行。 */
function proxyHealthy(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/v1/health', timeout: 900 }, (res) => {
      let raw = '';
      res.on('data', (c) => {
        if (raw.length < 2000) raw += c;
      });
      res.on('end', () => {
        try {
          const j = JSON.parse(raw);
          resolve(res.statusCode === 200 && Boolean(j) && j.ok === true && typeof j.uptime === 'number');
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

function loadPids() {
  try {
    return JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  } catch {
    return {};
  }
}

function savePids(pids) {
  fs.writeFileSync(pidFile, JSON.stringify(pids, null, 2));
}

function startService(name, argv) {
  const out = fs.openSync(path.join(logDir, `${name}.log`), 'a');
  const child = spawn(process.execPath, argv, {
    cwd: root,
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  child.unref();
  const pids = loadPids();
  pids[name] = child.pid;
  savePids(pids);
  console.log(`已启动 ${name}（pid ${child.pid}，日志 logs/${name}.log）`);
  return child;
}

function startAdmin() {
  const electronDir = path.join(root, 'desktop', 'node_modules', 'electron');
  if (!fs.existsSync(electronDir)) {
    console.log('首次使用：安装管理端依赖（使用 npmmirror 镜像）…');
    spawnSync('cmd.exe', ['/c', 'npm install --no-audit --no-fund --registry=https://registry.npmmirror.com'], {
      cwd: path.join(root, 'desktop'),
      stdio: 'inherit',
      env: { ...process.env, ELECTRON_MIRROR: 'https://npmmirror.com/mirrors/electron/' },
    });
  }
  const out = fs.openSync(path.join(logDir, 'admin.log'), 'a');
  // dev：与根 package.json#app 同一启动口径（`start` = electron-vite preview，需要先 build；start-all 从不 build）
  // 直接 node electron-vite，避免多一层 cmd/npm 控制台窗口；输出仍写 logs/admin.log。
  const electronVite = path.join(root, 'desktop', 'node_modules', 'electron-vite', 'bin', 'electron-vite.js');
  const child = fs.existsSync(electronVite)
    ? spawn(process.execPath, [electronVite, 'dev'], {
        cwd: path.join(root, 'desktop'),
        detached: true,
        stdio: ['ignore', out, out],
        windowsHide: true,
      })
    : spawn('cmd.exe', ['/c', 'npm --prefix desktop run dev'], {
        cwd: root,
        detached: true,
        stdio: ['ignore', out, out],
        windowsHide: true,
      });
  child.unref();
  const pids = loadPids();
  pids.admin = child.pid;
  savePids(pids);
  console.log(`已启动管理端（pid ${child.pid}，日志 logs/admin.log）`);
}

function stopAll() {
  const pids = loadPids();
  let stopped = 0;
  for (const [name, pid] of Object.entries(pids)) {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      console.log(`已停止 ${name} (pid ${pid})`);
      stopped += 1;
    } catch {
      // ignore
    }
  }
  savePids({});
  if (!stopped) console.log('没有记录到正在运行的服务。');
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function commandLineOf(pid) {
  try {
    if (process.platform === 'win32') {
      const r = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
        { encoding: 'utf8', timeout: 4000 },
      );
      return String(r.stdout || '');
    }
    const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3000 });
    return String(r.stdout || '');
  } catch {
    return '';
  }
}

/** pids.json 可能过期：只把确实是 electron-vite / desktop 管理端进程的 PID 当作已在运行。 */
function isAdminProcess(pid) {
  const cmd = commandLineOf(pid);
  return /electron-vite|electron\.exe|desktop[\\/].*electron|npm.*desktop/i.test(cmd);
}

async function maybeStart(name, port, argv, label) {
  if (port && (await portOpen(port))) {
    if (name === 'proxy' && !(await proxyHealthy(port))) {
      console.log(
        `[代理] 端口 ${port} 已被其他程序占用（不是秘书阁代理）：请关闭占用端口的程序，或修改 ${path.relative(root, configFile) || 'server/config.json'} 里的 port 后重试。`,
      );
      return;
    }
    console.log(`${label}已在运行 (${port})，跳过`);
    return;
  }
  const pids = loadPids();
  if (isAlive(pids[name])) {
    console.log(`${label}进程存活 (pid ${pids[name]})，跳过`);
    return;
  }
  startService(name, argv);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (stopping) {
    stopAll();
    return;
  }

  if (!adminOnly) {
    await maybeStart('proxy', proxyPort, ['server/src/server.js'], '代理');
    if (withMock) {
      await maybeStart('mock-upstream', 19901, ['scripts/mock-upstream.js'], 'mock 上游');
      await sleep(1200);
      await maybeStart('mock-end-desktop', 0, ['scripts/mock-end.js', '--end', 'desktop'], 'desktop 模拟端');
    }
  }

  if (withAdmin) {
    const pids = loadPids();
    if (isAlive(pids.admin) && isAdminProcess(pids.admin)) {
      // 管理端可能已折叠在托盘：写一个“显示窗口”请求，由 Electron 主进程监听并唤出。
      const focusFile = path.join(runDir, 'focus.request');
      try {
        fs.writeFileSync(focusFile, String(Date.now()));
        console.log('管理端已在运行，已请求显示窗口');
      } catch {
        console.log('管理端进程存活，跳过');
      }
    } else {
      startAdmin();
    }
  }

  console.log('');
  console.log('启动完成。停止服务请运行 stop-all.bat（或 node scripts/launch.js --stop）。');
  console.log(`代理地址 http://127.0.0.1:${proxyPort}（以 ${path.relative(root, configFile)} 为准）；日志在 logs/ 目录。`);
}

main().catch((e) => {
  console.error('启动失败:', e.message);
  process.exit(1);
});
