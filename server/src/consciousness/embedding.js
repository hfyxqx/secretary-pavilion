import { getConfig } from '../config.js';
import { createLogger } from '../util.js';

const log = createLogger('consciousness:embedding');

let warned = false;

export function embeddingConfig() {
  const c = getConfig().consciousness?.embedding || {};
  const provider = c.provider === 'openai' ? 'openai' : c.provider === 'none' ? 'none' : 'ollama';
  return {
    provider,
    baseUrl: String(c.baseUrl || (provider === 'openai' ? '' : 'http://127.0.0.1:11434')).replace(/\/+$/, ''),
    model: String(c.model || 'bge-m3'),
    dims: Math.max(1, Number(c.dims) || 1024),
    apiKey: String(c.apiKey || ''),
    batch: Math.max(1, Number(c.batch) || 16),
  };
}

export function embeddingStatus() {
  const c = embeddingConfig();
  return {
    provider: c.provider,
    baseUrl: c.baseUrl,
    model: c.model,
    dims: c.dims,
    ready: c.provider !== 'none' && Boolean(c.baseUrl),
  };
}

function toF32(arr) {
  if (arr instanceof Float32Array) return arr;
  if (arr instanceof Uint8Array) return new Float32Array(arr.buffer, arr.byteOffset, Math.floor(arr.byteLength / 4));
  return Float32Array.from(Array.isArray(arr) ? arr.map(Number) : []);
}

async function callEmbed(cfg, texts) {
  const signal = AbortSignal.timeout(30000);
  if (cfg.provider === 'ollama') {
    const res = await fetch(`${cfg.baseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: cfg.model, input: texts }),
      signal,
    });
    if (!res.ok) throw new Error(`ollama /api/embed HTTP ${res.status}`);
    const json = await res.json();
    const vectors = Array.isArray(json.embeddings) ? json.embeddings : json.embedding ? [json.embedding] : [];
    return vectors.map(toF32);
  }
  const base = cfg.baseUrl.endsWith('/v1') ? cfg.baseUrl : `${cfg.baseUrl}/v1`;
  const res = await fetch(`${base}/embeddings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
    },
    body: JSON.stringify({ model: cfg.model, input: texts }),
    signal,
  });
  if (!res.ok) throw new Error(`embeddings HTTP ${res.status}`);
  const json = await res.json();
  const rows = Array.isArray(json.data) ? json.data : [];
  return rows
    .sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0))
    .map((r) => toF32(r.embedding));
}

/** 批量嵌入；失败重试 2 次后抛错（调用方决定索引是否降级为纯关键词）。 */
export async function embedBatch(texts) {
  const cfg = embeddingConfig();
  if (cfg.provider === 'none' || !texts.length) return [];
  const out = [];
  for (let i = 0; i < texts.length; i += cfg.batch) {
    const slice = texts.slice(i, i + cfg.batch);
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const vectors = await callEmbed(cfg, slice);
        if (vectors.length !== slice.length) throw new Error(`embedding 数量不匹配: ${vectors.length}/${slice.length}`);
        for (const v of vectors) {
          if (v.length !== cfg.dims) throw new Error(`维度不匹配: ${v.length} != ${cfg.dims}`);
        }
        out.push(...vectors);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
    if (lastErr) {
      if (!warned) {
        log.warn('嵌入不可用，索引将缺少向量通道:', lastErr.message);
        warned = true;
      }
      throw lastErr;
    }
  }
  return out;
}

export async function embedOne(text) {
  const out = await embedBatch([text]);
  return out[0] || null;
}
