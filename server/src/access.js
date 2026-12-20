import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, DATA_DIR, getConfig, updateConfig } from './config.js';
import { atomicWrite, createLogger, readFileIfExists } from './util.js';

const log = createLogger('access');

const TOOLS_DIR = path.join(REPO_ROOT, 'tools');
const TSNET_EXE = path.join(TOOLS_DIR, 'secretary-pavilion-tsnet.exe');
const TSNET_DIR = path.join(DATA_DIR, 'tsnet');
const TSNET_FORWARDS_FILE = path.join(TSNET_DIR, 'forwards.json');
const CLOUDFLARED_EXE = path.join(TOOLS_DIR, 'cloudflared.exe');
const ACCESS_FILE = path.join(DATA_DIR, 'access.json');
const CLOUDFLARED_FILE = 'cloudflared-windows-amd64.exe';
const CLOUDFLARED_URLS = [
  `https://github.com/cloudflare/cloudflared/releases/latest/download/${CLOUDFLARED_FILE}`,
  `https://ghfast.top/https://github.com/cloudflare/cloudflared/releases/latest/download/${CLOUDFLARED_FILE}`,
  `https://gh-proxy.com/https://github.com/cloudflare/cloudflared/releases/latest/download/${CLOUDFLARED_FILE}`,
];

const tsnet = {
  proc: null,
  buildState: 'idle', // idle | building | error
  buildError: '',
  state: 'disabled', // disabled | starting | auth_required | ready | error
  ip: '',
  dnsName: '',
  authUrl: '',
  error: '',
  logs: [],
};

const cloudflare = {
  proc: null,
  downloading: false,
  downloadError: '',
  state: 'stopped', // stopped | starting | running | error
  mode: 'quick',
  url: '',
  error: '',
  logs: [],
};

function pushLog(arr, line) {
  for (const raw of String(line).split(/\r?\n/)) {
    const l = raw.trimEnd();
    if (!l) continue;
    arr.push(l);
    if (arr.length > 40) arr.shift();
  }
}

function killTree(proc) {
  if (!proc?.pid) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    else proc.kill('SIGKILL');
  } catch {
    // ignore
  }
}

export async function loadAccessState() {
  const text = await readFileIfExists(ACCESS_FILE);
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function saveAccessState(patch) {
  const cur = await loadAccessState();
  await atomicWrite(ACCESS_FILE, JSON.stringify({ ...cur, ...patch }, null, 2));
}

export function requireToken() {
  if (!getConfig().authToken) {
    const err = new Error('远程访问必须先设置访问口令');
    err.code = 'NEED_TOKEN';
    throw err;
  }
}

export async function generateToken() {
  const crypto = await import('node:crypto');
  const token = `sp_${crypto.randomBytes(12).toString('hex')}`;
  await updateConfig({ authToken: token });
  return token;
}

// ---------- Tailscale（内置 tsnet） ----------

export function ensureHelperBuild() {
  if (fs.existsSync(TSNET_EXE)) return { built: true };
  if (tsnet.buildState === 'building') return { built: false, building: true };
  tsnet.buildState = 'building';
  tsnet.buildError = '';
  const proc = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-tsnet.js')], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  proc.stdout.on('data', (d) => pushLog(tsnet.logs, d.toString()));
  proc.stderr.on('data', (d) => pushLog(tsnet.logs, d.toString()));
  proc.on('exit', (code) => {
    if (fs.existsSync(TSNET_EXE)) {
      tsnet.buildState = 'idle';
      log.info('tsnet 助手编译完成');
    } else {
      tsnet.buildState = 'error';
      tsnet.buildError = `编译失败（退出码 ${code}）`;
      log.warn(tsnet.buildError);
    }
  });
  return { built: false, building: true };
}

/** 把配置里带 tailnet 信息的 MCP 手写成电脑侧 tsnet 助手的本地转发表（本机口 -> 对端 tailnet 主机:端口）。 */
export async function syncTsnetForwards() {
  const cfg = getConfig();
  const list = Array.isArray(cfg.mcpHands) ? cfg.mcpHands : [];
  const forwards = [];
  for (const h of list) {
    if (!h || typeof h !== 'object' || h.enabled === false) continue;
    const host = String(h.tailnetHost || '').trim();
    const port = Number(h.tailnetPort);
    const localPort = Number(h.forwardPort);
    if (!host || !Number.isInteger(port) || port < 1 || !Number.isInteger(localPort) || localPort < 1024) continue;
    forwards.push({ listen: `127.0.0.1:${localPort}`, target: `${host}:${port}` });
  }
  fs.mkdirSync(TSNET_DIR, { recursive: true });
  await atomicWrite(TSNET_FORWARDS_FILE, `${JSON.stringify(forwards, null, 2)}\n`);
  return forwards;
}

export async function enableTsnet({ authKey } = {}) {
  requireToken();
  if (!fs.existsSync(TSNET_EXE)) {
    ensureHelperBuild();
    return { ok: false, pendingBuild: true, state: 'building' };
  }
  await disableTsnet({ silent: true });
  fs.mkdirSync(TSNET_DIR, { recursive: true });
  await syncTsnetForwards().catch(() => {});
  tsnet.state = 'starting';
  tsnet.error = '';
  tsnet.authUrl = '';
  tsnet.ip = '';
  tsnet.dnsName = '';
  tsnet.logs = [];

  const proc = spawn(TSNET_EXE, [], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TSNET_DIR,
      TSNET_TARGET: `127.0.0.1:${getConfig().port}`,
      TSNET_PORT: String(getConfig().port),
      TSNET_FORWARDS_FILE,
      ...(authKey ? { TS_AUTHKEY: authKey } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  tsnet.proc = proc;

  proc.stdout.on('data', (d) => {
    for (const line of d.toString().split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (line.startsWith('AUTH_URL:')) {
        tsnet.authUrl = line.slice('AUTH_URL:'.length).trim();
        tsnet.state = 'auth_required';
        log.info('需要 Tailscale 登录授权');
      } else if (line.startsWith('READY:')) {
        try {
          const info = JSON.parse(line.slice('READY:'.length));
          tsnet.ip = info.ip || '';
          tsnet.dnsName = info.dnsName || '';
          tsnet.state = 'ready';
          log.info(`tsnet 就绪：${tsnet.ip}`);
        } catch {
          // ignore
        }
      } else if (line.startsWith('ERROR:')) {
        tsnet.error = line.slice('ERROR:'.length);
        tsnet.state = 'error';
      } else {
        pushLog(tsnet.logs, line);
      }
    }
  });
  proc.stderr.on('data', (d) => pushLog(tsnet.logs, d.toString()));
  proc.on('exit', (code) => {
    tsnet.proc = null;
    if (tsnet.state !== 'disabled') {
      tsnet.state = 'error';
      tsnet.error = tsnet.error || `助手进程退出（退出码 ${code}）`;
      log.warn(tsnet.error);
    }
  });

  await saveAccessState({ tsnetEnabled: true });
  return { ok: true, state: tsnet.state };
}

export async function disableTsnet({ silent } = {}) {
  const had = Boolean(tsnet.proc);
  killTree(tsnet.proc);
  tsnet.proc = null;
  tsnet.state = 'disabled';
  tsnet.authUrl = '';
  if (!silent) await saveAccessState({ tsnetEnabled: false });
  return { ok: true, wasRunning: had };
}

// ---------- Cloudflare Tunnel ----------

export async function ensureCloudflared() {
  if (fs.existsSync(CLOUDFLARED_EXE) && fs.statSync(CLOUDFLARED_EXE).size > 20 * 1024 * 1024) {
    return { installed: true };
  }
  if (cloudflare.downloading) return { installed: false, downloading: true };
  cloudflare.downloading = true;
  cloudflare.downloadError = '';
  (async () => {
    let lastErr = null;
    for (const url of CLOUDFLARED_URLS) {
      try {
        log.info(`下载 cloudflared：${url.split('/').slice(0, 3).join('/')}…`);
        const res = await fetch(url, { redirect: 'follow' });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        fs.mkdirSync(TOOLS_DIR, { recursive: true });
        const tmp = CLOUDFLARED_EXE + '.part';
        const file = fs.createWriteStream(tmp);
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          file.write(Buffer.from(value));
        }
        await new Promise((r) => file.end(r));
        if (fs.statSync(tmp).size < 20 * 1024 * 1024) throw new Error('文件大小异常');
        fs.renameSync(tmp, CLOUDFLARED_EXE);
        log.info('cloudflared 下载完成');
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        try {
          fs.rmSync(CLOUDFLARED_EXE + '.part', { force: true });
        } catch {
          // ignore
        }
        log.warn(`镜像失败：${e.message}`);
      }
    }
    if (lastErr) {
      cloudflare.downloadError = `下载失败：${lastErr.message}（可稍后重试，或手动放置 cloudflared.exe 到 tools/）`;
      log.warn(cloudflare.downloadError);
    }
    cloudflare.downloading = false;
  })();
  return { installed: false, downloading: true };
}

export async function startTunnel({ mode = 'quick', token } = {}) {
  requireToken();
  if (!fs.existsSync(CLOUDFLARED_EXE)) {
    ensureCloudflared();
    return { ok: false, pendingDownload: true };
  }
  await stopTunnel({ silent: true });
  const args =
    mode === 'named' && token
      ? ['tunnel', 'run', '--token', token]
      : ['tunnel', '--url', `http://127.0.0.1:${getConfig().port}`, '--no-autoupdate'];
  cloudflare.state = 'starting';
  cloudflare.error = '';
  cloudflare.url = '';
  cloudflare.mode = mode;
  cloudflare.logs = [];

  const proc = spawn(CLOUDFLARED_EXE, args, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  cloudflare.proc = proc;

  const onData = (d) => {
    const text = d.toString();
    pushLog(cloudflare.logs, text);
    const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
    if (m && !cloudflare.url) {
      cloudflare.url = m[0];
      log.info('Quick Tunnel 地址已分配:', cloudflare.url);
    }
    // 只有真正注册到边沿才算运行中（Quick 与命名隧道一致）
    if (/Registered tunnel connection|Connection [0-9a-f-]+ registered/i.test(text)) {
      if (cloudflare.state !== 'running') log.info('cloudflared 已注册到 Cloudflare 边沿');
      cloudflare.state = 'running';
    }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('exit', (code) => {
    cloudflare.proc = null;
    if (cloudflare.state !== 'stopped') {
      cloudflare.state = 'error';
      const lastLog = cloudflare.logs.filter((l) => /ERR|error|invalid|Invalid|failed/.test(l)).slice(-1)[0];
      cloudflare.error =
        cloudflare.error || (lastLog ? lastLog.slice(0, 200) : `cloudflared 退出（退出码 ${code}）`);
    }
  });

  await saveAccessState({
    cloudflaredMode: mode,
    ...(mode === 'named' && token ? { namedToken: token } : {}),
  });

  // 等待 URL 或失败（最多 30s）
  const started = Date.now();
  while (Date.now() - started < 30000) {
    if (cloudflare.state === 'running' || cloudflare.state === 'error') break;
    await new Promise((r) => setTimeout(r, 300));
  }
  return { ok: cloudflare.state === 'running', state: cloudflare.state, url: cloudflare.url, error: cloudflare.error };
}

export async function stopTunnel({ silent } = {}) {
  const had = Boolean(cloudflare.proc);
  killTree(cloudflare.proc);
  cloudflare.proc = null;
  cloudflare.state = 'stopped';
  cloudflare.url = '';
  // 手动停止时清掉上次保存的隧道模式/Token（静默停止只用于重启前清理，不抹保存状态）
  if (!silent) await saveAccessState({ cloudflaredMode: undefined, namedToken: undefined });
  return { ok: true, wasRunning: had };
}

// ---------- 状态 ----------

export async function accessStatus() {
  const tsRemote = tsnet.ip ? `http://${tsnet.ip}:${getConfig().port}` : '';
  return {
    tokenSet: Boolean(getConfig().authToken),
    tailscale: {
      helperBuilt: fs.existsSync(TSNET_EXE),
      helperBuilding: tsnet.buildState === 'building',
      buildError: tsnet.buildError,
      state: tsnet.state,
      running: Boolean(tsnet.proc),
      ip: tsnet.ip,
      dnsName: tsnet.dnsName,
      authUrl: tsnet.authUrl,
      remoteUrl: tsRemote,
      chatEndpoint: tsRemote ? `${tsRemote}/v1/chat/completions` : '',
      error: tsnet.error,
      logs: tsnet.logs.slice(-12),
    },
    cloudflared: {
      installed: fs.existsSync(CLOUDFLARED_EXE),
      downloading: cloudflare.downloading,
      downloadError: cloudflare.downloadError,
      state: cloudflare.state,
      running: Boolean(cloudflare.proc),
      mode: cloudflare.mode,
      url: cloudflare.url,
      chatEndpoint: cloudflare.url ? `${cloudflare.url}/v1/chat/completions` : '',
      error: cloudflare.error,
      logs: cloudflare.logs.slice(-12),
    },
  };
}

export function accessHostInfo() {
  let cloudflareHost = '';
  if (cloudflare.state === 'running' && cloudflare.url) {
    try {
      cloudflareHost = new URL(cloudflare.url).hostname;
    } catch {
      cloudflareHost = '';
    }
  }
  return {
    tsnetActive: tsnet.state === 'ready' || Boolean(tsnet.ip || tsnet.dnsName),
    tsnetIp: tsnet.ip || '',
    tsnetDns: tsnet.dnsName || '',
    cloudflareHost,
  };
}

export async function resumeAccessOnBoot() {
  const saved = await loadAccessState();
  if (saved.tsnetEnabled && fs.existsSync(TSNET_EXE)) {
    try {
      await enableTsnet({});
      log.info('已按上次状态恢复内置 Tailscale');
    } catch (e) {
      log.warn('恢复内置 Tailscale 失败:', e.message);
    }
  }
  if (saved.cloudflaredMode === 'named' && saved.namedToken && fs.existsSync(CLOUDFLARED_EXE)) {
    try {
      const r = await startTunnel({ mode: 'named', token: saved.namedToken });
      if (r?.ok) log.info('已按上次状态恢复 Cloudflare 命名隧道');
      else log.warn('恢复 Cloudflare 命名隧道未成功:', r?.error || r?.state || '未知原因');
    } catch (e) {
      log.warn('恢复 Cloudflare 命名隧道失败:', e.message);
    }
  }
}
