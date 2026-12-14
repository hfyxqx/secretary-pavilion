import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const adminOnly = args.includes('--admin-only');
const withAdmin = !args.includes('--no-admin');
const withMock = args.includes('--with-mock');
const stopping = args.includes('--stop');

const runDir = path.join(root, 'data', 'run');
const logDir = path.join(root, 'logs');
const pidFile = path.join(runDir, 'pids.json');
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
  const child = spawn('cmd.exe', ['/c', 'npm --prefix desktop run dev'], {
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

async function maybeStart(name, port, argv, label) {
  if (port && (await portOpen(port))) {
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
    await maybeStart('proxy', 18787, ['server/src/server.js'], '代理');
    if (withMock) {
      await maybeStart('mock-upstream', 19901, ['scripts/mock-upstream.js'], 'mock 上游');
      await sleep(1200);
      await maybeStart('mock-end-desktop', 0, ['scripts/mock-end.js', '--end', 'desktop'], 'desktop 模拟端');
    }
  }

  if (withAdmin) {
    const pids = loadPids();
    if (isAlive(pids.admin)) console.log('管理端进程存活，跳过');
    else startAdmin();
  }

  console.log('');
  console.log('启动完成。停止服务请运行 stop-all.bat（或 node scripts/launch.js --stop）。');
  console.log('代理地址默认 http://127.0.0.1:18787；日志在 logs/ 目录。');
}

main().catch((e) => {
  console.error('启动失败:', e.message);
  process.exit(1);
});
