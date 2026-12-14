import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

export async function readBody(req, limit = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function readJSON(req) {
  const text = await readBody(req);
  if (!text || !text.trim()) return {};
  return JSON.parse(text);
}

export function sendJSON(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

export function sendError(res, status, message, type = 'proxy_error', headers = {}) {
  sendJSON(res, status, { error: { message, type } }, headers);
}

let atomicSeq = 0;
const writeChains = new Map();

/**
 * 原子写：tmp + rename。同一路径的并发写在进程内串行（Windows 并发 rename 同目标会 EPERM），
 * 后发起的写按顺序覆盖先发起的，最终内容总是某一次完整写入。
 */
export async function atomicWrite(file, data) {
  const entry = writeChains.get(file) || { tail: Promise.resolve(), pending: 0 };
  entry.pending += 1;
  const run = entry.tail.then(async () => {
    await ensureDir(path.dirname(file));
    atomicSeq = (atomicSeq + 1) % Number.MAX_SAFE_INTEGER;
    const tmp = `${file}.${process.pid}.${Date.now()}.${atomicSeq}.tmp`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, file);
  });
  entry.tail = run.then(
    () => undefined,
    () => undefined,
  );
  writeChains.set(file, entry);
  try {
    await run;
  } finally {
    entry.pending -= 1;
    if (entry.pending === 0 && writeChains.get(file) === entry) writeChains.delete(file);
  }
}

/** 从模型输出提取首个 `{...}` JSON 对象（常见包裹写法）；解析失败返回 null。 */
export function extractJsonObject(text) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

export async function readFileIfExists(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text ?? '').digest('hex');
}

const CJK_RE = /[\u2e80-\u9fff\uff00-\uffef\u3000-\u303f]/;

export function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of String(text)) {
    if (CJK_RE.test(ch)) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 3.5);
}

export function estimateMessagesTokens(messages) {
  let total = 0;
  for (const m of messages || []) {
    total += 4;
    if (typeof m.content === 'string') total += estimateTokens(m.content);
    if (m.tool_calls) total += estimateTokens(JSON.stringify(m.tool_calls));
  }
  return total;
}

/** 按 estimateTokens 量纲截断前缀，保证结果不超 maxTokens。 */
export function truncateToTokens(text, maxTokens) {
  const s = String(text ?? '');
  if (maxTokens <= 0 || estimateTokens(s) <= maxTokens) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(s.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, lo);
}

export function truncate(text, max) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…[已截断 ${s.length - max} 字符]`;
}

export function todayStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function timeStr(d = new Date()) {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function genId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export function createLogger(name) {
  const stamp = () => new Date().toISOString().slice(11, 19);
  return {
    info: (...a) => console.log(`[${stamp()}][${name}]`, ...a),
    warn: (...a) => console.warn(`[${stamp()}][${name}]`, ...a),
    error: (...a) => console.error(`[${stamp()}][${name}]`, ...a),
  };
}
