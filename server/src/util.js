import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

/** 从网卡列表里挑最可能被其它设备访问到的局域网 IPv4：优先 Wi-Fi/有线 + 私网段，排掉虚拟/隧道网卡。 */
export function pickLanAddress(interfaces) {
  const ranked = [];
  for (const [name, list] of Object.entries(interfaces || {})) {
    for (const n of list || []) {
      if (!n || n.family !== 'IPv4' || n.internal || !n.address) continue;
      if (/^169\.254\./.test(n.address) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(n.address)) continue;
      let score = 0;
      if (/^192\.168\./.test(n.address)) score += 4;
      else if (/^10\./.test(n.address)) score += 3;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(n.address)) score += 2;
      if (/wi-?fi|wlan|wireless|无线/i.test(name)) score += 5;
      else if (/ethernet|以太网|^eth\d|^en\d|\ben0\b/i.test(name)) score += 4;
      if (/vethernet|hyper-v|wsl|vmware|virtualbox|vbox|docker|tailscale|wireguard|tun\d|tap\d|sing-box|clash|mihomo|zerotier/i.test(name)) score -= 5;
      ranked.push({ address: n.address, score });
    }
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked[0]?.address || '127.0.0.1';
}

export function lanAddress() {
  return pickLanAddress(os.networkInterfaces());
}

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

export async function readJSON(req, limit) {
  const text = await readBody(req, limit);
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

/** 常量时间比较两个口令/令牌（先哈希到定长再比较，避免长度与内容时序差异）。 */
export function sha256Equal(a, b) {
  const ha = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hb = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function compareVersions(a, b) {
  const pa = String(a || '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

export function versionGte(a, b) {
  return compareVersions(a, b) >= 0;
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

const MEDIA_PART_TOKEN_CAP = 1200;

function estimateContentTokens(content) {
  if (typeof content === 'string') return estimateTokens(content);
  if (Array.isArray(content)) {
    let total = 0;
    for (const p of content) {
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'text' && typeof p.text === 'string') {
        total += estimateTokens(p.text);
      } else if (
        p.type === 'image_url' ||
        p.type === 'image' ||
        p.type === 'input_image' ||
        p.type === 'file' ||
        p.type === 'input_file' ||
        p.type === 'document'
      ) {
        // 多模态二进制数据（base64）不是文本 token；本地裁剪只估文本，真实视觉 token 由上游模型按自己的窗口计算
        continue;
      } else if (typeof p.text === 'string') {
        total += estimateTokens(p.text);
      } else {
        total += Math.min(estimateTokens(JSON.stringify(p)), MEDIA_PART_TOKEN_CAP);
      }
    }
    return total;
  }
  return estimateTokens(JSON.stringify(content ?? ''));
}

export function estimateMessagesTokens(messages) {
  let total = 0;
  for (const m of messages || []) {
    total += 4;
    total += estimateContentTokens(m.content);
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

/**
 * 把工具结果序列化成不超过 maxChars 的**合法 JSON** 字符串（给模型看的 tool 消息用）。
 * 超限时保留结构：优先保留 ok/短字段，把超长字符串/列表/对象压缩并标 _truncated/originalChars。
 */
export function stringifyToolResult(result, maxChars = 8000) {
  const limit = Math.max(160, Number(maxChars) || 8000);
  let full;
  try {
    full = JSON.stringify(result ?? null);
  } catch {
    full = JSON.stringify({ ok: false, error: '工具结果无法序列化' });
  }
  if (full === undefined) return 'null';
  if (full.length <= limit) return full;

  const clipString = (s, budget) => {
    if (s.length <= budget) return s;
    const keep = Math.max(0, budget - 24);
    return `${s.slice(0, keep)}…[已截断 ${s.length - keep} 字符]`;
  };
  const shrink = (value, budget, depth = 0) => {
    if (typeof value === 'string') return clipString(value, Math.max(20, budget - 2));
    if (value === null || typeof value !== 'object') return value;
    if (depth > 6) return '…[嵌套过深已省略]';
    if (Array.isArray(value)) {
      const out = [];
      let used = 2;
      for (let i = 0; i < value.length; i += 1) {
        if (used >= budget - 20) {
          out.push(`…（其余 ${value.length - i} 项已省略）`);
          break;
        }
        const remaining = Math.max(80, budget - used);
        const item = shrink(value[i], Math.min(remaining, Math.max(80, Math.floor(budget * 0.5))), depth + 1);
        const size = JSON.stringify(item).length + 1;
        if (used + size > budget && out.length) {
          out.push(`…（其余 ${value.length - i} 项已省略）`);
          break;
        }
        out.push(item);
        used += size;
      }
      return out;
    }
    const out = {};
    let remaining = budget - 2;
    for (const k of Object.keys(value)) {
      const keyCost = JSON.stringify(k).length + 3;
      const v = value[k];
      if (remaining - keyCost < 60) {
        out._truncated = true;
        break;
      }
      if (typeof v === 'string') {
        out[k] = clipString(v, Math.max(20, remaining - keyCost - 20));
        remaining -= JSON.stringify(out[k]).length + keyCost;
      } else if (Array.isArray(v)) {
        const allowance = Math.max(80, Math.min(remaining - keyCost - 20, Math.floor(budget * 0.6)));
        out[k] = shrink(v, allowance, depth + 1);
        remaining -= JSON.stringify(out[k]).length + keyCost;
      } else if (v && typeof v === 'object') {
        const allowance = Math.max(100, remaining - keyCost - 20);
        out[k] = shrink(v, allowance, depth + 1);
        remaining -= JSON.stringify(out[k]).length + keyCost;
      } else {
        out[k] = v;
        remaining -= JSON.stringify(v).length + keyCost;
      }
    }
    return out;
  };

  // 逐档收紧预算：内容里反斜杠/引号转义后会让 JSON 变长，第一档可能仍超限
  for (const factor of [1, 0.8, 0.6, 0.45, 0.3]) {
    try {
      const shrunk = shrink(result, Math.max(120, Math.floor((limit - 140) * factor)));
      if (!shrunk || typeof shrunk !== 'object' || Array.isArray(shrunk)) break;
      shrunk._truncated = true;
      shrunk.originalChars = full.length;
      const text = JSON.stringify(shrunk);
      if (text.length <= limit) return text;
    } catch {
      break;
    }
  }

  // 兜底：保留顶层短字段，preview 长度按转义后的真实长度二分，保证不超限
  const base = {};
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    for (const k of Object.keys(result)) {
      if (k === '_truncated' || k === 'originalChars' || k === 'preview') continue;
      const v = result[k];
      if (typeof v === 'string') {
        if (v.length <= 80) base[k] = v;
      } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
        base[k] = v;
      }
    }
  } else {
    base.ok = true;
  }
  const make = (n) => {
    const obj = { ...base, _truncated: true, originalChars: full.length };
    if (n > 0) obj.preview = full.slice(0, n);
    return obj;
  };
  let lo = 0;
  let hi = full.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (JSON.stringify(make(mid)).length <= limit) lo = mid;
    else hi = mid - 1;
  }
  const out = JSON.stringify(make(lo));
  if (out.length <= limit) return out;
  return JSON.stringify({ ok: true, _truncated: true, originalChars: full.length }).slice(0, limit);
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
