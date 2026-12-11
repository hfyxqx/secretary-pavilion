import { getRegistry, getSession, listSessions } from '../store.js';
import { sendError, sendJSON } from '../util.js';
import * as sessionNodes from '../consciousness/sessionNodes.js';

export async function sessionRoutes(req, res, url) {
  if (url.pathname === '/v1/health' && req.method === 'GET') {
    const registry = getRegistry();
    const now = Date.now();
    const ends = {};
    for (const [id, e] of Object.entries(registry.ends || {})) {
      ends[id] = { name: e.name, lastSeen: e.lastSeen, online: now - (e.lastSeen || 0) < 90000 };
    }
    sendJSON(res, 200, { ok: true, uptime: process.uptime(), ends });
    return true;
  }

  if (url.pathname === '/v1/sessions' && req.method === 'GET') {
    const sessions = await listSessions();
    for (const item of sessions) {
      const node = sessionNodes.nodeBySessionId(item.id);
      item.sessionKey = node?.session_key || null;
      item.archived = Boolean(node?.archived_at);
      item.pinned = Boolean(node?.pinned_at);
      item.lastActivityAt = node?.last_activity_at || item.updatedAt;
      item.kind = node?.kind || 'chat';
    }
    sendJSON(res, 200, { sessions });
    return true;
  }

  const m = /^\/v1\/sessions\/([^/]+)$/.exec(url.pathname);
  if (m && req.method === 'GET') {
    const session = await getSession(decodeURIComponent(m[1]));
    if (!session) {
      sendError(res, 404, '会话不存在', 'not_found');
      return true;
    }
    const node = sessionNodes.nodeBySessionId(session.id);
    sendJSON(res, 200, {
      session,
      meta: node
        ? { sessionKey: node.session_key, archived: Boolean(node.archived_at), pinned: Boolean(node.pinned_at), kind: node.kind }
        : null,
    });
    return true;
  }

  return false;
}
