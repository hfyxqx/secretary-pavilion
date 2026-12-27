#!/usr/bin/env node
// 秘书阁桥接程序：一个零依赖的最小 MCP server（Streamable HTTP 子集）。
// 装在每只“手”的环境里（Operit 的 proot / Hermes 所在机器），供秘书阁当 MCP client 连接：
// 无对话接收工具调用、读写文件、执行命令、把技能文件装进该 agent 的技能目录。
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promises as fs } from 'node:fs';
import { accessSync, chmodSync, constants as fsConstants, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { exec as execCb, spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import net from 'node:net';

const VERSION = '1.3.4';
const CONFIG_VERSION = 2;
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_EXEC_OUTPUT = 64 * 1024;

function tokenEquals(a, b) {
  const ha = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hb = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** 读取请求体并按真实字节数限流，避免多字节字符绕过按 UTF-16 长度计算的上限。 */
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        const err = new Error('payload too large');
        err.code = 'TOO_LARGE';
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

const DEFAULTS = {
  id: 'hand',
  name: '',
  agent: 'generic',
  host: '0.0.0.0',
  port: 8765,
  token: '',
  skillsDir: '',
  roots: [],
  allowExec: true,
  // 远程助手只保留消息与传文件时置 true：关闭全部 MCP 工具与后续桥接功能，/fs/raw 与隧道继续工作
  remoteOnly: false,
  execTimeoutMs: 60000,
  cwd: '',
  // 自动改写 agent 模型配置的适配器（如 Hermes 的 config.yaml）；空由 agent 类型推断/不支持
  connection: { adapter: '', configPath: '', command: '' },
  // 通用会话同步适配器：端侧 agent 按统一契约自备命令（stdin JSON → stdout JSON），桥接只负责调用
  sessionSync: { adapter: '', command: '', timeoutMs: 15000 },
  // 客户端报出的附件路径若在桥接环境不可直接访问（虚拟路径/应用私有目录），由 agent 在这里填前缀映射：
  // [{ "from": "/client-virtual/prefix/", "to": "/real/local/dir/" }]；保持通用，不在代码里写死任何客户端。
  attachmentPathMap: [],
  // 默认只允许在 roots 与 attachmentPathMap 目标目录内做 /fs/raw 读写与附件读取；显式设 true 才放开任意路径
  allowArbitraryPaths: false,
  // 手机侧内置 tsnet 助手（用户态加入 tailnet，不需要安装 Tailscale App）；默认关闭，由安装引导的压缩包配置启用
  tsnetMobile: {
    enabled: false,
    binary: './tsnet-mobile',
    hostname: '',
    remoteHost: '',
    remotePort: 18787,
    localHost: '127.0.0.1',
    localPort: 18787,
    stateDir: './.tsnet-mobile',
    authKey: '',
  },
};

function expandHome(p) {
  const s = String(p || '');
  if (s === '~') return os.homedir();
  if (/^~[\\/]/.test(s)) return path.join(os.homedir(), s.slice(2));
  return s;
}

function normPath(p) {
  return path.resolve(expandHome(p));
}

function insideRoot(abs, root) {
  const a = process.platform === 'win32' ? abs.toLowerCase() : abs;
  const b = process.platform === 'win32' ? root.toLowerCase() : root;
  return a === b || a.startsWith(b + path.sep);
}

function defaultSkillsDir(agent, baseDir) {
  if (agent === 'operit') return '/sdcard/Download/Operit/skills';
  if (agent === 'hermes') {
    const home = String(process.env.HERMES_HOME || '').trim();
    if (home) return path.join(path.resolve(expandHome(home)), 'skills');
    return path.join(os.homedir(), '.hermes', 'skills');
  }
  // 未适配的客户端：默认技能目录放在桥接配置文件旁边的 skills/，不猜系统与家目录
  return path.join(baseDir || process.cwd(), 'skills');
}

export function resolveConfig(overrides = {}, opts = {}) {
  const cfg = {
    ...DEFAULTS,
    ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined && v !== null)),
  };
  const explicitTsnet = overrides.tsnetMobile && typeof overrides.tsnetMobile === 'object' ? overrides.tsnetMobile : {};
  const tm = { ...DEFAULTS.tsnetMobile, ...Object.fromEntries(Object.entries(explicitTsnet).filter(([, v]) => v !== undefined && v !== null)) };
  const baseDir = path.resolve(opts.baseDir || process.cwd());
  const relToBase = (p) => {
    const raw = String(p || '').trim();
    if (!raw) return '';
    const expanded = expandHome(raw);
    return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded);
  };
  tm.enabled = tm.enabled === true;
  tm.binary = relToBase(tm.binary || 'tsnet-mobile');
  if (process.platform === 'win32' && !/\.exe$/i.test(tm.binary)) tm.binary = `${tm.binary}.exe`;
  tm.stateDir = relToBase(tm.stateDir || '.tsnet-mobile');
  tm.hostname = String(tm.hostname || '').trim() || `sp-${String(cfg.id || 'hand').toLowerCase().replace(/[^a-z0-9-]/g, '-')}`.slice(0, 63);
  tm.remoteHost = String(tm.remoteHost || '').trim();
  tm.remotePort = Math.max(1, Number(tm.remotePort) || 18787);
  tm.localHost = String(tm.localHost || '127.0.0.1').trim() || '127.0.0.1';
  tm.localPort = Math.max(1, Number(tm.localPort) || 18787);
  tm.authKey = String(tm.authKey || '').trim();
  cfg.tsnetMobile = tm;
  const explicitConnection = overrides.connection && typeof overrides.connection === 'object' ? overrides.connection : {};
  const conn = { ...DEFAULTS.connection, ...Object.fromEntries(Object.entries(explicitConnection).filter(([, v]) => v !== undefined && v !== null)) };
  conn.adapter = String(conn.adapter || '').trim().toLowerCase();
  conn.configPath = conn.configPath ? relToBase(conn.configPath) : '';
  conn.command = String(conn.command || '').trim();
  cfg.connection = conn;
  const explicitSync = overrides.sessionSync && typeof overrides.sessionSync === 'object' ? overrides.sessionSync : {};
  const sync = { ...DEFAULTS.sessionSync, ...Object.fromEntries(Object.entries(explicitSync).filter(([, v]) => v !== undefined && v !== null)) };
  sync.adapter = String(sync.adapter || '').trim().toLowerCase();
  sync.command = String(sync.command || '').trim();
  sync.timeoutMs = Math.min(120000, Math.max(1000, Number(sync.timeoutMs) || 15000));
  cfg.sessionSync = sync;
  const rawMap = Array.isArray(overrides.attachmentPathMap) ? overrides.attachmentPathMap : DEFAULTS.attachmentPathMap;
  cfg.attachmentPathMap = rawMap
    .filter((m) => m && typeof m === 'object' && String(m.from || '').trim() && String(m.to || '').trim())
    .map((m) => ({
      from: String(m.from).replace(/\\/g, '/').replace(/\/+$/, ''),
      to: relToBase(m.to).replace(/\\/g, '/').replace(/\/+$/, ''),
    }));
  Object.defineProperty(cfg, '__baseDir', { value: baseDir, enumerable: false });
  if (!cfg.name) cfg.name = cfg.id;
  if (!cfg.skillsDir) cfg.skillsDir = defaultSkillsDir(cfg.agent, baseDir);
  cfg.skillsDir = relToBase(cfg.skillsDir) || relToBase('./skills');
  if (cfg.agent === 'hermes') {
    const envHome = String(process.env.HERMES_HOME || '').trim();
    if (envHome) {
      const expect = path.join(path.resolve(expandHome(envHome)), 'skills');
      if (path.resolve(cfg.skillsDir).toLowerCase() !== expect.toLowerCase()) {
        cfg.skillsDirWarning = `skillsDir 配的是 ${cfg.skillsDir}，但 HERMES_HOME=${envHome}，Hermes 实际技能目录应为 ${expect}（请改配置后重启桥接）`;
      }
    }
  }
  const roots = (Array.isArray(cfg.roots) ? cfg.roots : cfg.roots ? [cfg.roots] : [])
    .map((r) => relToBase(r))
    .filter(Boolean);
  if (!roots.length) roots.push(cfg.skillsDir);
  if (!roots.some((r) => insideRoot(cfg.skillsDir, r))) roots.push(cfg.skillsDir);
  cfg.roots = [...new Set(roots)];
  cfg.cwd = (cfg.cwd ? relToBase(cfg.cwd) : '') || cfg.roots[0] || baseDir;
  cfg.port = Number(cfg.port) || 8765;
  cfg.execTimeoutMs = Math.max(1000, Number(cfg.execTimeoutMs) || 60000);
  cfg.allowExec = cfg.allowExec !== false;
  cfg.remoteOnly = cfg.remoteOnly === true;
  cfg.allowArbitraryPaths = cfg.allowArbitraryPaths === true;
  return cfg;
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function toolError(text) {
  return { content: [{ type: 'text', text: String(text || '错误') }], isError: true };
}

function toolOk(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data ?? null) }], isError: false };
}

function nodeError(e) {
  return { code: e?.code || 'EIO', message: e?.message || String(e) };
}

const toolDefsCache = new WeakMap();

export function toolDefs(cfg) {
  const key = `${cfg?.remoteOnly === true}|${Boolean(cfg?.allowExec)}`;
  const cached = cfg && typeof cfg === 'object' ? toolDefsCache.get(cfg) : null;
  if (cached && cached.key === key) return cached.defs;
  if (cfg && cfg.remoteOnly === true) return [];
  const defs = [
    {
      name: 'hand_info',
      description: '返回这只手（本设备）的身份与配置：id、名称、平台、agent、可访问根目录、技能目录。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'fs_list',
      description: '列出允许根目录内某个目录的文件（默认第一个根目录）。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: '目录路径（可相对根目录）' } },
      },
    },
    {
      name: 'fs_read',
      description: '读取允许根目录内某个文本文件（有大小上限）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          maxBytes: { type: 'number', description: '最多读取字节数，默认 512KB' },
        },
        required: ['path'],
      },
    },
    {
      name: 'fs_write',
      description: '在允许根目录内写入文本文件（自动建父目录，原子替换）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          content: { type: 'string', description: '文本内容' },
          contentBase64: { type: 'string', description: 'base64 内容（二进制/非文本用）' },
        },
        required: ['path'],
      },
    },
    {
      name: 'install_skill',
      description: '把一份技能（名字 + 若干文件）装进该 agent 的技能目录，供本机 agent 软件识别使用。',
      inputSchema: {
        type: 'object',
        properties: {
          skill: { type: 'string', description: '技能目录名' },
          files: {
            type: 'array',
            description: '文件列表',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: '相对技能目录的路径' },
                dataBase64: { type: 'string', description: '文件内容 base64' },
              },
              required: ['path'],
            },
          },
        },
        required: ['skill', 'files'],
      },
    },
    {
      name: 'probe_environment',
      description: '只读探测宿主系统/架构/是否 proot 与可改写的 agent 配置文件位置（只检查存在与可写性，不读内容）。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'install_remote_helper',
      description: '从代理下载当前平台的手机/本机侧 tsnet 助手并启用（由代理端按环境探测结果选择版本；会更新 config.json 并启动托管）。',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '代理提供的助手二进制下载地址（带桥接口令）' },
          remoteHost: { type: 'string', description: '电脑端 tailnet 地址' },
          remotePort: { type: 'number', description: '电脑端代理端口' },
          localPort: { type: 'number', description: '本机监听端口' },
          hostname: { type: 'string', description: '本助手 tailnet 主机名' },
          adapter: { type: 'string', description: '自动改配置适配器（hermes 或空）' },
          authKey: { type: 'string', description: 'Tailscale 授权密钥（tskey-auth-…，登录页打不开时免扫码登录）' },
        },
        required: ['url', 'remoteHost'],
      },
    },
    {
      name: 'apply_connection',
      description: '把当前 agent 的模型接口写为秘书阁本机通道（按桥接配置 connection.adapter，如 Hermes 的 config.yaml；旧配置先备份）。',
      inputSchema: {
        type: 'object',
        properties: {
          baseUrl: { type: 'string', description: '可选：覆盖桥接本机模型地址（默认 http://127.0.0.1:<localPort>/v1）' },
          model: { type: 'string', description: '可选：写入的默认模型名' },
        },
      },
    },
  ];
  if (cfg.allowExec) {
    defs.push({
      name: 'exec',
      description: '在桥接程序所在环境执行一条 shell 命令（带超时与输出截断）。',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令' },
          timeoutMs: { type: 'number', description: '超时毫秒，默认用桥接配置' },
        },
        required: ['command'],
      },
    });
  }
  if (cfg && typeof cfg === 'object') toolDefsCache.set(cfg, { key, defs });
  return defs;
}

async function resolveInRoots(cfg, inputPath) {
  const raw = String(inputPath || '').trim();
  if (!raw) return cfg.roots[0];
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cfg.roots[0], raw);
  if (!cfg.roots.some((r) => insideRoot(abs, r))) {
    const err = new Error(`路径不在允许的根目录内: ${raw}`);
    err.code = 'EACCES';
    throw err;
  }
  return abs;
}

function safeRelPath(rel) {
  const s = String(rel ?? '').replace(/\\/g, '/');
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
  const segs = s.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  return segs;
}

function mapAttachmentPath(cfg, rawPath) {
  const norm = String(rawPath || '').trim().replace(/\\/g, '/');
  const out = [];
  for (const m of cfg.attachmentPathMap || []) {
    const from = String(m?.from || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const to = String(m?.to || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!from || !to) continue;
    if (norm === from || norm.startsWith(`${from}/`)) {
      const rest = norm.slice(from.length).replace(/^\/+/, '');
      const segs = rest ? safeRelPath(rest) : null;
      if (segs) out.push(path.resolve(to, ...segs));
    }
  }
  return out;
}

function isRawPathAllowed(cfg, absPath) {
  if (cfg.allowArbitraryPaths === true) return true;
  const abs = path.resolve(String(absPath || ''));
  if ((cfg.roots || []).some((r) => insideRoot(abs, r))) return true;
  for (const m of cfg.attachmentPathMap || []) {
    const to = String(m?.to || '').replace(/\\/g, '/');
    if (to && insideRoot(abs, path.resolve(to))) return true;
  }
  return false;
}

async function atomicWriteFile(abs, data) {
  const dir = path.dirname(abs);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(abs)}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, abs);
}

function connectionAdapterOf(cfg) {
  const explicit = String(cfg.connection?.adapter || '').trim().toLowerCase();
  if (explicit) return explicit;
  if (cfg.agent === 'hermes') return 'hermes';
  return '';
}

function yamlScalar(value) {
  return JSON.stringify(String(value ?? ''));
}

/** 仅改 model 段的 provider/base_url/api_key/default，保留其它配置与注释。 */
export function applyHermesConfigText(text, fields) {
  const crlf = /\r\n/.test(text);
  const lines = text ? text.replace(/\r\n/g, '\n').split('\n') : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const modelIdx = lines.findIndex((l) => /^model:\s*(#.*)?$/.test(l));
  if (modelIdx < 0) {
    lines.push('model:');
    for (const [k, v] of Object.entries(fields)) lines.push(`  ${k}: ${yamlScalar(v)}`);
  } else {
    let end = lines.length;
    for (let i = modelIdx + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\S/.test(line) && !/^\s*#/.test(line)) {
        end = i;
        break;
      }
    }
    const remaining = new Map(Object.entries(fields));
    let indent = '  ';
    for (let i = modelIdx + 1; i < end; i += 1) {
      const m = /^(\s+)([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(lines[i]);
      if (!m) continue;
      const ind = m[1];
      const key = m[2];
      if (remaining.has(key)) {
        lines[i] = `${ind}${key}: ${yamlScalar(remaining.get(key))}`;
        remaining.delete(key);
        indent = ind;
      }
    }
    if (remaining.size) {
      let insertAt = end;
      while (insertAt > modelIdx + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1;
      const add = [...remaining.entries()].map(([k, v]) => `${indent}${k}: ${yamlScalar(v)}`);
      lines.splice(insertAt, 0, ...add);
    }
  }
  let out = lines.join('\n');
  if (!out.endsWith('\n')) out += '\n';
  if (crlf) out = out.replace(/\n/g, '\r\n');
  return out;
}

function canWritePath(file) {
  try {
    if (existsSync(file)) {
      accessSync(file, fsConstants.W_OK);
      return true;
    }
    let dir = path.dirname(file);
    while (dir && !existsSync(dir)) {
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    if (dir) {
      accessSync(dir, fsConstants.W_OK);
      return true;
    }
  } catch {
    // not writable
  }
  return false;
}

/** 只读探测宿主环境与可改写的 agent 配置（只 stat/access，不读文件内容/密钥）。 */
export function probeEnvironment(cfg) {
  const platformKey = `${process.platform}-${process.arch}`;
  let osRelease = '';
  try {
    if (existsSync('/etc/os-release')) {
      const line = readFileSync('/etc/os-release', 'utf8')
        .split(/\r?\n/)
        .find((l) => l.startsWith('PRETTY_NAME='));
      if (line) osRelease = line.replace(/^PRETTY_NAME=/, '').replace(/^"|"$/g, '');
    }
  } catch {
    // ignore
  }
  const hermesEnv = String(process.env.HERMES_HOME || '').trim();
  const hermesDir = hermesEnv ? path.resolve(expandHome(hermesEnv)) : path.join(os.homedir(), '.hermes');
  const hermesConfig = cfg.connection?.configPath || path.join(hermesDir, 'config.yaml');
  const hermesExists = existsSync(hermesConfig);
  const hermesWritable = canWritePath(hermesConfig);
  const configuredAdapter = String(cfg.connection?.adapter || '').trim().toLowerCase();
  const configuredCommand = String(cfg.connection?.command || '').trim();
  const adapters = [];
  if (cfg.agent === 'hermes' || configuredAdapter === 'hermes') {
    adapters.push({
      id: 'hermes',
      label: 'Hermes config.yaml',
      path: hermesConfig,
      exists: hermesExists,
      writable: hermesWritable,
    });
  }
  let recommendedAdapter = '';
  if (configuredAdapter && configuredAdapter !== 'hermes') {
    const ready = configuredAdapter === 'custom' ? Boolean(configuredCommand) : true;
    adapters.unshift({
      id: configuredAdapter,
      label: configuredAdapter === 'custom' ? '自定义适配器（agent 自备脚本）' : configuredAdapter,
      path: configuredCommand || cfg.connection?.configPath || '',
      exists: ready,
      writable: ready,
    });
    if (ready) recommendedAdapter = configuredAdapter;
  } else if ((cfg.agent === 'hermes' || configuredAdapter === 'hermes') && hermesWritable) {
    recommendedAdapter = 'hermes';
  }
  const prefix = String(process.env.PREFIX || '');
  const isTermux = /termux/i.test(prefix);
  const proot = Boolean(
    process.env.PROOT_TMP_DIR ||
      process.env.PROOT_LOADER ||
      process.env.PROOT_NO_SECCOMP ||
      /proot/i.test(String(process.env.LD_PRELOAD || '')),
  );
  const isAndroid =
    process.platform === 'linux' &&
    (Boolean(process.env.ANDROID_ROOT || process.env.ANDROID_DATA) || existsSync('/system/bin'));
  const shell =
    process.platform === 'win32'
      ? String(process.env.ComSpec || 'cmd.exe')
      : String(process.env.SHELL || '/bin/sh');
  return {
    agent: cfg.agent || 'generic',
    platform: process.platform,
    arch: process.arch,
    platformKey,
    node: process.version,
    home: os.homedir(),
    shell,
    osRelease,
    android: { isAndroid, termux: isTermux, proot },
    configAdapters: adapters,
    recommendedAdapter,
    sessionSync: (() => {
      const s = sessionSyncSpec(cfg);
      return { configured: s.configured, adapter: s.adapter };
    })(),
  };
}

async function applyConnectionForAgent(cfg, args = {}) {
  const adapter = connectionAdapterOf(cfg);
  if (!adapter) {
    return toolError(`该 agent 尚未配置自动改配置适配器（connection.adapter）: ${cfg.agent || 'unknown'}`);
  }
  if (adapter !== 'hermes' && adapter !== 'custom' && adapter !== 'command') {
    return toolError(`不支持的配置适配器: ${adapter}`);
  }
  const tm = cfg.tsnetMobile || {};
  const baseUrl =
    String(args.baseUrl || '').trim() ||
    (tm.enabled ? `http://127.0.0.1:${Number(tm.localPort) || 18787}/v1` : '');
  if (!baseUrl) return toolError('未启用远程助手，无法确定本机代理地址（tsnetMobile.enabled=false）');
  const apiKey = String(args.apiKey || cfg.token || '').trim();
  if (!apiKey) return toolError('桥接缺少 token，无法写入 agent 口令');
  if (adapter !== 'hermes') {
    const command = String(cfg.connection?.command || '').trim();
    if (!command) return toolError('connection.command 未配置（agent 自备配置脚本）');
    const model = String(args.model || '').trim();
    const payload = { baseUrl, apiKey, model };
    const result = await new Promise((resolve) => {
      execCb(
        command,
        {
          cwd: existsSync(cfg.cwd) ? cfg.cwd : cfg.__baseDir || process.cwd(),
          timeout: Math.min(Math.max(Number(cfg.execTimeoutMs) || 60000, 1000), 600000),
          maxBuffer: 1024 * 1024,
          windowsHide: true,
          env: {
            ...process.env,
            SP_BASE_URL: baseUrl,
            SP_API_KEY: apiKey,
            SP_MODEL: model,
            SP_CONNECTION_JSON: JSON.stringify(payload),
          },
        },
        (err, stdout, stderr) => {
          resolve({
            ok: !err,
            code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
            stdout: String(stdout || '').slice(0, 2000),
            stderr: String(stderr || err?.message || '').slice(0, 2000),
          });
        },
      );
    });
    if (!result.ok) {
      return toolError(`自定义配置适配器执行失败（退出码 ${result.code}）：${result.stderr || '无输出'}`);
    }
    return toolOk({
      ok: true,
      adapter,
      baseUrl,
      model,
      keySet: true,
      stdout: result.stdout,
    });
  }
  const homeEnv = String(process.env.HERMES_HOME || '').trim();
  const dir = homeEnv ? path.resolve(expandHome(homeEnv)) : path.join(os.homedir(), '.hermes');
  const file = cfg.connection?.configPath || path.join(dir, 'config.yaml');
  const before = await fs.readFile(file, 'utf8').catch(() => null);
  const fields = { provider: 'custom', base_url: baseUrl, api_key: apiKey };
  if (args.model) fields.default = String(args.model);
  if (!before || !before.trim()) fields.default = fields.default || 'secretary';
  const next = applyHermesConfigText(before || '', fields);
  await fs.mkdir(path.dirname(file), { recursive: true });
  let backup = '';
  if (before !== null && before !== next) {
    backup = `${file}.sp-bak-${Date.now()}`;
    await fs.writeFile(backup, before, 'utf8');
  }
  await atomicWriteFile(file, next);
  return toolOk({
    ok: true,
    adapter,
    path: file,
    baseUrl,
    keySet: true,
    model: fields.default || '',
    backup,
    changed: before !== next,
  });
}

const MAX_SESSION_SYNC_OUTPUT = 32 * 1024 * 1024;

export function sessionSyncSpec(cfg) {
  const s = cfg?.sessionSync || DEFAULTS.sessionSync;
  const command = String(s.command || '').trim();
  const adapter = String(s.adapter || '').trim().toLowerCase() || (command ? 'custom' : '');
  return {
    configured: Boolean(command),
    adapter,
    command,
    timeoutMs: Math.min(120000, Math.max(1000, Number(s.timeoutMs) || 15000)),
  };
}

/**
 * 调一次端侧会话同步适配器：stdin 传一行 JSON，stdout 回一段 JSON。
 * 请求体固定为 { operation: 'capabilities'|'list'|'read'|'write', ...参数 }。
 */
export function runSessionSyncAdapter(cfg, request) {
  const spec = sessionSyncSpec(cfg);
  if (!spec.configured) {
    return Promise.resolve({
      ok: false,
      error: '该端没有配置会话同步适配器（config.json 的 sessionSync.command 为空）',
      configured: false,
    });
  }
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(spec.command, [], {
        shell: true,
        cwd: existsSync(cfg.cwd) ? cfg.cwd : cfg.__baseDir || process.cwd(),
        env: { ...process.env, SP_SESSION_SYNC_OPERATION: String(request?.operation || '') },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      resolve({ ok: false, error: `会话同步适配器启动失败：${e?.message || e}` });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    let size = 0;
    const finish = (out) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve(out);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, error: `会话同步适配器超时（${spec.timeoutMs}ms）` });
    }, spec.timeoutMs);
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_SESSION_SYNC_OUTPUT) {
        finish({ ok: false, error: `会话同步适配器输出过大（>${MAX_SESSION_SYNC_OUTPUT} 字节）` });
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16000) stderr += chunk.toString('utf8');
    });
    child.on('error', (e) => finish({ ok: false, error: `会话同步适配器执行失败：${e?.message || e}` }));
    child.on('close', (code) => {
      if (done) return;
      const text = stdout.trim();
      const parse = (raw) => {
        try {
          const val = JSON.parse(raw);
          return val && typeof val === 'object' && !Array.isArray(val) ? val : null;
        } catch {
          return null;
        }
      };
      let parsed = parse(text);
      if (!parsed) {
        const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse();
        for (const line of lines) {
          if (!line.startsWith('{')) continue;
          parsed = parse(line);
          if (parsed) break;
        }
      }
      if (!parsed) {
        finish({
          ok: false,
          error: `会话同步适配器没有返回合法 JSON（退出码 ${code ?? '?'}）${stderr ? `：${stderr.trim().slice(0, 400)}` : ''}`,
        });
        return;
      }
      if (parsed.ok !== false) parsed.ok = true;
      if (parsed.ok === false && !parsed.error) parsed.error = stderr.trim().slice(0, 400) || `会话同步适配器失败（退出码 ${code ?? '?'}）`;
      finish(parsed);
    });
    try {
      child.stdin.end(`${JSON.stringify(request || {})}\n`);
    } catch {
      // ignore broken pipe; close handler will report
    }
  });
}

export async function callTool(cfg, name, args = {}, runtime = {}) {
  try {
    if (name === 'hand_info') {
      return toolOk({
        id: cfg.id,
        name: cfg.name,
        agent: cfg.agent,
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        skillsDir: cfg.skillsDir,
        roots: cfg.roots,
        allowExec: cfg.allowExec,
        version: VERSION,
        ...(runtime.getTsnetMobile ? { tsnetMobile: runtime.getTsnetMobile() } : {}),
      });
    }
    if (name === 'fs_list') {
      const abs = await resolveInRoots(cfg, args.path);
      const entries = await fs.readdir(abs, { withFileTypes: true });
      const items = await Promise.all(
        entries.map(async (ent) => {
          if (ent.isDirectory()) return { name: ent.name, type: 'dir', size: undefined };
          const st = await fs.stat(path.join(abs, ent.name)).catch(() => null);
          return { name: ent.name, type: 'file', size: st?.isFile() ? st.size : undefined };
        }),
      );
      items.sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name));
      return toolOk({ path: abs, entries: items });
    }
    // 内部只读工具（不列入 tools/list，不暴露给模型）：仅代理的附件入库拦截用它读取客户端占位块指向的 HTML/文档附件。
    // 路径可以是客户端环境的虚拟路径：按配置 attachmentPathMap 做前缀映射（由 agent 安装时按自己的环境填），
    // 不在代码里硬编码任何客户端。必须有占位块里的字节数校验；sha256 给了就校验（至少 8 位前缀）。
    if (name === 'fs_read_attachment') {
      const rawPath = String(args.path || '').trim().replace(/\\/g, '/');
      const expectSize = Number(args.size);
      const expectSha = String(args.sha256 || '').trim().toLowerCase();
      if (!rawPath || !path.isAbsolute(rawPath)) return toolError('缺少绝对路径 path');
      if (expectSha && !/^[0-9a-f]{8,64}$/.test(expectSha)) return toolError('sha256 校验至少 8 位十六进制');
      if (!Number.isInteger(expectSize) || expectSize <= 0 || expectSize > 8 * 1024 * 1024) return toolError('size 不合法');
      if (!/\.(html?|xhtml|docx?|rtf|wps|pdf|txt)$/i.test(rawPath)) return toolError('只允许读取 HTML 或文档类附件');
      // 一律需要 sha256 校验；路径必须经 attachmentPathMap 映射或落在 roots / 显式 allowArbitraryPaths 内
      if (!expectSha) return toolError('缺少 sha256 校验（至少 8 位十六进制）');
      const mapped = mapAttachmentPath(cfg, rawPath);
      const candidates = [...mapped];
      if (isRawPathAllowed(cfg, rawPath)) candidates.push(path.resolve(rawPath));
      if (!candidates.length) return toolError('附件路径不在允许的目录内');
      let abs = '';
      let st = null;
      for (const cand of candidates) {
        const resolved = path.resolve(cand);
        const s = await fs.stat(resolved).catch(() => null);
        if (s && s.isFile()) {
          abs = resolved;
          st = s;
          break;
        }
      }
      if (!abs || !st) return toolError('找不到附件文件');
      if (st.size !== expectSize) return toolError(`文件大小不符: ${st.size} != ${expectSize}`);
      const buf = await fs.readFile(abs);
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      if (!hash.startsWith(expectSha)) return toolError('sha256 校验失败');
      if (/\.(html?|xhtml)$/i.test(rawPath)) return toolOk({ path: abs, size: buf.length, sha256: hash, content: buf.toString('utf8') });
      return toolOk({ path: abs, size: buf.length, sha256: hash, contentBase64: buf.toString('base64') });
    }
    if (name === 'fs_read') {
      const abs = await resolveInRoots(cfg, args.path);
      const st = await fs.stat(abs);
      if (!st.isFile()) return toolError('不是文件');
      const maxBytes = Math.max(1, Math.min(Number(args.maxBytes) || 512 * 1024, 8 * 1024 * 1024));
      const fh = await fs.open(abs, 'r');
      try {
        const buf = Buffer.alloc(Math.min(st.size, maxBytes));
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        return toolOk({
          path: abs,
          size: st.size,
          truncated: st.size > bytesRead,
          content: buf.subarray(0, bytesRead).toString('utf8'),
        });
      } finally {
        await fh.close();
      }
    }
    if (name === 'fs_write') {
      const abs = await resolveInRoots(cfg, args.path);
      const data = typeof args.contentBase64 === 'string' && args.contentBase64
        ? Buffer.from(args.contentBase64, 'base64')
        : Buffer.from(String(args.content ?? ''), 'utf8');
      await atomicWriteFile(abs, data);
      return toolOk({ path: abs, bytes: data.length });
    }
    if (name === 'install_skill') {
      const skill = String(args.skill || '').trim();
      if (!skill || skill === '.' || skill === '..' || skill.startsWith('.') || /[\\/]/.test(skill) || /[<>:"|?*]/.test(skill)) {
        return toolError(`非法技能名: ${skill}`);
      }
      const files = Array.isArray(args.files) ? args.files : [];
      if (!files.length) return toolError('files 不能为空');
      const destRoot = path.join(cfg.skillsDir, skill);
      const written = [];
      let bytes = 0;
      for (const f of files) {
        const segs = safeRelPath(f?.path);
        if (!segs) return toolError(`非法文件路径: ${f?.path}`);
        const dst = path.join(destRoot, ...segs);
        if (!insideRoot(dst, cfg.skillsDir)) return toolError(`非法文件路径: ${f?.path}`);
        const buf = typeof f.dataBase64 === 'string' && f.dataBase64
          ? Buffer.from(f.dataBase64, 'base64')
          : Buffer.from(String(f.content ?? ''), 'utf8');
        await atomicWriteFile(dst, buf);
        written.push(segs.join('/'));
        bytes += buf.length;
      }
      return toolOk({ ok: true, skill, dir: destRoot, files: written.length, bytes });
    }
    if (name === 'probe_environment') {
      return toolOk(probeEnvironment(cfg));
    }
    if (name === 'install_remote_helper') {
      if (!runtime.installRemoteHelper) return toolError('当前启动方式不支持远程推送助手（install_remote_helper 不可用）');
      return toolOk(await runtime.installRemoteHelper(args));
    }

    if (name === 'apply_connection') {
      return await applyConnectionForAgent(cfg, args);
    }
    if (name === 'exec') {
      if (!cfg.allowExec) return toolError('此桥接已禁用 exec');
      const command = String(args.command || '').trim();
      if (!command) return toolError('缺少 command');
      const timeout = Math.max(1000, Math.min(Number(args.timeoutMs) || cfg.execTimeoutMs, 600000));
      const result = await new Promise((resolve) => {
        execCb(command, { cwd: cfg.cwd, timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
          const clip = (s) => {
            const t = String(s || '');
            return t.length > MAX_EXEC_OUTPUT ? `${t.slice(0, MAX_EXEC_OUTPUT)}\n…[已截断]` : t;
          };
          resolve({
            command,
            stdout: clip(stdout),
            stderr: clip(stderr),
            code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
            timedOut: Boolean(err?.killed || err?.signal === 'SIGTERM'),
            error: err ? err.message : '',
          });
        });
      });
      return toolOk(result);
    }
    return toolError(`未知工具: ${name}`);
  } catch (e) {
    return toolError(e?.message || String(e));
  }
}

function probeTcpPort(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

/** 读取类 /fs/raw 路径候选：attachmentPathMap 映射优先，其次字面路径（与 fs_read_attachment 一致）。 */
function rawReadCandidates(cfg, rawPath) {
  const out = mapAttachmentPath(cfg, rawPath);
  const literal = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cfg.cwd || process.cwd(), rawPath);
  if (isRawPathAllowed(cfg, literal)) out.push(literal);
  return [...new Set(out)];
}

/** 手机侧 tsnet 用户态助手托管：随着桥接进程启动/退出，崩溃自动重启，本机端口已有助手时复用。 */
export function createTsnetMobileSupervisor(cfg, deps = {}) {
  const tm = cfg.tsnetMobile || DEFAULTS.tsnetMobile;
  const logger = deps.logger || console;
  const spawnImpl = deps.spawnImpl || spawn;
  const probePort = deps.probePort || (() => probeTcpPort(tm.localHost || '127.0.0.1', Number(tm.localPort) || 18787));
  const restartDelayMs = Math.max(5, Number(deps.restartDelayMs) || 2000);
  const maxRestartDelayMs = Math.max(restartDelayMs, Number(deps.maxRestartDelayMs) || 30000);
  const probeIntervalMs = Math.max(10, Number(deps.probeIntervalMs) || 5000);
  const st = {
    enabled: tm.enabled === true,
    state: tm.enabled === true ? 'starting' : 'disabled',
    pid: null,
    reused: false,
    ip: '',
    dnsName: '',
    authUrl: '',
    error: '',
    lastLine: '',
    remoteHost: tm.remoteHost || '',
    remotePort: Number(tm.remotePort) || 18787,
    localHost: tm.localHost || '127.0.0.1',
    localPort: Number(tm.localPort) || 18787,
    restarts: 0,
    startedAt: null,
    readyAt: null,
    lastPing: 0,
  };
  let child = null;
  let started = false;
  let stopping = false;
  let ensuring = false;
  let restartTimer = null;
  let probeTimer = null;
  let backoff = restartDelayMs;

  function status() {
    return {
      ...st,
      enabled: tm.enabled === true,
      remoteHost: tm.remoteHost || '',
      remotePort: Number(tm.remotePort) || 18787,
      localPort: Number(tm.localPort) || 18787,
      ready: st.state === 'ready' || st.state === 'reused',
    };
  }

  function setError(message) {
    if (st.error !== message) logger.warn?.(`[sp-bridge] tsnet-mobile: ${message}`);
    st.error = message;
    st.state = 'error';
    st.pid = null;
    st.reused = false;
  }

  function handleLine(line) {
    const text = String(line || '').trim();
    if (!text) return;
    if (text.startsWith('AUTH_URL:')) {
      st.authUrl = text.slice('AUTH_URL:'.length).trim();
      if (st.state !== 'ready') st.state = 'auth_required';
      return;
    }
    if (text.startsWith('READY:')) {
      try {
        const info = JSON.parse(text.slice('READY:'.length));
        st.ip = info.ip || '';
        st.dnsName = info.dnsName || '';
      } catch {
        // ignore malformed payload; still treat as ready line
      }
      st.state = 'ready';
      st.readyAt = Date.now();
      st.error = '';
      backoff = restartDelayMs;
      return;
    }
    if (text.startsWith('ERROR:')) {
      setError(text.slice('ERROR:'.length).trim() || '远程助手报错');
      return;
    }
    if (text.startsWith('PING')) {
      st.lastPing = Date.now();
      return;
    }
    st.lastLine = text.slice(0, 500);
  }

  function scheduleRestart() {
    if (stopping || !tm.enabled || restartTimer) return;
    const delay = backoff;
    backoff = Math.min(maxRestartDelayMs, Math.max(restartDelayMs, backoff * 2));
    st.restarts += 1;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void ensure();
    }, delay);
    if (restartTimer.unref) restartTimer.unref();
  }

  // Android 共享存储（/sdcard）是 noexec，直接执行会 EACCES；复制到可执行的私有临时目录再跑。
  function executableBinaryPath(bin) {
    const prod = process.platform === 'linux';
    const onShared = prod && (bin === '/sdcard' || bin.startsWith('/sdcard/') || bin === '/storage' || bin.startsWith('/storage/'));
    if (!onShared) return bin;
    const candidates = [
      process.env.SP_TSNET_EXEC_DIR,
      onShared && existsSync('/tmp') ? '/tmp/sp-tsnet-exec' : '',
      path.join(os.homedir() || '', '.sp-tsnet-exec'),
    ].filter(Boolean);
    const execDir = candidates.find((d) => {
      try {
        accessSync(d, fsConstants.W_OK);
        return true;
      } catch {
        try {
          const parent = path.dirname(d);
          if (existsSync(d) || !parent || !existsSync(parent)) return false;
          accessSync(parent, fsConstants.W_OK);
          return true;
        } catch {
          return false;
        }
      }
    });
    if (!execDir) return bin;
    try {
      const srcStat = statSync(bin);
      const copy = path.join(execDir, path.basename(bin));
      let need = true;
      try {
        const dstStat = statSync(copy);
        need = dstStat.size !== srcStat.size || dstStat.mtimeMs < srcStat.mtimeMs;
      } catch {
        need = true;
      }
      if (need) {
        mkdirSync(execDir, { recursive: true });
        const tmp = `${copy}.${process.pid}.${Date.now()}.tmp`;
        copyFileSync(bin, tmp);
        chmodSync(tmp, 0o755);
        renameSync(tmp, copy);
      }
      return copy;
    } catch (e) {
      setError(`无法把助手复制到可执行目录（${execDir}）：${e?.message || String(e)}`);
      return '';
    }
  }

  function startChild() {
    if (stopping || child) return;
    if (!tm.remoteHost) {
      setError('缺少 remoteHost（先在电脑端启用内置 Tailscale，再重新生成桥接压缩包）');
      return;
    }
    if (!tm.binary || !existsSync(tm.binary)) {
      setError(`找不到远程助手: ${tm.binary}`);
      return;
    }
    const execBin = executableBinaryPath(tm.binary);
    if (!execBin) {
      scheduleRestart();
      return;
    }
    const bridgePort = Math.max(1, Number(cfg.port) || 8765);
    const env = {
      ...process.env,
      TSNET_MODE: 'client',
      TSNET_HOSTNAME: tm.hostname,
      TSNET_DIR: tm.stateDir,
      TSNET_REMOTE_HOST: tm.remoteHost,
      TSNET_REMOTE_PORT: String(tm.remotePort),
      TSNET_LOCAL_HOST: tm.localHost,
      TSNET_LOCAL_PORT: String(tm.localPort),
      TSNET_REVERSE_PORT: String(bridgePort),
      TSNET_REVERSE_TARGET: `127.0.0.1:${bridgePort}`,
      TSNET_EXIT_ON_STDIN_EOF: '1',
    };
    if (tm.authKey) env.TS_AUTHKEY = tm.authKey;
    let c;
    try {
      c = spawnImpl(execBin, [], {
        cwd: path.dirname(execBin),
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      setError(`启动远程助手失败: ${e?.message || String(e)}`);
      scheduleRestart();
      return;
    }
    child = c;
    st.pid = c.pid || null;
    st.reused = false;
    st.authUrl = '';
    st.error = '';
    st.state = 'starting';
    st.startedAt = Date.now();
    st.readyAt = null;
    let buf = '';
    c.stdout?.on('data', (chunk) => {
      buf += String(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (child === c) handleLine(line);
      }
    });
    c.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) st.lastLine = text.slice(0, 500);
    });
    c.on?.('error', (e) => {
      if (child !== c) return;
      child = null;
      st.pid = null;
      setError(`远程助手错误: ${e?.message || String(e)}`);
      scheduleRestart();
    });
    c.on?.('exit', (code, signal) => {
      if (child !== c) return;
      child = null;
      st.pid = null;
      if (stopping) {
        st.state = 'stopped';
        return;
      }
      if (!st.error) st.error = `远程助手退出（code=${code ?? '-'}${signal ? ` signal=${signal}` : ''}）`;
      if (st.state !== 'error') st.state = 'exited';
      st.reused = false;
      scheduleRestart();
    });
  }

  async function ensure() {
    if (stopping || !tm.enabled || child || ensuring) return;
    ensuring = true;
    try {
      if (!tm.remoteHost) {
        setError('缺少 remoteHost（先在电脑端启用内置 Tailscale，再重新生成桥接压缩包）');
        return;
      }
      if (!tm.binary || !existsSync(tm.binary)) {
        setError(`找不到远程助手: ${tm.binary}`);
        return;
      }
      let open = false;
      try {
        open = await probePort();
      } catch {
        open = false;
      }
      if (stopping || !tm.enabled || child) return;
      if (open) {
        if (st.state !== 'reused') {
          st.state = 'reused';
          st.reused = true;
          st.error = '';
          st.pid = null;
          logger.info?.('[sp-bridge] 本机端口已有 tsnet 助手在监听，复用现有实例');
        }
        return;
      }
      if (st.reused) {
        st.reused = false;
        st.state = 'starting';
      }
      startChild();
    } finally {
      ensuring = false;
    }
  }

  function start() {
    st.enabled = tm.enabled === true;
    if (!tm.enabled) {
      st.state = 'disabled';
      return;
    }
    if (started) return;
    started = true;
    stopping = false;
    st.state = 'starting';
    void ensure();
    probeTimer = setInterval(() => {
      void ensure();
    }, probeIntervalMs);
    if (probeTimer.unref) probeTimer.unref();
  }

  function stop() {
    stopping = true;
    started = false;
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = null;
    if (probeTimer) clearInterval(probeTimer);
    probeTimer = null;
    const c = child;
    child = null;
    if (c) {
      try {
        c.stdin?.end?.();
      } catch {
        // ignore
      }
      try {
        c.kill?.('SIGTERM');
      } catch {
        // ignore
      }
    }
    st.pid = null;
    st.reused = false;
    st.state = 'stopped';
  }

  function restart() {
    if (!tm.enabled) return;
    stop();
    backoff = restartDelayMs;
    start();
  }

  function disable() {
    tm.enabled = false;
    stop();
    st.enabled = false;
    st.state = 'disabled';
    st.authUrl = '';
    st.ip = '';
    st.dnsName = '';
    st.error = '';
    st.lastLine = '';
    return status();
  }

  return { start, stop, restart, disable, status, ensure };
}

export function createBridgeServer(overrides = {}, runtime = {}) {
  const cfg = resolveConfig(overrides, { baseDir: runtime.baseDir });
  if (!cfg.token) throw new Error('桥接程序必须配置 token（--token 或配置文件 token）');
  const tsnetMobile = createTsnetMobileSupervisor(cfg, runtime);

  async function installRemoteHelper(args = {}) {
    const tm = cfg.tsnetMobile || DEFAULTS.tsnetMobile;
    const url = String(args.url || '').trim();
    if (!/^https?:\/\//i.test(url)) throw new Error('助手下载地址无效');
    const remoteHost = String(args.remoteHost || '').trim();
    if (!remoteHost) throw new Error('缺少 remoteHost');
    const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`下载助手失败 HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 64 * 1024) throw new Error('下载的助手文件过小，可能不是有效二进制');
    const target = tm.binary;
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, buf);
    await fs.chmod(tmp, 0o755);
    await fs.rename(tmp, target);
    Object.assign(tm, {
      enabled: true,
      remoteHost,
      remotePort: Math.max(1, Number(args.remotePort) || Number(tm.remotePort) || 18787),
      localPort: Math.max(1, Number(args.localPort) || Number(tm.localPort) || 18787),
      hostname: String(args.hostname || tm.hostname || '').trim(),
    });
    const authKey = typeof args.authKey === 'string' ? args.authKey.trim() : '';
    if (authKey) tm.authKey = authKey;
    const adapterArg = typeof args.adapter === 'string' ? args.adapter.trim().toLowerCase() : '';
    // 仅隧道版不传 adapter，不清空之前配好的自动改配置适配器
    if (adapterArg) cfg.connection.adapter = adapterArg;
    if (runtime.configPath) {
      try {
        const raw = JSON.parse(await fs.readFile(runtime.configPath, 'utf8'));
        // agent 自适配时可能已改盘上 config.json（如 custom command），空值不覆盖盘上内容
        const merged = { ...(raw.connection && typeof raw.connection === 'object' ? raw.connection : {}) };
        for (const [k, v] of Object.entries(cfg.connection || {})) {
          if (v !== '' && v !== undefined && v !== null) merged[k] = v;
        }
        cfg.connection = merged;
        raw.tsnetMobile = {
          ...(raw.tsnetMobile && typeof raw.tsnetMobile === 'object' ? raw.tsnetMobile : {}),
          enabled: true,
          remoteHost: tm.remoteHost,
          remotePort: tm.remotePort,
          localPort: tm.localPort,
          hostname: tm.hostname,
          ...(tm.authKey ? { authKey: tm.authKey } : {}),
        };
        raw.connection = merged;
        await atomicWriteFile(runtime.configPath, `${JSON.stringify(raw, null, 2)}
`);
      } catch {
        // 配置落盘失败不影响本次运行；下次启动需重新推送
      }
    }
    tsnetMobile.restart();
    return {
      ok: true,
      binaryBytes: buf.length,
      binary: target,
      platformKey: `${process.platform}-${process.arch}`,
      adapter: cfg.connection.adapter,
      localPort: tm.localPort,
      state: tsnetMobile.status().state,
    };
  }

  async function persistConfigPatch(patch = {}) {
    if (!runtime.configPath) return;
    try {
      const raw = JSON.parse(await fs.readFile(runtime.configPath, 'utf8'));
      const next = { ...raw, ...patch };
      await atomicWriteFile(runtime.configPath, `${JSON.stringify(next, null, 2)}
`);
    } catch {
      // 配置落盘失败不影响本次运行
    }
  }

  async function handleRpc(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcError(msg?.id, -32600, 'Invalid Request');
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;
    if (method === 'initialize') {
      const result = {
        protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: `secretary-pavilion-bridge-${cfg.agent}`, version: VERSION },
        instructions: `Secretary Pavilion bridge for ${cfg.name} (${cfg.id}).`,
      };
      return isNotification ? null : rpcResult(id, result);
    }
    if (isNotification) return null;
    if (method === 'ping') return rpcResult(id, {});
    if (method === 'tools/list') return rpcResult(id, { tools: toolDefs(cfg) });
    if (method === 'resources/list') return rpcResult(id, { resources: [] });
    if (method === 'prompts/list') return rpcResult(id, { prompts: [] });
    if (method === 'tools/call') {
      if (cfg.remoteOnly === true) return rpcResult(id, toolError('桥接部件已卸载（仅保留远程消息与传文件）'));
      const name = String(params?.name || '');
      const defs = toolDefs(cfg);
      // 内部只读工具 fs_read_attachment 不出现在 tools/list（不给模型），但允许代理按名调用
      const hidden = name === 'fs_read_attachment';
      if (!hidden && !defs.some((d) => d.name === name)) return rpcResult(id, toolError(`未知工具: ${name}`));
      const result = await callTool(cfg, name, params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}, {
        getTsnetMobile: () => tsnetMobile.status(),
        installRemoteHelper,
      });
      return rpcResult(id, result);
    }
    return rpcError(id, -32601, `Method not found: ${method}`);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, HEAD, OPTIONS');
    if (url.pathname === '/fs/raw' && req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'X-Fs-Raw': '1', 'Access-Control-Allow-Methods': 'GET, PUT, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Expected-Total' });
      res.end();
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const sendJson = (status, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    };
    const auth = String(req.headers.authorization || '');
    const authMatch = /^Bearer\s+(.+)$/i.exec(auth);
    if (!authMatch || !tokenEquals(authMatch[1].trim(), cfg.token)) {
      sendJson(401, { error: 'unauthorized' });
      return;
    }
    if (url.pathname.startsWith('/session-sync/')) {
      if (req.method !== 'POST') {
        sendJson(405, { error: 'method not allowed' });
        return;
      }
      const op = url.pathname.slice('/session-sync/'.length);
      if (!['capabilities', 'list', 'read', 'write'].includes(op)) {
        sendJson(404, { error: 'not found' });
        return;
      }
      const spec = sessionSyncSpec(cfg);
      if (op === 'capabilities') {
        if (!spec.configured) {
          sendJson(200, { ok: true, configured: false, adapter: '', capabilities: { write: false, list: false, read: false }, acp: { available: false } });
          return;
        }
        const out = await runSessionSyncAdapter(cfg, { operation: 'capabilities' });
        sendJson(200, out);
        return;
      }
      if (!spec.configured) {
        sendJson(200, { ok: false, error: '该端没有配置会话同步适配器（config.json 的 sessionSync.command 为空）' });
        return;
      }
      let raw;
      try {
        raw = await readBody(req, op === 'write' ? MAX_BODY_BYTES : 4 * 1024 * 1024);
      } catch (e) {
        sendJson(e?.code === 'TOO_LARGE' ? 413 : 400, { error: 'invalid body' });
        return;
      }
      let body = {};
      try {
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        sendJson(400, { error: 'invalid json' });
        return;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(400, { error: 'invalid body' });
        return;
      }
      const out = await runSessionSyncAdapter(cfg, { operation: op, ...body });
      sendJson(200, out);
      return;
    }
    if (url.pathname === '/bridge-component/uninstall' && req.method === 'POST') {
      cfg.remoteOnly = true;
      await persistConfigPatch({ remoteOnly: true });
      sendJson(200, { ok: true, remoteOnly: true });
      return;
    }
    if (url.pathname === '/bridge-component/remote-disable' && req.method === 'POST') {
      const st = tsnetMobile.disable();
      if (runtime.configPath) {
        try {
          const raw = JSON.parse(await fs.readFile(runtime.configPath, 'utf8'));
          raw.tsnetMobile = { ...(raw.tsnetMobile && typeof raw.tsnetMobile === 'object' ? raw.tsnetMobile : {}), enabled: false };
          await atomicWriteFile(runtime.configPath, `${JSON.stringify(raw, null, 2)}\n`);
        } catch {
          // 配置落盘失败不影响本次运行
        }
      }
      sendJson(200, { ok: true, tsnetMobile: st });
      return;
    }
    if (url.pathname === '/bridge-component/update' && req.method === 'POST') {
      let raw;
      try {
        raw = await readBody(req, 4 * 1024 * 1024);
      } catch (e) {
        if (e?.code === 'TOO_LARGE') {
          sendJson(413, { error: 'payload too large' });
        } else {
          sendJson(400, { error: 'invalid body' });
        }
        return;
      }
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        sendJson(400, { error: 'invalid json' });
        return;
      }
      const content = String(body?.content || '');
      if (content.length < 500 || !content.includes('sp-bridge')) {
        sendJson(400, { error: 'invalid bridge source' });
        return;
      }
      const scriptPath = runtime.selfPath ? path.resolve(runtime.selfPath) : '';
      if (!scriptPath) {
        sendJson(400, { error: 'bridge self path unknown' });
        return;
      }
      try {
        const before = await fs.readFile(scriptPath, 'utf8').catch(() => null);
        let backup = '';
        const changed = before !== content;
        if (changed && before !== null) {
          backup = `${scriptPath}.bak-${Date.now()}`;
          await fs.writeFile(backup, before, 'utf8').catch(() => {});
        }
        if (changed) {
          const tmp = `${scriptPath}.${process.pid}.${Date.now()}.tmp`;
          await fs.writeFile(tmp, content, 'utf8');
          await fs.chmod(tmp, 0o755).catch(() => {});
          await fs.rename(tmp, scriptPath);
        }
        let supervisorUpdated = false;
        const supContent = typeof body?.supervisor === 'string' ? body.supervisor : '';
        if (supContent.length > 500 && supContent.includes('bridge-supervisor')) {
          const supPath = path.join(path.dirname(scriptPath), 'bridge-supervisor.mjs');
          try {
            const prevSup = await fs.readFile(supPath, 'utf8').catch(() => null);
            if (prevSup !== supContent) {
              if (prevSup !== null) await fs.writeFile(`${supPath}.bak-${Date.now()}`, prevSup, 'utf8').catch(() => {});
              await fs.writeFile(supPath, supContent, 'utf8');
            }
            supervisorUpdated = true;
          } catch {
            // 外壳文件更新失败不影响内层热重启
          }
        }
        cfg.remoteOnly = false;
        await persistConfigPatch({ remoteOnly: false });
        const supervised = typeof process.send === 'function' && process.connected !== false;
        const restartRequested = changed && supervised;
        sendJson(200, {
          ok: true,
          remoteOnly: false,
          updated: changed,
          backup,
          supervisorUpdated,
          supervised,
          restartRequested,
          restartRequired: changed && !restartRequested,
        });
        if (restartRequested) {
          setTimeout(() => {
            try {
              process.send({ type: 'bridge-restart', version: VERSION });
            } catch {
              // ignore
            }
          }, 150);
        }
      } catch (e) {
        sendJson(500, { error: e?.message || String(e) });
      }
      return;
    }
    if (url.pathname === '/fs/raw' && (req.method === 'GET' || req.method === 'PUT' || req.method === 'HEAD')) {
      if (cfg.allowExec === false) {
        sendJson(403, { error: 'allowExec disabled' });
        return;
      }
      const rawPath = String(url.searchParams.get('path') || '').trim();
      if (!rawPath) {
        sendJson(400, { error: 'missing path' });
        return;
      }
      const literalPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cfg.cwd || process.cwd(), rawPath);
      const mappedTargets = mapAttachmentPath(cfg, rawPath);
      let targetPath = '';
      if (req.method === 'PUT') {
        targetPath = mappedTargets[0] || literalPath;
        if (!isRawPathAllowed(cfg, targetPath)) {
          sendJson(403, { error: 'path outside allowed roots' });
          return;
        }
      } else {
        for (const cand of rawReadCandidates(cfg, rawPath)) {
          const s = await fs.stat(cand).catch(() => null);
          if (s && s.isFile()) {
            targetPath = cand;
            break;
          }
        }
        if (!targetPath) {
          if (cfg.allowArbitraryPaths !== true && !mappedTargets.length && !isRawPathAllowed(cfg, literalPath)) {
            sendJson(403, { error: 'path outside allowed roots' });
            return;
          }
          targetPath = mappedTargets[0] || literalPath;
        }
      }
      const partPath = `${targetPath}.sp-part`;
      if (req.method === 'HEAD') {
        try {
          const stFinal = await fs.stat(targetPath).catch(() => null);
          if (stFinal && stFinal.isFile()) {
            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Length': stFinal.size,
              'X-Fs-Part': '0',
              'Cache-Control': 'no-store',
            });
            res.end();
            return;
          }
          const stPart = await fs.stat(partPath).catch(() => null);
          if (stPart && stPart.isFile()) {
            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Length': stPart.size,
              'X-Fs-Part': '1',
              'Cache-Control': 'no-store',
            });
            res.end();
            return;
          }
          sendJson(404, { error: 'file not found' });
        } catch (e) {
          sendJson(400, { error: e?.message || String(e) });
        }
        return;
      }
      if (req.method === 'GET') {
        try {
          const st = await fs.stat(targetPath);
          if (!st.isFile()) {
            sendJson(400, { error: 'not a file' });
            return;
          }
          if (url.searchParams.get('hash') === '1') {
            const hash = crypto.createHash('sha256');
            let bytes = 0;
            await pipeline(
              createReadStream(targetPath),
              new Transform({
                transform(chunk, _enc, cb) {
                  hash.update(chunk);
                  bytes += chunk.length;
                  cb();
                },
              }),
            );
            sendJson(200, { ok: true, bytes, sha256: hash.digest('hex') });
            return;
          }
          const offsetRaw = Number(url.searchParams.get('offset') || 0);
          const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.min(Math.floor(offsetRaw), st.size) : 0;
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': st.size - offset,
            'X-Total-Size': st.size,
            'Cache-Control': 'no-store',
          });
          if (st.size <= offset) {
            res.end();
            return;
          }
          const rs = createReadStream(targetPath, { start: offset });
          rs.on('error', () => {
            try {
              res.destroy();
            } catch {
              // ignore
            }
          });
          req.on('close', () => rs.destroy());
          rs.pipe(res);
        } catch (e) {
          sendJson(404, { error: e?.code === 'ENOENT' ? 'file not found' : e?.message || String(e) });
        }
        return;
      }
      // PUT：可断点续传。写到 .sp-part，达到 X-Expected-Total 后校验 sha256 再原子改名。
      try {
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
      } catch (e) {
        sendJson(400, { error: e?.message || String(e) });
        return;
      }
      const offsetRaw = Number(url.searchParams.get('offset') || 0);
      const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;
      const expectedRaw = Number(req.headers['x-expected-total']);
      const expectedTotal = Number.isFinite(expectedRaw) && expectedRaw >= 0 ? Math.floor(expectedRaw) : null;
      const hash = crypto.createHash('sha256');
      let bytes = 0;
      const meter = new Transform({
        transform(chunk, _enc, cb) {
          hash.update(chunk);
          bytes += chunk.length;
          cb(null, chunk);
        },
      });
      try {
        let ws;
        if (offset > 0) {
          const st = await fs.stat(partPath).catch(() => null);
          if (!st || !st.isFile()) throw new Error(`part file missing for offset ${offset}`);
          if (st.size < offset) throw new Error(`part file shorter than offset (${st.size} < ${offset})`);
          if (st.size > offset) await fs.truncate(partPath, offset);
          ws = createWriteStream(partPath, { flags: 'r+', start: offset });
        } else {
          await fs.writeFile(partPath, Buffer.alloc(0));
          ws = createWriteStream(partPath, { flags: 'w' });
        }
        await pipeline(req, meter, ws);
        const contentLen = Number(req.headers['content-length']);
        if (Number.isFinite(contentLen) && contentLen >= 0 && contentLen !== bytes) {
          throw new Error(`size mismatch: got ${bytes}, expected ${contentLen}`);
        }
        const finalSize = offset + bytes;
        if (expectedTotal !== null && finalSize > expectedTotal) {
          throw new Error(`received more bytes than expected (${finalSize} > ${expectedTotal})`);
        }
        const done = expectedTotal === null || finalSize >= expectedTotal;
        if (!done) {
          sendJson(200, { ok: true, done: false, path: targetPath, offset, bytesWritten: bytes, size: finalSize, expectedTotal });
          return;
        }
        let sha;
        if (offset === 0) {
          sha = hash.digest('hex');
        } else {
          const full = crypto.createHash('sha256');
          await pipeline(
            createReadStream(partPath),
            new Transform({
              transform(chunk, _enc, cb) {
                full.update(chunk);
                cb();
              },
            }),
          );
          sha = full.digest('hex');
        }
        await fs.rename(partPath, targetPath);
        sendJson(200, { ok: true, done: true, path: targetPath, bytes: finalSize, offset, bytesWritten: bytes, sha256: sha });
      } catch (e) {
        // 保留 .sp-part 供下次断点续传
        sendJson(400, { error: e?.message || String(e) });
      }
      return;
    }
    if (url.pathname === '/health' && req.method === 'GET') {
      const syncSpec = sessionSyncSpec(cfg);
      sendJson(200, { ok: true, id: cfg.id, name: cfg.name, agent: cfg.agent, platform: process.platform, skillsDir: cfg.skillsDir, roots: cfg.roots, skillsDirWarning: cfg.skillsDirWarning || '', allowExec: cfg.allowExec, allowArbitraryPaths: cfg.allowArbitraryPaths === true, fsRawContained: true, configVersion: CONFIG_VERSION, capabilities: { fsRawContained: true, attachmentPathMap: true, tsnetAuthKey: true, allowArbitraryPaths: cfg.allowArbitraryPaths === true, sessionSync: true }, sessionSync: { configured: syncSpec.configured, adapter: syncSpec.adapter, timeoutMs: syncSpec.timeoutMs }, remoteOnly: cfg.remoteOnly === true, tools: toolDefs(cfg).map((d) => d.name), version: VERSION, tsnetMobile: tsnetMobile.status() });
      return;
    }
    if (url.pathname.startsWith('/mcp') && req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' });
      res.end();
      return;
    }
    if (url.pathname !== '/mcp' || req.method !== 'POST') {
      sendJson(404, { error: 'not found' });
      return;
    }
    let raw;
    try {
      raw = await readBody(req, MAX_BODY_BYTES);
    } catch (e) {
      if (e?.code === 'TOO_LARGE') {
        sendJson(413, { error: 'payload too large' });
      } else {
        sendJson(400, { error: 'invalid body' });
      }
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw || '{}');
    } catch {
      sendJson(200, rpcError(null, -32700, 'Parse error'));
      return;
    }
    try {
      if (Array.isArray(parsed)) {
        const out = [];
        for (const msg of parsed) {
          const r = await handleRpc(msg);
          if (r) out.push(r);
        }
        if (!out.length) {
          res.writeHead(202);
          res.end();
          return;
        }
        sendJson(200, out);
        return;
      }
      const r = await handleRpc(parsed);
      if (!r) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(200, r);
    } catch (e) {
      sendJson(200, rpcError(parsed?.id, -32603, e?.message || String(e)));
    }
  });
  server.bridgeConfig = cfg;
  server.requestTimeout = 0;
  server.timeout = 0;
  return { server, cfg, handleRpc, tsnetMobile };
}

export async function startBridge(overrides = {}, runtime = {}) {
  const { server, cfg, handleRpc, tsnetMobile } = createBridgeServer(overrides, runtime);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, resolve);
  });
  tsnetMobile.start();
  return { server, cfg, handleRpc, port: server.address()?.port, tsnetMobile };
}

/** 可选 stdio MCP 模式：让 Operit 的本地 MCP 插件配置能把本进程当插件托管常驻，同时继续监听 HTTP 给秘书阁连。 */
export function attachStdio(handleRpc, opts = {}) {
  const rl = readline.createInterface({ input: process.stdin });
  if (opts.onClose) rl.on('close', () => opts.onClose());
  rl.on('line', async (line) => {
    const text = String(line || '').trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      process.stdout.write(`${JSON.stringify(rpcError(null, -32700, 'Parse error'))}\n`);
      return;
    }
    try {
      const r = await handleRpc(msg);
      if (r) process.stdout.write(`${JSON.stringify(r)}\n`);
    } catch (e) {
      process.stdout.write(`${JSON.stringify(rpcError(msg?.id, -32603, e?.message || String(e)))}\n`);
    }
  });
  return rl;
}

function parseCliConfig() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      id: { type: 'string' },
      name: { type: 'string' },
      agent: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      token: { type: 'string' },
      'skills-dir': { type: 'string' },
      root: { type: 'string', multiple: true },
      'allow-exec': { type: 'string' },
      'exec-timeout-ms': { type: 'string' },
      cwd: { type: 'string' },
      stdio: { type: 'boolean' },
      'print-config': { type: 'boolean' },
    },
    allowPositionals: false,
  });
  return values;
}

async function main() {
  const cli = parseCliConfig();
  let fileCfg = {};
  const cfgPath = cli.config || process.env.SP_BRIDGE_CONFIG || '';
  if (cfgPath) {
    const text = await fs.readFile(path.resolve(cfgPath), 'utf8').catch(() => null);
    if (text === null) throw new Error(`读不到配置文件: ${cfgPath}`);
    fileCfg = JSON.parse(text);
  }
  const overrides = {
    ...fileCfg,
    ...(cli.id ? { id: cli.id } : {}),
    ...(cli.name ? { name: cli.name } : {}),
    ...(cli.agent ? { agent: cli.agent } : {}),
    ...(cli.host ? { host: cli.host } : {}),
    ...(cli.port ? { port: Number(cli.port) } : {}),
    ...(cli.token ? { token: cli.token } : {}),
    ...(cli['skills-dir'] ? { skillsDir: cli['skills-dir'] } : {}),
    ...(cli.root?.length ? { roots: cli.root } : {}),
    ...(cli['allow-exec'] !== undefined ? { allowExec: !/^(0|false|no)$/i.test(cli['allow-exec']) } : {}),
    ...(cli['exec-timeout-ms'] ? { execTimeoutMs: Number(cli['exec-timeout-ms']) } : {}),
    ...(cli.cwd ? { cwd: cli.cwd } : {}),
    ...(process.env.SP_BRIDGE_TOKEN ? { token: process.env.SP_BRIDGE_TOKEN } : {}),
  };
  const baseDir = cfgPath ? path.dirname(path.resolve(cfgPath)) : process.cwd();
  const resolved = resolveConfig(overrides, { baseDir });
  if (resolved.skillsDirWarning) console.error(`[sp-bridge] 警告：${resolved.skillsDirWarning}`);
  if (cli['print-config']) {
    console.log(JSON.stringify(resolved, null, 2));
    return;
  }
  const { server, cfg, port, handleRpc, tsnetMobile } = await startBridge(overrides, {
    baseDir,
    ...(cfgPath ? { configPath: path.resolve(cfgPath) } : {}),
    selfPath: fileURLToPath(import.meta.url),
  });
  let shuttingDown = false;
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    tsnetMobile.stop();
    try {
      server.close(() => process.exit(code));
    } catch {
      process.exit(code);
    }
    const timer = setTimeout(() => process.exit(code), 800);
    if (timer.unref) timer.unref();
  };
  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));
  process.on('exit', () => tsnetMobile.stop());
  if (process.channel) process.on('disconnect', () => shutdown(0));
  if (cli.stdio) attachStdio(handleRpc, { onClose: () => shutdown(0) });
  const msg = `[sp-bridge] ${cfg.id} listening on http://${cfg.host}:${port}/mcp (agent=${cfg.agent}, skills=${cfg.skillsDir}, roots=${cfg.roots.join(',')})`;
  // stdio 模式下 stdout 只能输出 JSON-RPC 行，日志改走 stderr
  if (cli.stdio) console.error(msg);
  else console.log(msg);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error('[sp-bridge] 启动失败:', e.message);
    process.exit(1);
  });
}
