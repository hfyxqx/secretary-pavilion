// 代理自执行工具定义（不下发到任何端）
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { DATA_DIR, getConfig } from './config.js';
import { atomicWrite } from './util.js';

export const PROXY_TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'proxy__core_read',
      description:
        '读取代理保存的智能体核心文档。file 取 SOUL.md / AGENTS.md / USER.md / MEMORY.md / DREAMS.md / tools.md（tools.md 记录各接入 agent 软件的提示词）。长文档分段返回（默认约 7000 字符），结果带 totalChars/offset/nextOffset；tools.md 首次读取会附 sections 分节目录，只查某一节直接传 section（标题或 key，如 "hermes"）即可，不必整篇翻页；整篇读时严格按 nextOffset 顺序，可一次并发读相邻多段，不要跳读或重读。',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', enum: ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md', 'tools.md'] },
          section: { type: 'string', description: '仅 tools.md：按分节标题或 key 筛选，如 Operit / Hermes / end:operit' },
          offset: { type: 'number', description: '从第几个字符开始读，默认 0' },
          limit: { type: 'number', description: '本次最多读多少字符，默认 7000，上限 7000' },
        },
        required: ['file'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'proxy__core_write',
      description:
        '写入代理保存的智能体核心文档。mode=append 追加（自动换行分隔），mode=replace 整体替换。SOUL/AGENTS/USER/MEMORY 的写入会自动触发统一提示词重建。',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', enum: ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md', 'tools.md'] },
          content: { type: 'string' },
          mode: { type: 'string', enum: ['append', 'replace'] },
        },
        required: ['file', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'proxy__memory_search',
      description: '检索每日记忆笔记（memory/YYYY-MM-DD.md），返回相关条目。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'number' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'proxy__memory_append',
      description: '把一条值得长期记住的信息写入今天的每日笔记。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'proxy__transfer_file',
      description:
        '在两只手之间传送文件（任意大小、二进制安全，代理内部流式搬运，不经过模型上下文）。把源手 fromEnd 上的文件按字节原样写到目标手 toEnd 的路径；自动建目标父目录并校验 sha256。会立刻启动后台任务：小文件在 waitSeconds 内完成直接返回结果；大文件返回 pending + jobId，之后用 proxy__transfer_status 轮询，避免客户端请求超时。传文件优先用它，不要自己写脚本/curl/分块。',
      parameters: {
        type: 'object',
        properties: {
          fromEnd: { type: 'string', description: '源手 id，例如 hermes（电脑本机）' },
          fromPath: { type: 'string', description: '源手设备上的文件绝对路径' },
          toEnd: { type: 'string', description: '目标手 id，例如 dsh-go（手机）' },
          toPath: { type: 'string', description: '目标手设备上的目标绝对路径（含文件名）' },
          waitSeconds: { type: 'number', description: '可选：本次调用最多等多少秒再返回（默认 10，最大 25）' },
        },
        required: ['fromEnd', 'fromPath', 'toEnd', 'toPath'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'proxy__bridge_setup',
      description:
        '获取当前这只手安装/更新秘书阁桥接与远程连接的最新说明。收到“装桥接/远程连接”或 msg0/msg1/msg2/msg3 时先调用本工具，按返回的 steps 与 bundleUrl 执行；不需要粘贴长提示词。mode：msg1 只装桥接；msg2 只装远程连接；msg3 两波一次解决；msg01 桥接+常驻桥接（不装远程）；msg02 桥接+常驻桥接+远程。严格按所传 mode：只有 msg01/msg02 配置常驻/自启，msg1/msg2/msg3 禁止创建任何常驻/自启脚本或后台常驻进程。',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['msg01', 'msg02', 'msg1', 'msg2', 'msg3'], description: '安装模式：msg1 只装桥接；msg2 只装远程；msg3 两波一次解决；msg01 桥接+常驻无远程；msg02 桥接+常驻+远程' },
          standalone: { type: 'boolean', description: '要关闭客户端后也保持连接时传 true（仅同设备可用）' },
          withRemote: { type: 'boolean', description: '是否同时安装远程连接助手，默认 true；只要桥接时传 false' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'proxy__session_sync_setup',
      description:
        '获取通用多端会话同步适配契约：让当前客户端把自己本地的聊天列表/记录按统一协议暴露给代理（list/read/write）。用户要求跨端同步会话、续聊另一端的会话，或要把聊天记录写进当前客户端列表时先调用本工具，再按契约在当前端自适配适配器命令并写进桥接 config.json 的 sessionSync；不要假设具体客户端存储格式。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'proxy__transfer_status',
      description:
        '查询 proxy__transfer_file 启动的传输任务状态/进度。传大文件时循环调用它（每次最多等 waitSeconds 秒，默认 20，最大 25），直到 done=true 或 ok=false；不传 jobId 时列出当前/最近任务。不要自己写脚本等待。',
      parameters: {
        type: 'object',
        properties: {
          jobId: { type: 'string', description: '可选：proxy__transfer_file 返回的 jobId；不传则列出任务' },
          waitSeconds: { type: 'number', description: '可选：最多等待多少秒再返回（默认 20，最大 25）' },
        },
      },
    },
  },
];

function shellQuoteArg(value, platform) {
  const s = String(value ?? '');
  if (!s) throw new Error('路径不能为空');
  if (/[\r\n\0]/.test(s)) throw new Error('路径包含不允许的字符（换行/空字符）');
  if (platform === 'win32') {
    if (/["%]/.test(s)) throw new Error('Windows 路径不能包含双引号或 %');
    return `"${s}"`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function nodeEval(script, args, platform) {
  const quoted = args.map((a) => shellQuoteArg(a, platform)).join(' ');
  return `node -e "${script}"${quoted ? ` ${quoted}` : ''}`;
}

function handPlatform(handId) {
  // 延迟 import 避免循环依赖
  return import('./mcpHands.js').then((mcp) => {
    const h = (mcp.getMcpHandsStatus() || []).find((x) => String(x.id || '').toLowerCase() === handId);
    const p = String(h?.bridgeHealth?.platform || '').toLowerCase();
    if (p) return p;
    return process.platform;
  });
}

async function handExec(handId, command, timeoutMs = 60000) {
  const mcp = await import('./mcpHands.js');
  const res = await mcp.callMcpTool(handId, 'exec', { command, timeoutMs });
  if (!res.ok) throw new Error(res.error || 'exec 失败');
  const r = res.result || {};
  if (r.code !== 0) {
    const detail = String(r.stderr || r.error || r.stdout || '').trim().slice(0, 300);
    throw new Error(`在 ${handId} 上执行失败（code=${r.code}）${detail ? `：${detail}` : ''}`);
  }
  return String(r.stdout || '');
}

async function rawEndpointSupported(ep) {
  try {
    const u = new URL(ep.url);
    u.pathname = '/fs/raw';
    u.search = '';
    const res = await fetch(u, { method: 'OPTIONS', signal: AbortSignal.timeout(4000) });
    return res.headers.get('x-fs-raw') === '1';
  } catch {
    return false;
  }
}

function putStream(url, headers, bodyStream) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    const req = mod.request(u, { method: 'PUT', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          bodyStream.destroy();
        } catch {
          // ignore
        }
        done(resolve, { status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', (e) => done(reject, e));
    });
    req.on('error', (e) => done(reject, e));
    bodyStream.on('error', (e) => {
      try {
        req.destroy(e);
      } catch {
        // ignore
      }
      done(reject, e);
    });
    bodyStream.pipe(req);
  });
}

function rawUrl(base, pathArg) {
  const u = new URL(base);
  u.pathname = '/fs/raw';
  u.search = '';
  u.searchParams.set('path', pathArg);
  return u;
}

async function headRaw(ep, filePath) {
  const u = rawUrl(ep.url, filePath);
  const r = await fetch(u, { method: 'HEAD', headers: { Authorization: `Bearer ${ep.token}` }, signal: AbortSignal.timeout(10000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`HEAD ${filePath} 失败 HTTP ${r.status}`);
  return { size: Number(r.headers.get('content-length') || 0), part: r.headers.get('x-fs-part') === '1' };
}

async function hashRaw(ep, filePath) {
  const u = rawUrl(ep.url, filePath);
  u.searchParams.set('hash', '1');
  const r = await fetch(u, { headers: { Authorization: `Bearer ${ep.token}` } });
  const text = await r.text().catch(() => '');
  let j = null;
  try {
    j = JSON.parse(text);
  } catch {
    // ignore
  }
  if (!r.ok || !j?.ok) throw new Error(`校验 ${filePath} 失败 HTTP ${r.status}${text ? `：${text.slice(0, 160)}` : ''}`);
  return { bytes: Number(j.bytes) || 0, sha256: String(j.sha256 || '') };
}

async function transferFileStream(fromEnd, fromPath, toEnd, toPath, fromEp, toEp, onProgress) {
  const t0 = Date.now();
  const srcHead = await headRaw(fromEp, fromPath);
  if (!srcHead) throw new Error(`源文件不存在: ${fromPath}`);
  const total = srcHead.size;
  const dstHead = await headRaw(toEp, toPath);
  let offset = 0;
  if (dstHead) {
    if (!dstHead.part && dstHead.size === total) {
      const [sh, th] = await Promise.all([hashRaw(fromEp, fromPath), hashRaw(toEp, toPath)]);
      if (sh.sha256 === th.sha256) {
        if (onProgress) onProgress(total, total);
        return {
          ok: true,
          fromEnd,
          fromPath,
          toEnd,
          toPath,
          bytes: total,
          chunks: 0,
          sha256: sh.sha256,
          mode: 'stream',
          resumed: true,
          resumedFrom: total,
          seconds: Number(((Date.now() - t0) / 1000).toFixed(2)),
        };
      }
      offset = 0;
    } else if (dstHead.part && dstHead.size > 0 && dstHead.size <= total) {
      offset = dstHead.size;
    } else {
      offset = 0;
    }
  }
  const srcUrl = rawUrl(fromEp.url, fromPath);
  if (offset > 0) srcUrl.searchParams.set('offset', String(offset));
  const srcRes = await fetch(srcUrl, { headers: { Authorization: `Bearer ${fromEp.token}` } });
  if (!srcRes.ok || !srcRes.body) {
    const txt = await srcRes.text().catch(() => '');
    throw new Error(`读取源文件失败 HTTP ${srcRes.status}${txt ? `：${txt.slice(0, 200)}` : ''}`);
  }
  const headerTotal = Number(srcRes.headers.get('x-total-size') || srcRes.headers.get('content-length') || 0);
  const totalSize = Number.isFinite(headerTotal) && headerTotal > 0 ? headerTotal : total;
  if (onProgress) onProgress(offset, totalSize);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      bytes += chunk.length;
      if (onProgress) onProgress(offset + bytes, totalSize);
      cb(null, chunk);
    },
  });
  const body = Readable.fromWeb(srcRes.body).pipe(meter);
  const dstUrl = rawUrl(toEp.url, toPath);
  if (offset > 0) dstUrl.searchParams.set('offset', String(offset));
  const headers = {
    Authorization: `Bearer ${toEp.token}`,
    'Content-Type': 'application/octet-stream',
    'X-Expected-Total': String(totalSize),
    'Content-Length': String(Math.max(0, totalSize - offset)),
  };
  const put = await putStream(dstUrl, headers, body);
  let json = null;
  try {
    json = JSON.parse(put.text);
  } catch {
    // ignore
  }
  if (put.status !== 200 || !json?.ok) {
    throw new Error(`写入目标失败 HTTP ${put.status}${put.text ? `：${put.text.slice(0, 200)}` : ''}`);
  }
  if (!json.done) throw new Error(`目标尚未写完（已写 ${json.size ?? offset + bytes} / ${totalSize}）`);
  if (json.bytes !== totalSize) {
    throw new Error(`字节数不一致（源 ${totalSize} / 目标 ${json.bytes}）`);
  }
  let sha;
  if (offset === 0) {
    sha = hash.digest('hex');
    if (json.sha256 && json.sha256 !== sha) {
      throw new Error(`sha256 不一致（源 ${sha.slice(0, 12)}… / 目标 ${String(json.sha256).slice(0, 12)}…）`);
    }
  } else {
    const [sh, th] = await Promise.all([hashRaw(fromEp, fromPath), hashRaw(toEp, toPath)]);
    sha = sh.sha256;
    if (sh.sha256 !== th.sha256) {
      throw new Error(`sha256 不一致（源 ${sh.sha256.slice(0, 12)}… / 目标 ${th.sha256.slice(0, 12)}…）`);
    }
  }
  return {
    ok: true,
    fromEnd,
    fromPath,
    toEnd,
    toPath,
    bytes: totalSize,
    chunks: 0,
    sha256: sha,
    mode: 'stream',
    resumed: offset > 0,
    resumedFrom: offset,
    seconds: Number(((Date.now() - t0) / 1000).toFixed(2)),
  };
}

const transferJobs = new Map();
let transferJobSeq = 0;
let jobsLoaded = false;
let persistChain = Promise.resolve();
let lastPersistAt = 0;
let retryTimer = null;
let resumeRunning = false;

const TRANSFER_DIR = () => path.join(DATA_DIR, 'transfers');
const TRANSFER_JOBS_FILE = () => path.join(TRANSFER_DIR(), 'jobs.json');

function serializeJob(job) {
  return {
    id: job.id,
    state: job.state,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || 0,
    bytesTransferred: job.bytesTransferred || 0,
    totalBytes: job.totalBytes || 0,
    fromEnd: job.fromEnd,
    fromPath: job.fromPath,
    toEnd: job.toEnd,
    toPath: job.toPath,
    result: job.result,
    error: job.error || '',
  };
}

function persistJobsNow() {
  const list = [...transferJobs.values()].map(serializeJob);
  persistChain = persistChain
    .then(async () => {
      const fsp = await import('node:fs/promises');
      await fsp.mkdir(TRANSFER_DIR(), { recursive: true });
      await atomicWrite(TRANSFER_JOBS_FILE(), `${JSON.stringify(list, null, 2)}\n`);
    })
    .catch(() => {});
  return persistChain;
}

function schedulePersist(force = false) {
  const now = Date.now();
  if (!force && now - lastPersistAt < 1500) return;
  lastPersistAt = now;
  void persistJobsNow();
}

function allowedHandsOf(ctx = {}) {
  const raw = ctx?.allowedHands;
  if (raw instanceof Set) return new Set([...raw].map((x) => String(x || '').toLowerCase()).filter(Boolean));
  if (Array.isArray(raw)) return new Set(raw.map((x) => String(x || '').toLowerCase()).filter(Boolean));
  return new Set();
}

function validateTransferArgs(args, ctx = {}) {
  const fromEnd = String(args?.fromEnd || '').trim().toLowerCase();
  const toEnd = String(args?.toEnd || '').trim().toLowerCase();
  const fromPath = String(args?.fromPath || '').trim();
  const toPath = String(args?.toPath || '').trim();
  if (!fromEnd || !toEnd || !fromPath || !toPath) return { ok: false, error: '缺少 fromEnd/fromPath/toEnd/toPath' };
  const allowed = allowedHandsOf(ctx);
  if (!allowed.size || !allowed.has(fromEnd) || !allowed.has(toEnd)) {
    return { ok: false, error: `本轮未授权跨手传文件：需要用户点名涉及的手（${fromEnd} / ${toEnd}）` };
  }
  return { ok: true, fromEnd, toEnd, fromPath, toPath };
}

async function runTransfer(v, onProgress) {
  const { fromEnd, toEnd, fromPath, toPath } = v;
  try {
    const mcp = await import('./mcpHands.js');
    const fromEp = mcp.getHandEndpoint(fromEnd);
    const toEp = mcp.getHandEndpoint(toEnd);
    if (!fromEp || !toEp) return { ok: false, error: '找不到手端点配置' };
    const [srcOk, dstOk] = await Promise.all([rawEndpointSupported(fromEp), rawEndpointSupported(toEp)]);
    if (srcOk && dstOk) {
      return await transferFileStream(fromEnd, fromPath, toEnd, toPath, fromEp, toEp, onProgress);
    }
  } catch (e) {
    return { ok: false, error: e.message || String(e), transient: isTransientTransferError(e?.message || String(e)) };
  }
  return await transferFileChunked(v, onProgress);
}

function isTransientTransferError(message) {
  return /未连接|fetch failed|ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|socket|network|timeout|aborted|超时|HTTP 5\d\d|目标尚未写完|terminated/i.test(
    String(message || ''),
  );
}

function clampWaitMs(value, defaultSec) {
  const n = value === undefined || value === null || value === '' ? defaultSec : Number(value);
  if (!Number.isFinite(n)) return defaultSec * 1000;
  return Math.max(0, Math.min(n, 25)) * 1000;
}

function waitJob(job, ms) {
  if (!ms || job.state !== 'running') return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(finish, ms);
    if (t.unref) t.unref();
    job.promise.then(finish, finish);
  });
}

function transferProgress(job) {
  const end = job.finishedAt || Date.now();
  const elapsed = Math.max(0.001, (end - job.startedAt) / 1000);
  const mbps = job.bytesTransferred > 0 ? job.bytesTransferred / 1024 / 1024 / elapsed : 0;
  const percent = job.totalBytes > 0 ? Math.min(100, (job.bytesTransferred / job.totalBytes) * 100) : null;
  return {
    jobId: job.id,
    state: job.state,
    fromEnd: job.fromEnd,
    fromPath: job.fromPath,
    toEnd: job.toEnd,
    toPath: job.toPath,
    bytesTransferred: job.bytesTransferred,
    totalBytes: job.totalBytes,
    percent: percent == null ? null : Number(percent.toFixed(1)),
    elapsedSeconds: Number(elapsed.toFixed(1)),
    speedMBps: Number(mbps.toFixed(1)),
  };
}

function formatTransferJob(job) {
  const base = transferProgress(job);
  if (job.state === 'done') return { ...(job.result || {}), ...base, ok: true, done: true };
  if (job.state === 'error') return { ...base, ok: false, done: true, error: job.error || job.result?.error || '传输失败' };
  const extra = job.state === 'interrupted' ? { interrupted: true, note: job.error || '连接中断，稍后自动续传' } : {};
  return { ...base, ok: true, done: false, pending: true, ...extra };
}

function launchTransferJob(job) {
  job.state = 'running';
  job.finishedAt = 0;
  job.error = '';
  job.promise = (async () => {
    try {
      const res = await runTransfer(job, (bytes, total) => {
        if (Number.isFinite(bytes)) job.bytesTransferred = bytes;
        if (Number.isFinite(total) && total > 0) job.totalBytes = total;
        schedulePersist(false);
      });
      if (res.ok) {
        job.result = res;
        job.bytesTransferred = res.bytes || job.bytesTransferred;
        job.totalBytes = res.bytes || job.totalBytes;
        job.state = 'done';
      } else if (res.transient || isTransientTransferError(res.error)) {
        job.error = res.error || '连接中断';
        job.state = 'interrupted';
        scheduleRetry();
      } else {
        job.result = res;
        job.error = res.error || '传输失败';
        job.state = 'error';
      }
    } catch (e) {
      const msg = e?.message || String(e);
      job.error = msg;
      job.state = isTransientTransferError(msg) ? 'interrupted' : 'error';
      if (job.state === 'interrupted') scheduleRetry();
    }
    job.finishedAt = job.state === 'interrupted' ? 0 : Date.now();
    schedulePersist(true);
  })();
  return job.promise;
}

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void resumeInterruptedJobs();
  }, 15000);
  if (retryTimer.unref) retryTimer.unref();
}

async function resumeInterruptedJobs() {
  if (resumeRunning) return;
  resumeRunning = true;
  try {
    const list = [...transferJobs.values()].filter((j) => j.state === 'interrupted');
    for (const job of list) {
      if (job.state !== 'interrupted') continue;
      launchTransferJob(job);
    }
    if ([...transferJobs.values()].some((j) => j.state === 'interrupted')) scheduleRetry();
  } finally {
    resumeRunning = false;
  }
}

/** 服务启动后加载持久化的传输任务，把上次中断的任务接着传。 */
export async function resumeTransferJobs() {
  if (jobsLoaded) return;
  jobsLoaded = true;
  try {
    const fsp = await import('node:fs/promises');
    const text = await fsp.readFile(TRANSFER_JOBS_FILE(), 'utf8').catch(() => '');
    if (!text.trim()) return;
    const list = JSON.parse(text);
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (!raw || !raw.id || !raw.fromEnd || !raw.toEnd || !raw.fromPath || !raw.toPath) continue;
      if (transferJobs.has(raw.id)) continue;
      const job = {
        id: raw.id,
        state: raw.state || 'interrupted',
        startedAt: raw.startedAt || Date.now(),
        finishedAt: raw.finishedAt || 0,
        bytesTransferred: raw.bytesTransferred || 0,
        totalBytes: raw.totalBytes || 0,
        fromEnd: raw.fromEnd,
        fromPath: raw.fromPath,
        toEnd: raw.toEnd,
        toPath: raw.toPath,
        result: raw.result,
        error: raw.error || '',
      };
      if (job.state === 'running' || job.state === 'interrupted') {
        job.state = 'interrupted';
        job.finishedAt = 0;
        transferJobs.set(job.id, job);
      } else if ((job.finishedAt || 0) > Date.now() - 2 * 60 * 60 * 1000) {
        transferJobs.set(job.id, job);
      }
    }
    if ([...transferJobs.values()].some((j) => j.state === 'interrupted')) {
      void resumeInterruptedJobs();
      scheduleRetry();
    }
  } catch {
    // ignore malformed job file
  }
}

async function transferFile(args, ctx = {}) {
  const v = validateTransferArgs(args, ctx);
  if (!v.ok) return v;
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, j] of transferJobs) {
    if (j.state !== 'running' && (j.finishedAt || 0) < cutoff) transferJobs.delete(id);
  }
  const job = {
    id: `xfer_${Date.now().toString(36)}_${++transferJobSeq}`,
    state: 'running',
    startedAt: Date.now(),
    finishedAt: 0,
    bytesTransferred: 0,
    totalBytes: 0,
    ...v,
  };
  transferJobs.set(job.id, job);
  schedulePersist(true);
  launchTransferJob(job);
  await waitJob(job, clampWaitMs(args?.waitSeconds, 10));
  return formatTransferJob(job);
}

async function transferFileStatus(args = {}, ctx = {}) {
  const allowed = allowedHandsOf(ctx);
  const jobAllowed = (j) =>
    allowed.has(String(j.fromEnd || '').toLowerCase()) && allowed.has(String(j.toEnd || '').toLowerCase());
  if (!allowed.size) return { ok: false, error: '本轮未授权查看跨手传文件任务：需要用户点名涉及的手' };
  const jobId = String(args?.jobId || '').trim();
  if (!jobId) {
    return { ok: true, jobs: [...transferJobs.values()].filter(jobAllowed).map(transferProgress) };
  }
  const job = transferJobs.get(jobId);
  if (!job || !jobAllowed(job)) return { ok: false, error: `找不到传输任务: ${jobId}` };
  if (job.state === 'running') await waitJob(job, clampWaitMs(args?.waitSeconds, 20));
  return formatTransferJob(job);
}

async function transferFileChunked(v, onProgress) {
  const { fromEnd, toEnd, fromPath, toPath } = v;
  const fromPlat = await handPlatform(fromEnd);
  const toPlat = await handPlatform(toEnd);
  // 源输出受桥接 exec 64KB 截断限制；目标 Windows 命令行上限约 8KB，需更小块
  const chunkRaw = toPlat === 'win32' ? 3000 : 45000;
  const statScript = "const fs=require('fs');process.stdout.write(String(fs.statSync(process.argv[1]).size))";
  const readScript =
    "const fs=require('fs');const fd=fs.openSync(process.argv[1],'r');const len=+process.argv[3];const b=Buffer.alloc(len);const n=fs.readSync(fd,b,0,len,+process.argv[2]);fs.closeSync(fd);process.stdout.write(b.subarray(0,n).toString('base64'))";
  const initScript =
    "const fs=require('fs');const p=require('path');fs.mkdirSync(p.dirname(process.argv[1]),{recursive:true});fs.writeFileSync(process.argv[1],Buffer.alloc(0))";
  const appendScript =
    "const fs=require('fs');const fd=fs.openSync(process.argv[1],'a');fs.writeSync(fd,Buffer.from(process.argv[2],'base64'));fs.closeSync(fd)";
  const hashScript =
    "const fs=require('fs');const c=require('crypto');process.stdout.write(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))";
  try {
    const sizeText = (await handExec(fromEnd, nodeEval(statScript, [fromPath], fromPlat), 30000)).trim();
    const total = Number(sizeText);
    if (!Number.isFinite(total) || total < 0) return { ok: false, error: `读取源文件大小失败: ${sizeText.slice(0, 120)}` };
    if (onProgress) onProgress(0, total);
    await handExec(toEnd, nodeEval(initScript, [toPath], toPlat), 30000);
    let offset = 0;
    let chunks = 0;
    while (offset < total) {
      const len = Math.min(chunkRaw, total - offset);
      const b64 = (await handExec(fromEnd, nodeEval(readScript, [fromPath, String(offset), String(len)], fromPlat), 60000)).replace(/\s+/g, '');
      if (!b64) return { ok: false, error: `源文件在偏移 ${offset} 读取为空` };
      await handExec(toEnd, nodeEval(appendScript, [toPath, b64], toPlat), 60000);
      offset += len;
      chunks += 1;
      if (onProgress) onProgress(offset, total);
    }
    const [fromHash, toHash] = await Promise.all([
      handExec(fromEnd, nodeEval(hashScript, [fromPath], fromPlat), 60000),
      handExec(toEnd, nodeEval(hashScript, [toPath], toPlat), 60000),
    ]);
    const sha = fromHash.trim();
    if (sha !== toHash.trim()) {
      return { ok: false, error: `传完后 sha256 不一致（源 ${sha.slice(0, 12)}… / 目标 ${toHash.trim().slice(0, 12)}…），文件可能不完整` };
    }
    return { ok: true, fromEnd, fromPath, toEnd, toPath, bytes: total, chunks, sha256: sha, mode: 'chunked' };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

export async function executeProxyTool(name, args, ctx = {}) {
  const identity = await import('./identity.js');
  const memory = await import('./memory/engine.js');
  const notes = await import('./memory/notes.js');
  switch (name) {
    case 'proxy__core_read': {
      const file = String(args?.file || '');
      let content = await identity.readDoc(file);
      let sectionInfo = null;
      let sectionsOutline = null;
      const sectionArg = typeof args?.section === 'string' ? args.section.trim() : '';
      if (file === 'tools.md' && !sectionArg) {
        const toolsDoc = await import('./toolsDoc.js');
        const { sections } = toolsDoc.parseToolsDoc(content);
        sectionsOutline = sections.map((s) => ({
          key: s.key,
          title: s.title.length > 28 ? `${s.title.slice(0, 28)}…` : s.title,
          chars: s.content.length,
        }));
      }
      if (sectionArg) {
        if (file !== 'tools.md') throw new Error('section 参数只适用于 tools.md');
        const toolsDoc = await import('./toolsDoc.js');
        const { sections } = toolsDoc.parseToolsDoc(content);
        const q = sectionArg.toLowerCase();
        const matches = sections.filter((s) => s.title.toLowerCase().includes(q) || s.key.toLowerCase().includes(q));
        if (!matches.length) {
          const available = sections.map((s) => `${s.title}（${s.key}）`).join('；');
          throw new Error(`tools.md 没有匹配「${sectionArg}」的分节。可选：${available}`);
        }
        if (matches.length > 1) {
          const names = matches.map((s) => `${s.title}（${s.key}）`).join('；');
          throw new Error(`「${sectionArg}」匹配到多个分节：${names}，请写得更具体（或用 key）`);
        }
        const s = matches[0];
        content = `## ${s.title}\n<!-- key: ${s.key} -->\n${s.content}`;
        sectionInfo = { title: s.title, key: s.key };
      }
      const totalChars = content.length;
      const rawOffset = Math.floor(Number(args?.offset) || 0);
      const offset = Math.min(Math.max(0, rawOffset), totalChars);
      const rawLimit = Math.floor(Number(args?.limit) || 0);
      const limit = Math.min(Math.max(rawLimit > 0 ? rawLimit : 7000, 200), 7000);
      const jsonBudget = Math.max(1200, (Number(getConfig().toolResultMaxChars) || 8000) - 40);
      const build = (slice) => {
        const nextOffset = offset + slice.length < totalChars ? offset + slice.length : null;
        return {
          ok: true,
          file,
          ...(sectionInfo ? { section: sectionInfo } : {}),
          ...(sectionsOutline && offset === 0 ? { sections: sectionsOutline } : {}),
          totalChars,
          offset,
          ...(nextOffset !== null
            ? {
                nextOffset,
                hint: `还有 ${totalChars - nextOffset} 字符未读，继续调用本工具并传 offset=${nextOffset}${sectionInfo ? '（保持相同的 section 参数）' : '（可加 section 只看某一分节；可按 nextOffset 并发读相邻多段）'}`,
              }
            : {}),
          ...(sectionsOutline && offset === 0
            ? { tip: '只查某一节传 section（标题或 key，如 "hermes"）即可，不必整篇翻页；整篇读按 nextOffset 顺序，可并发读多段。' }
            : {}),
          content: slice,
        };
      };
      let slice = content.slice(offset, offset + limit);
      let result = build(slice);
      while (slice.length > 200 && JSON.stringify(result).length > jsonBudget) {
        slice = slice.slice(0, Math.max(200, Math.floor(slice.length * 0.95)));
        result = build(slice);
      }
      return result;
    }
    case 'proxy__core_write': {
      if (ctx?.isAgent && getConfig().agentCoreWrite !== true) {
        return { ok: false, error: '基础连接密钥不能写入核心文档（请让用户在管理端修改）' };
      }
      const next = await identity.writeDoc(args?.file, args?.content ?? '', args?.mode === 'append' ? 'append' : 'replace');
      return { ok: true, file: args?.file, chars: next.length };
    }
    case 'proxy__memory_search': {
      const hits = await memory.search(args?.query, args?.limit || 5);
      return { ok: true, hits };
    }
    case 'proxy__memory_append': {
      const ok = await notes.appendNote(args?.text, { source: 'agent' });
      return { ok };
    }
    case 'proxy__bridge_setup': {
      const ctxEnd = String(ctx?.endId || '').trim().toLowerCase();
      if (!ctxEnd) return { ok: false, error: '找不到当前手 id，先完成基础连接再装桥接' };
      const mcpSetup = await import('./mcpSetup.js');
      return await mcpSetup.buildAgentSetup(ctxEnd, {
        name: ctx?.endName || undefined,
        ...(typeof args?.mode === 'string' && args.mode.trim() ? { mode: args.mode.trim().toLowerCase() } : {}),
        standalone: args?.standalone === true,
        ...(typeof args?.withRemote === 'boolean' ? { withRemote: args.withRemote } : {}),
      });
    }
    case 'proxy__session_sync_setup': {
      const endId = String(ctx?.endId || '').trim().toLowerCase();
      return {
        ok: true,
        endId,
        transport: '桥接 config.json 的 sessionSync = { "adapter": "custom", "command": "运行适配器脚本的命令", "timeoutMs": 15000 }；桥接通过 stdin 传一行 JSON 请求、stdout 回一行 JSON 响应。',
        operations: {
          capabilities: '请求 {"operation":"capabilities"}；响应 {"ok":true,"capabilities":{"write":true,"list":true,"read":true,"update":false,"delete":false,"useProxySessionId":false,"supportsToolCalls":false,"supportsImages":false,"maxMessages":0}}',
          list: '请求 {"operation":"list"}；响应 {"ok":true,"conversations":[{"localId":"...","title":"...","createdAt":0,"updatedAt":0,"messageCount":0}]}',
          read: '请求 {"operation":"read","localId":"..."}；响应 {"ok":true,"conversation":{"proxySessionId":"可选","localId":"...","title":"...","messages":[...]}}',
          write: '请求 {"operation":"write","mode":"upsert","proxySessionId":"s_...","localId":"可选（已有绑定时传入）","conversation":{"proxySessionId":"s_...","title":"...","createdAt":0,"updatedAt":0,"messages":[{"syncKey":"...","seq":1,"role":"user|assistant|system|tool","content":"...","createdAt":0}]}}；响应 {"ok":true,"localId":"客户端本地会话 id","created":true,"messageCount":2}',
        },
        rules: [
          '适配器运行在当前客户端自己的环境里，按当前客户端实际存储/导入接口读写聊天列表；代理和桥接不写死任何客户端路径或格式。',
          'write 必须幂等：同一 proxySessionId / syncKey 重复写入更新同一会话，不生成重复对话；能直接用代理会话 id 当本地 id 时声明 useProxySessionId:true。',
          '客户端本地聊天列表写不进去或没有本地会话存储时，capabilities.write=false；不要假装支持，代理会降级为只保留代理侧会话。',
          '客户端存储对会话标题/字段有唯一约束（例如 title 唯一索引）时，适配器写入前要自行查重并做唯一化（重名加后缀或留空），不要把原样标题直接写进去导致 UNIQUE 失败。',
          '写完返回真实 localId；如果客户端界面有内存缓存，提醒用户刷新或重启客户端才能看到新会话；代理会记绑定，客户端以后带这个显式 id 继续聊天时自动续回同一条代理会话。',
          '工具调用/图片等不能渲染时在 capabilities 声明 false，并只写文本/你支持的块。',
          '如果当前端本身就是 ACP 可用客户端（有现成 ACP 会话通道），可在 capabilities 里声明 acp: { available: true, list, read, write, prompt } 供代理优先使用；没有就保持 available:false，继续按本契约实现适配器。',
        ],
        steps: [
          '由你（当前端 agent）在当前客户端环境里自己完成，不依赖外部或开发端代写/代传：先找到当前桥接的 config.json（当前手 MCP 配置里的 --config 参数或已知安装目录），备份后再改。',
          '在当前客户端环境里写一个会话同步适配脚本（任何语言/可执行命令均可），按当前客户端实际的本地存储/导入接口实现 capabilities 操作；写入前备份原数据库/文件，保证幂等（同一 proxySessionId / syncKey 更新同一会话，不新建重复对话）。',
          '自测：单独运行脚本，stdin 喂 {"operation":"capabilities"}，确认 stdout 只有合法 JSON（日志不要打到 stdout）；再用 write/read 各测一次；并用一个与客户端已有会话同名的标题测 write，确认不会因唯一约束失败。',
          '把桥接 config.json 的 sessionSync 设为 {"adapter":"custom","command":"运行该脚本的命令","timeoutMs":15000}，保留其它配置；如果当前桥接由外壳托管，结束内层 bridge.mjs 让外壳自动拉起，或重启客户端 MCP/插件让桥接重新读取配置。',
          '完成后确认桥接 /health 的 sessionSync.configured=true（或等代理重新探测到 configured:true）；之后代理的每轮对话自动同步与「同步到各端」会把会话写进该客户端列表。',
        ],
      };
    }
    case 'proxy__transfer_file':
      return await transferFile(args, ctx);
    case 'proxy__transfer_status':
      return await transferFileStatus(args, ctx);
    default:
      return { ok: false, error: `未知代理工具: ${name}` };
  }
}
