import * as db from './db.js';

// 预编译语句按数据库句柄缓存（同一进程反复调用不再每次 prepare）
const stmtCache = new WeakMap();
function prep(sql) {
  const h = db.getDb();
  if (!h) return null;
  let map = stmtCache.get(h);
  if (!map) {
    map = new Map();
    stmtCache.set(h, map);
  }
  let stmt = map.get(sql);
  if (!stmt) {
    stmt = h.prepare(sql);
    map.set(sql, stmt);
  }
  return stmt;
}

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
  const stmt = prep(
    `INSERT INTO session_nodes (session_key, current_session_id, last_activity_at, end_id, kind)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       current_session_id = excluded.current_session_id,
       last_activity_at = excluded.last_activity_at,
       end_id = COALESCE(excluded.end_id, end_id),
       kind = COALESCE(excluded.kind, kind)`,
  );
  if (!stmt) return null;
  stmt.run(sessionKey, currentSessionId, at, endId || null, kind);
  return getNode(sessionKey);
}

export function touchNode(sessionKey, at = Date.now()) {
  if (!sessionKey) return;
  prep('UPDATE session_nodes SET last_activity_at = ? WHERE session_key = ?')?.run(at, sessionKey);
}

export function getNode(sessionKey) {
  return prep('SELECT * FROM session_nodes WHERE session_key = ?')?.get(sessionKey) || null;
}

export function nodeBySessionId(sessionId) {
  return prep('SELECT * FROM session_nodes WHERE current_session_id = ?')?.get(sessionId) || null;
}

export function allNodes() {
  return prep('SELECT * FROM session_nodes ORDER BY last_activity_at ASC')?.all() || [];
}

export function pinNode(sessionKey, pinned) {
  const stmt = prep('UPDATE session_nodes SET pinned_at = ? WHERE session_key = ?');
  if (!stmt) return false;
  stmt.run(pinned ? Date.now() : null, sessionKey);
  return true;
}

export function markNodeArchived(sessionKey, at = Date.now()) {
  const stmt = prep('UPDATE session_nodes SET archived_at = ? WHERE session_key = ?');
  if (!stmt) return false;
  stmt.run(at, sessionKey);
  return true;
}

export function clearNodeArchived(sessionKey) {
  const stmt = prep('UPDATE session_nodes SET archived_at = NULL WHERE session_key = ?');
  if (!stmt) return false;
  stmt.run(sessionKey);
  return true;
}
