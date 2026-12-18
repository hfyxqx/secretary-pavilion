// 代理自执行工具定义（不下发到任何端）
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';

export const PROXY_TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'proxy__core_read',
      description:
        '读取代理保存的智能体核心文档。file 取 SOUL.md / AGENTS.md / USER.md / MEMORY.md / DREAMS.md / tools.md（tools.md 记录各接入 agent 软件的提示词）。',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', enum: ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md', 'tools.md'] },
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
      name: 'proxy__transfer_status',
      description:
        '查询 proxy__transfer_file 启动的传输任务状态/进度。传大文件时循环调用它（每次最多等 waitSeconds 秒，默认 20，最大 25），直到 done=true 或 ok=false；不要自己写脚本等待。',
      parameters: {
        type: 'object',
        properties: {
          jobId: { type: 'string', description: 'proxy__transfer_file 返回的 jobId' },
          waitSeconds: { type: 'number', description: '可选：最多等待多少秒再返回（默认 20，最大 25）' },
        },
        required: ['jobId'],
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

async function transferFileStream(fromEnd, fromPath, toEnd, toPath, fromEp, toEp, onProgress) {
  const build = (base) => {
    const u = new URL(base);
    u.pathname = '/fs/raw';
    u.search = '';
    return u;
  };
  const srcUrl = build(fromEp.url);
  srcUrl.searchParams.set('path', fromPath);
  const dstUrl = build(toEp.url);
  dstUrl.searchParams.set('path', toPath);
  const t0 = Date.now();
  const srcRes = await fetch(srcUrl, { headers: { Authorization: `Bearer ${fromEp.token}` } });
  if (!srcRes.ok || !srcRes.body) {
    const txt = await srcRes.text().catch(() => '');
    throw new Error(`读取源文件失败 HTTP ${srcRes.status}${txt ? `：${txt.slice(0, 200)}` : ''}`);
  }
  const total = Number(srcRes.headers.get('content-length') || 0);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      bytes += chunk.length;
      if (onProgress) onProgress(bytes, total);
      cb(null, chunk);
    },
  });
  const body = Readable.fromWeb(srcRes.body).pipe(meter);
  const headers = { Authorization: `Bearer ${toEp.token}`, 'Content-Type': 'application/octet-stream' };
  if (total > 0) headers['Content-Length'] = String(total);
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
  const sha = hash.digest('hex');
  if (json.sha256 && json.sha256 !== sha) {
    throw new Error(`sha256 不一致（源 ${sha.slice(0, 12)}… / 目标 ${String(json.sha256).slice(0, 12)}…）`);
  }
  if (total > 0 && json.bytes !== total) {
    throw new Error(`字节数不一致（源 ${total} / 目标 ${json.bytes}）`);
  }
  return {
    ok: true,
    fromEnd,
    fromPath,
    toEnd,
    toPath,
    bytes,
    chunks: 0,
    sha256: sha,
    mode: 'stream',
    seconds: Number(((Date.now() - t0) / 1000).toFixed(2)),
  };
}

const transferJobs = new Map();
let transferJobSeq = 0;

function validateTransferArgs(args, ctx = {}) {
  const fromEnd = String(args?.fromEnd || '').trim().toLowerCase();
  const toEnd = String(args?.toEnd || '').trim().toLowerCase();
  const fromPath = String(args?.fromPath || '').trim();
  const toPath = String(args?.toPath || '').trim();
  if (!fromEnd || !toEnd || !fromPath || !toPath) return { ok: false, error: '缺少 fromEnd/fromPath/toEnd/toPath' };
  const allowed = ctx?.allowedHands instanceof Set ? ctx.allowedHands : new Set(Array.isArray(ctx?.allowedHands) ? ctx.allowedHands : []);
  if (allowed.size && (!allowed.has(fromEnd) || !allowed.has(toEnd))) {
    return { ok: false, error: `本轮未授权跨手传文件：需要用户点名涉及的手（${fromEnd} / ${toEnd}）` };
  }
  return { ok: true, fromEnd, toEnd, fromPath, toPath };
}

async function runTransfer(v, onProgress) {
  const { fromEnd, toEnd, fromPath, toPath } = v;
  try {
    const mcp = await import('./mcpHands.js');
    for (const [hand, label] of [
      [fromEnd, '源手'],
      [toEnd, '目标手'],
    ]) {
      const ping = await mcp.callMcpTool(hand, 'hand_info', {});
      if (!ping.ok) return { ok: false, error: `${label} ${hand} 未连接：${ping.error || '未知错误'}` };
    }
    const fromEp = mcp.getHandEndpoint(fromEnd);
    const toEp = mcp.getHandEndpoint(toEnd);
    if (!fromEp || !toEp) return { ok: false, error: '找不到手端点配置' };
    const [srcOk, dstOk] = await Promise.all([rawEndpointSupported(fromEp), rawEndpointSupported(toEp)]);
    if (srcOk && dstOk) {
      return await transferFileStream(fromEnd, fromPath, toEnd, toPath, fromEp, toEp, onProgress);
    }
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
  return await transferFileChunked(v, onProgress);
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
  return { ...base, ok: true, done: false, pending: true };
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
  job.promise = (async () => {
    try {
      const res = await runTransfer(v, (bytes, total) => {
        if (Number.isFinite(bytes)) job.bytesTransferred = bytes;
        if (Number.isFinite(total) && total > 0) job.totalBytes = total;
      });
      job.result = res;
      job.state = res.ok ? 'done' : 'error';
      if (!res.ok) job.error = res.error;
    } catch (e) {
      job.state = 'error';
      job.error = e?.message || String(e);
    }
    job.finishedAt = Date.now();
  })();
  await waitJob(job, clampWaitMs(args?.waitSeconds, 10));
  return formatTransferJob(job);
}

async function transferFileStatus(args = {}) {
  const jobId = String(args?.jobId || '').trim();
  if (!jobId) return { ok: false, error: '缺少 jobId' };
  const job = transferJobs.get(jobId);
  if (!job) return { ok: false, error: `找不到传输任务: ${jobId}` };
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
      const content = await identity.readDoc(args?.file);
      return { ok: true, file: args?.file, content };
    }
    case 'proxy__core_write': {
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
    case 'proxy__transfer_file':
      return await transferFile(args, ctx);
    case 'proxy__transfer_status':
      return await transferFileStatus(args);
    default:
      return { ok: false, error: `未知代理工具: ${name}` };
  }
}
