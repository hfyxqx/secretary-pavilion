import { getConfig } from '../config.js';
import { createLogger } from '../util.js';
import {
  defaultEmbedModel,
  detectTextLang,
  embedModelList,
  isEmbedModelInstalled,
  isEmbedRuntimeInstalled,
  pickEmbedModelForLang,
  resolveEmbedModel,
} from './embedModels.js';
import { embedLocalBatch } from './embedLocal.js';

const log = createLogger('consciousness:embedding');

let warned = false;

export function embeddingConfig() {
  const c = getConfig().consciousness?.embedding || {};
  const raw = String(c.provider || 'embedded').toLowerCase();
  const provider = raw === 'openai' ? 'openai' : raw === 'none' ? 'none' : raw === 'ollama' ? 'ollama' : 'embedded';
  if (provider === 'embedded') {
    const def = resolveEmbedModel(c.model) || defaultEmbedModel();
    return {
      provider,
      baseUrl: '',
      model: def.id,
      modelKey: def.key,
      modelLabel: def.label,
      dims: def.dims,
      apiKey: '',
      batch: Math.max(1, Number(c.batch) || 8),
      idleUnloadSec: Math.max(0, Number.isFinite(Number(c.idleUnloadSec)) ? Number(c.idleUnloadSec) : 120),
    };
  }
  return {
    provider,
    baseUrl: String(c.baseUrl || (provider === 'openai' ? '' : 'http://127.0.0.1:11434')).replace(/\/+$/, ''),
    model: String(c.model || (provider === 'openai' ? '' : 'bge-m3')),
    dims: Math.max(1, Number(c.dims) || 1024),
    apiKey: String(c.apiKey || ''),
    batch: Math.max(1, Number(c.batch) || 16),
    modelKey: '',
  };
}

export function embeddingStatus() {
  const c = embeddingConfig();
  const embeddedReady = c.provider === 'embedded' ? isEmbedRuntimeInstalled() && isEmbedModelInstalled(c.model) : false;
  return {
    provider: c.provider,
    baseUrl: c.baseUrl,
    model: c.model,
    modelKey: c.modelKey || '',
    modelLabel: c.modelLabel || '',
    dims: c.dims,
    ready: c.provider === 'none' ? false : c.provider === 'embedded' ? embeddedReady : Boolean(c.baseUrl),
    ...(c.provider === 'embedded'
      ? { runtimeInstalled: isEmbedRuntimeInstalled(), installed: isEmbedModelInstalled(c.model) }
      : {}),
  };
}

function toF32(arr) {
  if (arr instanceof Float32Array) return arr;
  if (arr instanceof Uint8Array) return new Float32Array(arr.buffer, arr.byteOffset, Math.floor(arr.byteLength / 4));
  return Float32Array.from(Array.isArray(arr) ? arr.map(Number) : []);
}

async function callEmbed(cfg, texts) {
  if (cfg.provider === 'embedded') {
    return embedLocalBatch({ model: cfg.model, texts, idleUnloadSec: cfg.idleUnloadSec });
  }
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

async function embedWithCfg(cfg, texts) {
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
        // 内置模型/运行时未安装属于确定性问题，不浪费重试
        if (cfg.provider === 'embedded' && /未安装/.test(String(e.message || ''))) break;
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

/** 批量嵌入（使用当前默认模型）；失败重试 2 次后抛错（调用方决定索引是否降级为纯关键词）。 */
export async function embedBatch(texts) {
  const cfg = embeddingConfig();
  if (cfg.provider === 'none' || !texts.length) return [];
  return embedWithCfg(cfg, texts);
}

export async function embedOne(text) {
  const out = await embedBatch([text]);
  return out[0] || null;
}

/** 指定模型批量嵌入（内置小模型时用于按语言路由）。 */
export async function embedBatchForModel(texts, modelName) {
  const cfg = embeddingConfig();
  if (cfg.provider === 'none' || !texts.length) return [];
  if (cfg.provider !== 'embedded') return embedWithCfg(cfg, texts);
  const def = resolveEmbedModel(modelName) || defaultEmbedModel();
  return embedWithCfg({ ...cfg, model: def.id, dims: def.dims }, texts);
}

/**
 * 内置多模型按语言路由：中文片段用中文模型、英文片段用英文模型；
 * 没装对应语言模型时回退到已装的另一种。返回与输入等长的 vectors/models。
 */
export async function embedBatchByLanguage(texts) {
  const cfg = embeddingConfig();
  if (cfg.provider === 'none' || !texts.length) return { vectors: [], models: [] };
  if (cfg.provider !== 'embedded') {
    const vectors = await embedWithCfg(cfg, texts);
    return { vectors, models: texts.map(() => cfg.model) };
  }
  const groups = new Map();
  const models = texts.map((text, index) => {
    const def = pickEmbedModelForLang(detectTextLang(text));
    if (!def) {
      throw new Error('内置嵌入模型未安装：请先在设置里下载中文或英文小模型');
    }
    if (!groups.has(def.id)) groups.set(def.id, { def, idx: [] });
    groups.get(def.id).idx.push(index);
    return def.id;
  });
  const vectors = new Array(texts.length).fill(null);
  for (const { def, idx } of groups.values()) {
    const out = await embedWithCfg({ ...cfg, model: def.id, dims: def.dims }, idx.map((i) => texts[i]));
    idx.forEach((pos, j) => {
      vectors[pos] = out[j];
    });
  }
  return { vectors, models };
}

/** 查询侧按语言选模型嵌入；返回 { vector, model }（无可用模型时抛错）。 */
export async function embedQueryForSearch(query) {
  const cfg = embeddingConfig();
  if (cfg.provider === 'none') return null;
  if (cfg.provider !== 'embedded') {
    const vectors = await embedWithCfg(cfg, [query]);
    return vectors[0] ? { vector: vectors[0], model: cfg.model } : null;
  }
  const def = pickEmbedModelForLang(detectTextLang(query));
  if (!def) throw new Error('内置嵌入模型未安装：请先在设置里下载中文或英文小模型');
  const out = await embedWithCfg({ ...cfg, model: def.id, dims: def.dims }, [query]);
  return out[0] ? { vector: out[0], model: def.id } : null;
}

/** 已安装的内置模型 id 列表（供索引 scope 与语言路由判断）。 */
export function installedEmbedModelIds() {
  return embedModelList()
    .filter((d) => isEmbedModelInstalled(d))
    .map((d) => d.id)
    .sort();
}
