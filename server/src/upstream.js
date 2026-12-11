import crypto from 'node:crypto';
import { getConfig, upstreamApiKey } from './config.js';
import { iterateUpstreamSSE } from './sse.js';

function sessionHeaderValue(sessionKey) {
  const seed = `secretary-pavilion:${sessionKey || 'static'}`;
  return `ses_${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32)}`;
}

// 统一构造上游请求头：密钥、自定义附加头、OpenCode Go 会话头适配
export function buildUpstreamHeaders(sessionKey) {
  const cfg = getConfig();
  const h = { 'Content-Type': 'application/json' };
  const key = upstreamApiKey();
  if (key) h.Authorization = `Bearer ${key}`;
  const extra = cfg.upstream?.extraHeaders;
  if (extra && typeof extra === 'object') {
    for (const [k, v] of Object.entries(extra)) {
      if (typeof k === 'string' && k.trim() && v !== undefined && v !== null) h[k.trim()] = String(v);
    }
  }
  if (/opencode/i.test(cfg.upstream?.baseUrl || '') && !h['x-opencode-session']) {
    h['x-opencode-session'] = sessionHeaderValue(sessionKey);
  }
  return h;
}

export function upstreamBaseUrl() {
  const base = (getConfig().upstream.baseUrl || '').replace(/\/+$/, '');
  return base;
}

export async function callUpstreamStream(body, { signal, sessionKey } = {}) {
  const url = `${upstreamBaseUrl()}/chat/completions`;
  const res = await fetch(url, {
    method: 'POST',
    headers: buildUpstreamHeaders(sessionKey),
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`上游调用失败 ${res.status}: ${text.slice(0, 500)}`);
    err.status = res.status;
    throw err;
  }
  return iterateUpstreamSSE(res.body);
}

export async function callUpstreamOnce(messages, opts = {}) {
  const cfg = getConfig();
  const url = `${upstreamBaseUrl()}/chat/completions`;
  const body = {
    model: opts.model || cfg.upstream.model,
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
      headers: buildUpstreamHeaders(opts.sessionKey),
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
