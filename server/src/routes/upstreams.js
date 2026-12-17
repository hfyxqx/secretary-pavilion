import { getConfig, updateConfig, upstreamApiKey } from '../config.js';
import { genId, readJSON, sendError, sendJSON } from '../util.js';

const MAX_UPSTREAMS = 100;

function maskEntry(entry) {
  return {
    id: entry.id,
    name: entry.name || entry.id,
    baseUrl: entry.baseUrl || '',
    model: entry.model || '',
    apiKey: entry.apiKey ? '******' : '',
    keySet: Boolean(upstreamApiKey(entry)),
    apiKeyEnv: entry.apiKeyEnv || '',
    forceModel: entry.forceModel !== false,
    extraHeaders: entry.extraHeaders && typeof entry.extraHeaders === 'object' ? entry.extraHeaders : {},
  };
}

function listing() {
  const cfg = getConfig();
  return {
    defaultId: cfg.defaultUpstreamId || (cfg.upstreams?.[0]?.id ?? ''),
    upstreams: (cfg.upstreams || []).map(maskEntry),
  };
}

function sanitizeHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [k, v] of Object.entries(input)) {
    if (typeof k === 'string' && k.trim() && v !== undefined && v !== null) out[k.trim()] = String(v);
  }
  return out;
}

export async function upstreamsRoutes(req, res, url) {
  if (!url.pathname.startsWith('/v1/admin/upstreams')) return false;

  if (url.pathname === '/v1/admin/upstreams' && req.method === 'GET') {
    sendJSON(res, 200, { ok: true, ...listing() });
    return true;
  }

  if (url.pathname === '/v1/admin/upstreams' && req.method === 'PUT') {
    const body = await readJSON(req).catch(() => ({}));
    const input = Array.isArray(body.upstreams) ? body.upstreams : null;
    if (!input || !input.length) {
      sendError(res, 400, 'upstreams 必须是非空数组', 'invalid_request_error');
      return true;
    }
    if (input.length > MAX_UPSTREAMS) {
      sendError(res, 400, `upstreams 最多 ${MAX_UPSTREAMS} 条`, 'invalid_request_error');
      return true;
    }
    const existingById = new Map((getConfig().upstreams || []).map((u) => [u.id, u]));
    const seen = new Set();
    const next = [];
    for (let i = 0; i < input.length; i += 1) {
      const raw = input[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        sendError(res, 400, `第 ${i + 1} 条配置格式不对`, 'invalid_request_error');
        return true;
      }
      const baseUrl = String(raw.baseUrl ?? '').trim();
      const model = String(raw.model ?? '').trim();
      if (!baseUrl || !model) {
        sendError(res, 400, `第 ${i + 1} 条缺少服务地址或模型名称`, 'invalid_request_error');
        return true;
      }
      let id = String(raw.id ?? '').trim();
      if (!id) id = genId('up');
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) {
        sendError(res, 400, `第 ${i + 1} 条 id 非法`, 'invalid_request_error');
        return true;
      }
      if (seen.has(id)) {
        sendError(res, 400, `第 ${i + 1} 条 id 重复: ${id}`, 'invalid_request_error');
        return true;
      }
      seen.add(id);
      const prev = existingById.get(id);
      const rawKey = raw.apiKey;
      const keepExisting = rawKey === undefined || rawKey === null || rawKey === '******' || rawKey === '';
      const apiKey = keepExisting ? String(prev?.apiKey || '') : String(rawKey);
      const apiKeyEnv = raw.apiKeyEnv === undefined ? String(prev?.apiKeyEnv ?? (i === 0 ? 'UPSTREAM_API_KEY' : '')) : String(raw.apiKeyEnv || '');
      const name = String(raw.name ?? prev?.name ?? (i === 0 ? '默认主 API' : `备用 API ${i}`)).trim().slice(0, 80) || id;
      next.push({
        id,
        name,
        baseUrl,
        model,
        apiKey,
        apiKeyEnv,
        forceModel: raw.forceModel === undefined ? (prev?.forceModel !== false) : raw.forceModel !== false,
        extraHeaders: raw.extraHeaders === undefined ? (prev?.extraHeaders && typeof prev.extraHeaders === 'object' ? prev.extraHeaders : {}) : sanitizeHeaders(raw.extraHeaders),
      });
    }
    const defaultId = body.defaultId ? String(body.defaultId) : next[0].id;
    if (!next.some((u) => u.id === defaultId)) {
      sendError(res, 400, `defaultId 不在列表中: ${defaultId}`, 'invalid_request_error');
      return true;
    }
    await updateConfig({ upstreams: next, defaultUpstreamId: defaultId });
    sendJSON(res, 200, { ok: true, ...listing() });
    return true;
  }

  sendError(res, 404, `未知上游配置接口: ${req.method} ${url.pathname}`, 'not_found');
  return true;
}
