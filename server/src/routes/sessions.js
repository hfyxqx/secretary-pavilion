import { getRegistry, getSession, listSessions } from '../store.js';
import { sendError, sendJSON, sha256Equal } from '../util.js';
import { getConfig } from '../config.js';
import * as sessionNodes from '../consciousness/sessionNodes.js';

export async function sessionRoutes(req, res, url) {
  if (url.pathname === '/v1/health' && req.method === 'GET') {
    const base = { ok: true, uptime: process.uptime() };
    const cfg = getConfig();
    const auth = String(req.headers?.authorization || '');
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    const authed = !cfg.authToken || Boolean(m && sha256Equal(m[1].trim(), cfg.authToken));
    if (!authed) {
      sendJSON(res, 200, base);
      return true;
    }
    const registry = getRegistry();
    const now = Date.now();
    const ends = {};
    for (const [id, e] of Object.entries(registry.ends || {})) {
      ends[id] = { name: e.name, lastSeen: e.lastSeen, online: now - (e.lastSeen || 0) < 90000 };
    }
    sendJSON(res, 200, { ...base, ends });
    return true;
  }

  const agentId = String(req.agentAuth || '');
  if (url.pathname === '/v1/sessions' && req.method === 'GET') {
    const all = await listSessions();
    const nodeMap = new Map(sessionNodes.allNodes().map((n) => [n.current_session_id, n]));
    const sessions = [];
    for (const item of all) {
      const node = nodeMap.get(item.id) || null;
      if (agentId) {
        const ends = Array.isArray(item.ends) ? item.ends : Object.keys(item.ends || {});
        if (!ends.includes(agentId) && node?.end_id !== agentId) continue;
      }
      item.sessionKey = node?.session_key || null;
      item.archived = Boolean(node?.archived_at);
      item.pinned = Boolean(node?.pinned_at);
      item.lastActivityAt = node?.last_activity_at || item.updatedAt;
      item.kind = node?.kind || 'chat';
      sessions.push(item);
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
    if (agentId) {
      const ends = Object.keys(session.ends || {});
      if (!ends.includes(agentId) && node?.end_id !== agentId) {
        sendError(res, 404, '会话不存在', 'not_found');
        return true;
      }
    }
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
