import { adapterContext, activeAdapterId, describeAll, getAdapter, listAdapters } from '../vaultAdapters/index.js';
import { sendError, sendJSON } from '../util.js';

export async function vaultAdaptersRoutes(req, res, url) {
  if (!url.pathname.startsWith('/v1/admin/vault-adapters')) return false;
  const ctx = adapterContext();

  if (url.pathname === '/v1/admin/vault-adapters' && req.method === 'GET') {
    sendJSON(res, 200, await describeAll(ctx));
    return true;
  }

  const m = /^\/v1\/admin\/vault-adapters\/([^/]+)\/(prepare|open)$/.exec(url.pathname);
  if (m && req.method === 'POST') {
    const id = decodeURIComponent(m[1]);
    const action = m[2];
    let adapter;
    try {
      adapter = getAdapter(id);
    } catch (e) {
      sendError(res, 404, e.message, 'not_found');
      return true;
    }
    if (typeof adapter[action] !== 'function') {
      sendError(res, 404, `适配器「${id}」不支持 ${action}`, 'not_found');
      return true;
    }
    try {
      const out = await adapter[action](ctx);
      if (!out || typeof out !== 'object') {
        sendError(res, 500, `适配器「${id}」返回了无效结果`);
        return true;
      }
      if (out.ok === false) {
        sendJSON(res, 200, { adapter: { id: adapter.id, label: adapter.label }, ...out });
        return true;
      }
      const info = listAdapters().find((a) => a.id === adapter.id);
      sendJSON(res, 200, { ok: true, adapter: { ...(info || { id: adapter.id }), active: adapter.id === activeAdapterId() }, ...out });
    } catch (e) {
      sendError(res, 500, e instanceof Error ? e.message : String(e));
    }
    return true;
  }

  return false;
}
