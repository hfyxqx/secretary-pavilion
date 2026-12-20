import { readJSON, sendError, sendJSON } from '../util.js';

export async function recycleRoutes(req, res, url) {
  if (!url.pathname.startsWith('/v1/admin/recycle-bin')) return false;

  if (url.pathname === '/v1/admin/recycle-bin' && req.method === 'GET') {
    try {
      const recycle = await import('../recycleBin.js');
      sendJSON(res, 200, await recycle.listRecycleBin());
    } catch (e) {
      sendError(res, 500, e instanceof Error ? e.message : String(e));
    }
    return true;
  }

  if (url.pathname === '/v1/admin/recycle-bin/settings' && req.method === 'PUT') {
    const body = await readJSON(req).catch(() => ({}));
    try {
      const recycle = await import('../recycleBin.js');
      const out = await recycle.setRecycleSettings({ retentionDays: body.retentionDays });
      if (!out.ok) {
        sendError(res, 400, out.error || '保存失败', 'invalid_request_error');
        return true;
      }
      sendJSON(res, 200, { ok: true, ...out });
    } catch (e) {
      sendError(res, 500, e instanceof Error ? e.message : String(e));
    }
    return true;
  }

  if (url.pathname === '/v1/admin/recycle-bin/restore' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    try {
      const recycle = await import('../recycleBin.js');
      const out = await recycle.restoreBackup(body.name);
      if (!out.ok) {
        sendError(res, 400, out.error || '还原失败', 'invalid_request_error');
        return true;
      }
      sendJSON(res, 200, out);
    } catch (e) {
      sendError(res, 500, e instanceof Error ? e.message : String(e));
    }
    return true;
  }

  if (url.pathname === '/v1/admin/recycle-bin/purge' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    try {
      const recycle = await import('../recycleBin.js');
      const out = await recycle.purgeBackup(body.name);
      if (!out.ok) {
        sendError(res, 400, out.error || '删除失败', 'invalid_request_error');
        return true;
      }
      sendJSON(res, 200, out);
    } catch (e) {
      sendError(res, 500, e instanceof Error ? e.message : String(e));
    }
    return true;
  }

  return false;
}
