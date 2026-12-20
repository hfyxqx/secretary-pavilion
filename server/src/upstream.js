import crypto from 'node:crypto';
import { activeUpstream, upstreamApiKey } from './config.js';
import { iterateUpstreamSSE } from './sse.js';

function sessionHeaderValue(sessionKey) {
  const seed = `secretary-pavilion:${sessionKey || 'static'}`;
  return `ses_${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32)}`;
}

// 统一构造上游请求头：密钥、自定义附加头、OpenCode Go 会话头适配
export function buildUpstreamHeaders(sessionKey, entry = activeUpstream()) {
  const h = { 'Content-Type': 'application/json' };
  const key = upstreamApiKey(entry);
  if (key) h.Authorization = `Bearer ${key}`;
  const extra = entry?.extraHeaders;
  if (extra && typeof extra === 'object') {
    for (const [k, v] of Object.entries(extra)) {
      if (typeof k === 'string' && k.trim() && v !== undefined && v !== null) h[k.trim()] = String(v);
    }
  }
  if (/opencode/i.test(entry?.baseUrl || '') && !h['x-opencode-session']) {
    h['x-opencode-session'] = sessionHeaderValue(sessionKey);
  }
  return h;
}

export function upstreamBaseUrl(entry = activeUpstream()) {
  const base = (entry?.baseUrl || '').replace(/\/+$/, '');
  return base;
}

function fetchErrorCause(e) {
  const c = e?.cause;
  if (!c) return '';
  if (c.code) return c.code;
  if (c.message) return c.message;
  if (Array.isArray(c.errors) && c.errors.length) {
    const first = c.errors[0];
    return first?.code || first?.message || '';
  }
  return '';
}

export function describeUpstreamError(e) {
  const msg = String(e?.message || e || 'unknown');
  const cause = fetchErrorCause(e);
  return cause && !msg.includes(cause) ? `${msg}（${cause}）` : msg;
}

const UPSTREAM_FETCH_ATTEMPTS = 3;

export async function callUpstreamStream(body, { signal, sessionKey } = {}) {
  const entry = activeUpstream();
  const url = `${upstreamBaseUrl(entry)}/chat/completions`;
  let lastErr;
  for (let attempt = 1; attempt <= UPSTREAM_FETCH_ATTEMPTS; attempt += 1) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: buildUpstreamHeaders(sessionKey, entry),
        body: JSON.stringify({ ...body, stream: true }),
        signal,
      });
    } catch (e) {
      if (signal?.aborted || e?.name === 'AbortError') throw e;
      lastErr = e;
      if (attempt < UPSTREAM_FETCH_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, attempt * 500));
        continue;
      }
      const err = new Error(describeUpstreamError(e));
      err.cause = e?.cause;
      throw err;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`上游调用失败 ${res.status}: ${text.slice(0, 500)}`);
      err.status = res.status;
      throw err;
    }
    return iterateUpstreamSSE(res.body);
  }
  const err = new Error(describeUpstreamError(lastErr));
  err.cause = lastErr?.cause;
  throw err;
}

/**
 * 原样把一次 chat/completions 请求转发给上游并返回原始 Response（含非 2xx 状态）。
 * 用于桥接安装等需要直连模型的透传场景，不经过代理的意识装配与工具循环。
 */
export async function proxyUpstreamRaw(body, { signal, sessionKey } = {}) {
  const entry = activeUpstream();
  const url = `${upstreamBaseUrl(entry)}/chat/completions`;
  return fetch(url, {
    method: 'POST',
    headers: buildUpstreamHeaders(sessionKey, entry),
    body: JSON.stringify(body),
    signal,
  });
}

export async function callUpstreamOnce(messages, opts = {}) {
  const entry = opts.entry || activeUpstream();
  const url = `${upstreamBaseUrl(entry)}/chat/completions`;
  const body = {
    model: opts.model || entry?.model,
    messages,
    stream: false,
    temperature: opts.temperature ?? 0,
    max_tokens: opts.maxTokens || 1024,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 60000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: buildUpstreamHeaders(opts.sessionKey, entry),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`上游调用失败 ${res.status}: ${text.slice(0, 500)}`);
    }
    const json = await res.json();
    return json?.choices?.[0]?.message?.content ?? '';
  } finally {
    clearTimeout(timer);
  }
}
