// 从上游 /models 同步模型能力元数据（上下文、思考档位、模态/文件类型等），给客户端自动识别用
import { activeUpstream, getConfig } from './config.js';
import { buildUpstreamHeaders, upstreamBaseUrl } from './upstream.js';
import { createLogger } from './util.js';
import { agentName } from './identity.js';

const log = createLogger('models');
export const PROJECT_NAME = '秘书阁';
const TTL_MS = 5 * 60 * 1000;
const FAIL_TTL_MS = 30 * 1000;

let cache = { key: '', at: 0, data: null, promise: null };

export function resetModelCatalogCache() {
  cache = { key: '', at: 0, data: null, promise: null };
}

function cacheKey(entry) {
  return `${upstreamBaseUrl(entry)}|${entry?.apiKeyEnv || ''}`;
}

async function fetchModels(entry, force = false) {
  const key = cacheKey(entry);
  const now = Date.now();
  const ttl = cache.data ? TTL_MS : FAIL_TTL_MS;
  if (!force && cache.key === key && cache.data && now - cache.at < ttl) return cache.data;
  if (cache.promise && cache.key === key) return cache.promise;
  const p = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(`${upstreamBaseUrl(entry)}/models`, {
        method: 'GET',
        headers: buildUpstreamHeaders('models', entry),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const data = Array.isArray(json?.data) ? json.data : [];
      if (!data.length) throw new Error('上游 /models 返回空列表');
      cache = { key, at: Date.now(), data, promise: null };
      return data;
    } catch (e) {
      log.warn(`同步上游 /models 元数据失败（沿用兜底/旧缓存）: ${e.message}`);
      if (cache.key === key && cache.data) return cache.data;
      cache = { key, at: Date.now(), data: cache.data || null, promise: null };
      throw e;
    } finally {
      clearTimeout(timer);
    }
  })();
  cache.key = key;
  cache.promise = p;
  p.finally(() => {
    if (cache.promise === p) cache.promise = null;
  }).catch(() => {});
  return p;
}

function uniq(arr) {
  return [...new Set(arr)];
}

function normModality(m) {
  const s = String(m || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'text') return 'text';
  if (s === 'vision' || s.startsWith('image')) return 'image';
  if (s.startsWith('audio')) return 'audio';
  if (s.startsWith('video')) return 'video';
  if (s.includes('pdf')) return 'pdf';
  return s;
}

/** 把上游模型条目整理成“上游原始字段 + 常见客户端别名”的超集（多出来的字段客户端会忽略）。 */
export function enrichModelEntry(modelId, entry) {
  const base = {
    id: modelId,
    object: 'model',
    created: Number(entry?.created) || Math.floor(Date.now() / 1000),
    owned_by: 'secretary-pavilion',
  };
  if (!entry || typeof entry !== 'object') return base;
  const caps = entry.capabilities && typeof entry.capabilities === 'object' ? entry.capabilities : {};
  const limit = entry.limit && typeof entry.limit === 'object' ? entry.limit : {};
  const rawIn = Array.isArray(entry.modalities?.input) ? entry.modalities.input : entry.input_modalities || ['text'];
  const rawOut = Array.isArray(entry.modalities?.output) ? entry.modalities.output : entry.output_modalities || ['text'];
  const inputModalities = uniq(rawIn.map(normModality).filter(Boolean));
  const outputModalities = uniq(rawOut.map(normModality).filter(Boolean));
  const context = Number(limit.context ?? entry.context_length ?? 0) || null;
  const output = Number(limit.output ?? entry.max_output_tokens ?? 0) || null;
  const toolsSupported = entry.tool_call === true || caps.tools?.supported === true;
  const reasoningSupported = entry.reasoning === true || caps.reasoning?.supported === true;
  const efforts = Array.isArray(caps.reasoning?.effort) ? caps.reasoning.effort : undefined;
  const toolChoices = entry.api?.['chat-completions']?.capabilities?.tools?.choice;

  const supportedParams = [];
  const addParam = (p) => {
    if (!supportedParams.includes(p)) supportedParams.push(p);
  };
  if (toolsSupported) addParam('tools');
  if (toolsSupported && Array.isArray(toolChoices) && toolChoices.some((c) => c !== 'none')) addParam('tool_choice');
  if (reasoningSupported) {
    addParam('reasoning');
    addParam('reasoning_effort');
    addParam('include_reasoning');
  }
  if (caps.temperature !== false) addParam('temperature');
  if (caps.top_p !== false) addParam('top_p');
  if (caps.top_k) addParam('top_k');
  if (caps.structured_output) addParam('response_format');
  addParam('max_tokens');
  addParam('stop');

  const attachment = inputModalities.some((m) => m !== 'text');
  const architecture = {
    modality: `${inputModalities.join('+')}->${outputModalities.join('+')}`,
    input_modalities: inputModalities,
    output_modalities: outputModalities,
  };
  return {
    ...entry,
    ...base,
    ...(entry.id && entry.id !== modelId ? { upstream_id: entry.id } : {}),
    ...(context ? { context_length: context, context_window: context, max_input_tokens: context } : {}),
    ...(output ? { max_output_tokens: output } : {}),
    attachment,
    reasoning: reasoningSupported,
    tool_call: toolsSupported,
    input_modalities: inputModalities,
    output_modalities: outputModalities,
    architecture,
    supported_parameters: supportedParams,
    ...(efforts ? { reasoning_effort_levels: efforts, reasoning_efforts: efforts } : {}),
  };
}

/** 对外暴露的模型名 = SOUL.md 里自动识别的智能体名字；提供商 = 项目名。 */
export async function exposedModelId() {
  try {
    return (await agentName()) || PROJECT_NAME;
  } catch {
    return PROJECT_NAME;
  }
}

export async function isActiveModelId(id) {
  const wanted = String(id || '').trim();
  if (!wanted) return false;
  const exposed = await exposedModelId();
  const upstreamId = String(getConfig().upstream?.model || '');
  if (wanted === exposed || wanted.toLowerCase() === exposed.toLowerCase()) return true;
  if (upstreamId && (wanted === upstreamId || wanted.toLowerCase() === upstreamId.toLowerCase())) return true;
  return false;
}

/**
 * 返回代理暴露的模型对象：id/name = 智能体名，owned_by=秘书阁；
 * 能力元数据按配置的上游真模型从 /models 同步。上游不可达时退回最小对象。
 */
export async function proxyModelObject() {
  const cfg = getConfig();
  const upstreamId = String(cfg.upstream?.model || '');
  const exposedId = await exposedModelId();
  let entry = null;
  if (upstreamId) {
    try {
      const list = await fetchModels(activeUpstream());
      entry =
        list.find((m) => m && m.id === upstreamId) ||
        list.find((m) => m && m.canonical_id === upstreamId) ||
        list.find((m) => m && String(m.id || '').toLowerCase() === upstreamId.toLowerCase()) ||
        null;
    } catch {
      entry = null;
    }
  }
  const out = enrichModelEntry(exposedId, entry);
  out.name = exposedId;
  out.owned_by = PROJECT_NAME;
  out.provider = PROJECT_NAME;
  if (entry?.name && entry.name !== exposedId) out.upstream_name = String(entry.name);
  if (entry?.id && entry.id !== exposedId) out.upstream_id = String(entry.id);
  return out;
}
