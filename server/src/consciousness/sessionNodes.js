import * as db from './db.js';

/**
 * 逻辑键：优先调用方显式传入（未来 /new 轮换用）；
 * 默认按会话实例唯一（session:<id>），避免同一端的多个会话互相覆盖节点。
 */
export function sessionKeyFor({ sessionId, endId, kind = 'chat', key } = {}) {
  if (key) return String(key);
  if (sessionId) return `session:${sessionId}`;
  return `end:${endId || 'unknown'}:${kind}`;
}

export function upsertNode({ sessionKey, currentSessionId, endId, kind = 'chat', at = Date.now() }) {
  const h = db.getDb();
  if (!h) return null;
  h.prepare(
    `INSERT INTO session_nodes (session_key, current_session_id, last_activity_at, end_id, kind)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       current_session_id = excluded.current_session_id,
       last_activity_at = excluded.last_activity_at,
       end_id = COALESCE(excluded.end_id, end_id),
       kind = COALESCE(excluded.kind, kind)`,
  ).run(sessionKey, currentSessionId, at, endId || null, kind);
  return getNode(sessionKey);
}

export function touchNode(sessionKey, at = Date.now()) {
  const h = db.getDb();
  if (!h || !sessionKey) return;
  h.prepare('UPDATE session_nodes SET last_activity_at = ? WHERE session_key = ?').run(at, sessionKey);
}

export function getNode(sessionKey) {
  const h = db.getDb();
  if (!h) return null;
  return h.prepare('SELECT * FROM session_nodes WHERE session_key = ?').get(sessionKey) || null;
}

export function nodeBySessionId(sessionId) {
  const h = db.getDb();
  if (!h) return null;
  return h.prepare('SELECT * FROM session_nodes WHERE current_session_id = ?').get(sessionId) || null;
}

export function allNodes() {
  const h = db.getDb();
  if (!h) return [];
  return h.prepare('SELECT * FROM session_nodes ORDER BY last_activity_at ASC').all();
}

export function pinNode(sessionKey, pinned) {
  const h = db.getDb();
  if (!h) return false;
  h.prepare('UPDATE session_nodes SET pinned_at = ? WHERE session_key = ?').run(pinned ? Date.now() : null, sessionKey);
  return true;
}

export function markNodeArchived(sessionKey, at = Date.now()) {
  const h = db.getDb();
  if (!h) return false;
  h.prepare('UPDATE session_nodes SET archived_at = ? WHERE session_key = ?').run(at, sessionKey);
  return true;
}

export function clearNodeArchived(sessionKey) {
  const h = db.getDb();
  if (!h) return false;
  h.prepare('UPDATE session_nodes SET archived_at = NULL WHERE session_key = ?').run(sessionKey);
  return true;
}
