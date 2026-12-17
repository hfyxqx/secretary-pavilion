#!/usr/bin/env node
// 秘书阁桥接程序：一个零依赖的最小 MCP server（Streamable HTTP 子集）。
// 装在每只“手”的环境里（Operit 的 proot / Hermes 所在机器），供秘书阁当 MCP client 连接：
// 无对话接收工具调用、读写文件、执行命令、把技能文件装进该 agent 的技能目录。
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import { exec as execCb } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const VERSION = '1.0.0';
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_EXEC_OUTPUT = 64 * 1024;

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
  execTimeoutMs: 60000,
  cwd: '',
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

function defaultSkillsDir(agent) {
  if (agent === 'operit') return '/sdcard/Download/Operit/skills';
  if (agent === 'hermes') {
    const home = String(process.env.HERMES_HOME || '').trim();
    if (home) return path.join(path.resolve(expandHome(home)), 'skills');
    return path.join(os.homedir(), '.hermes', 'skills');
  }
  return path.join(process.cwd(), 'skills');
}

export function resolveConfig(overrides = {}) {
  const cfg = {
    ...DEFAULTS,
    ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined && v !== null)),
  };
  if (!cfg.name) cfg.name = cfg.id;
  if (!cfg.skillsDir) cfg.skillsDir = defaultSkillsDir(cfg.agent);
  cfg.skillsDir = normPath(cfg.skillsDir);
  if (cfg.agent === 'hermes') {
    const envHome = String(process.env.HERMES_HOME || '').trim();
    if (envHome) {
      const expect = path.join(path.resolve(expandHome(envHome)), 'skills');
      if (path.resolve(cfg.skillsDir).toLowerCase() !== expect.toLowerCase()) {
        cfg.skillsDirWarning = `skillsDir 配的是 ${cfg.skillsDir}，但 HERMES_HOME=${envHome}，Hermes 实际技能目录应为 ${expect}（请改配置后重启桥接）`;
      }
    }
  }
  const roots = (Array.isArray(cfg.roots) ? cfg.roots : cfg.roots ? [cfg.roots] : []).map((r) => normPath(r));
  if (!roots.length) roots.push(cfg.skillsDir);
  if (!roots.some((r) => insideRoot(cfg.skillsDir, r))) roots.push(cfg.skillsDir);
  cfg.roots = [...new Set(roots)];
  cfg.cwd = normPath(cfg.cwd || cfg.roots[0] || process.cwd());
  cfg.port = Number(cfg.port) || 8765;
  cfg.execTimeoutMs = Math.max(1000, Number(cfg.execTimeoutMs) || 60000);
  cfg.allowExec = cfg.allowExec !== false;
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

export function toolDefs(cfg) {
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

async function atomicWriteFile(abs, data) {
  const dir = path.dirname(abs);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(abs)}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, abs);
}

export async function callTool(cfg, name, args = {}) {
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
      });
    }
    if (name === 'fs_list') {
      const abs = await resolveInRoots(cfg, args.path);
      const entries = await fs.readdir(abs, { withFileTypes: true });
      const items = [];
      for (const ent of entries) {
        const full = path.join(abs, ent.name);
        const st = await fs.stat(full).catch(() => null);
        items.push({ name: ent.name, type: ent.isDirectory() ? 'dir' : 'file', size: st?.isFile() ? st.size : undefined });
      }
      items.sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name));
      return toolOk({ path: abs, entries: items });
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

export function createBridgeServer(overrides = {}) {
  const cfg = resolveConfig(overrides);
  if (!cfg.token) throw new Error('桥接程序必须配置 token（--token 或配置文件 token）');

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
      const name = String(params?.name || '');
      const defs = toolDefs(cfg);
      if (!defs.some((d) => d.name === name)) return rpcResult(id, toolError(`未知工具: ${name}`));
      const result = await callTool(cfg, name, params?.arguments && typeof params.arguments === 'object' ? params.arguments : {});
      return rpcResult(id, result);
    }
    return rpcError(id, -32601, `Method not found: ${method}`);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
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
    if (auth !== `Bearer ${cfg.token}`) {
      sendJson(401, { error: 'unauthorized' });
      return;
    }
    if (url.pathname === '/health' && req.method === 'GET') {
      sendJson(200, { ok: true, id: cfg.id, name: cfg.name, agent: cfg.agent, platform: process.platform, skillsDir: cfg.skillsDir, roots: cfg.roots, skillsDirWarning: cfg.skillsDirWarning || '', allowExec: cfg.allowExec, tools: toolDefs(cfg).map((d) => d.name), version: VERSION });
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
    let raw = '';
    let tooBig = false;
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_BODY_BYTES) {
        tooBig = true;
        break;
      }
    }
    if (tooBig) {
      sendJson(413, { error: 'payload too large' });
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
  return { server, cfg, handleRpc };
}

export async function startBridge(overrides = {}) {
  const { server, cfg, handleRpc } = createBridgeServer(overrides);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, resolve);
  });
  return { server, cfg, handleRpc, port: server.address()?.port };
}

/** 可选 stdio MCP 模式：让 Operit 的本地 MCP 插件配置能把本进程当插件托管常驻，同时继续监听 HTTP 给秘书阁连。 */
export function attachStdio(handleRpc) {
  const rl = readline.createInterface({ input: process.stdin });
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
  const resolved = resolveConfig(overrides);
  if (resolved.skillsDirWarning) console.error(`[sp-bridge] 警告：${resolved.skillsDirWarning}`);
  if (cli['print-config']) {
    console.log(JSON.stringify(resolved, null, 2));
    return;
  }
  const { cfg, port, handleRpc } = await startBridge(overrides);
  if (cli.stdio) attachStdio(handleRpc);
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
