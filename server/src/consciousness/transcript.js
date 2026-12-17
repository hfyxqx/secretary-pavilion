import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createLogger, readFileIfExists } from '../util.js';
import * as db from './db.js';
import * as nodes from './sessionNodes.js';

const log = createLogger('consciousness:transcript');

function parseEventRow(row) {
  let type = 'user';
  let content = '';
  try {
    const evt = JSON.parse(row.event_json);
    type = evt.type || evt.role || 'user';
    content = String(evt.content ?? evt.text ?? '');
  } catch {
    content = '';
  }
  return { seq: Number(row.seq), type, content, createdAt: Number(row.created_at) || 0 };
}

function refreshIndexState(h, sessionId, { dirty = false } = {}) {
  const row = h.prepare('SELECT COUNT(*) AS n FROM transcript_events WHERE session_id = ?').get(sessionId);
  h.prepare(
    `INSERT INTO session_transcript_index_state (session_id, indexed_seq, needs_rebuild, active_event_count, updated_at)
     VALUES (?, 0, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       needs_rebuild = CASE WHEN excluded.needs_rebuild = 1 THEN 1 ELSE needs_rebuild END,
       active_event_count = excluded.active_event_count, updated_at = excluded.updated_at`,
  ).run(sessionId, dirty ? 1 : 0, Number(row?.n || 0), Date.now());
}

export async function appendTurn({ sessionId, sessionKey, endId, userMsg, assistantMsg, at = Date.now(), kind = 'chat' }) {
  if (!db.isReady() || !sessionId) return { ok: false, events: 0 };
  const key = nodes.sessionKeyFor({ sessionId, endId, kind, key: sessionKey });
  const h = db.getDb();
  try {
    nodes.upsertNode({ sessionKey: key, currentSessionId: sessionId, endId, kind, at });
    nodes.clearNodeArchived(key);
    const row = h.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM transcript_events WHERE session_id = ?').get(sessionId);
    let seq = Number(row?.seq || 0);
    const insert = h.prepare(
      'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
    );
    let events = 0;
    if (userMsg && String(userMsg).trim()) {
      insert.run(sessionId, ++seq, JSON.stringify({ type: 'user', content: String(userMsg) }), at);
      events += 1;
    }
    if (assistantMsg && String(assistantMsg).trim()) {
      insert.run(sessionId, ++seq, JSON.stringify({ type: 'assistant', content: String(assistantMsg) }), at);
      events += 1;
    }
    refreshIndexState(h, sessionId);
    return { ok: true, events, sessionKey: key };
  } catch (e) {
    log.warn('会话事件入库失败:', e.message);
    return { ok: false, events: 0, error: e.message };
  }
}

export function appendEvent({ sessionId, sessionKey, endId, type = 'user', content, at = Date.now(), kind = 'chat' }) {
  if (!db.isReady() || !sessionId) return null;
  const key = nodes.sessionKeyFor({ sessionId, endId, kind, key: sessionKey });
  const h = db.getDb();
  nodes.upsertNode({ sessionKey: key, currentSessionId: sessionId, endId, kind, at });
  nodes.clearNodeArchived(key);
  const row = h.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM transcript_events WHERE session_id = ?').get(sessionId);
  const seq = Number(row?.seq || 0) + 1;
  h.prepare('INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)').run(
    sessionId,
    seq,
    JSON.stringify({ type, content: String(content ?? '') }),
    at,
  );
  refreshIndexState(h, sessionId);
  return { seq, sessionKey: key };
}

export function eventsFor(sessionId, { sinceSeq = 0 } = {}) {
  if (!db.isReady()) return [];
  return db
    .getDb()
    .prepare(
      'SELECT seq, event_json, created_at FROM transcript_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC',
    )
    .all(sessionId, sinceSeq)
    .map(parseEventRow);
}

export function eventsAfter(sessionId, seq) {
  return eventsFor(sessionId, { sinceSeq: seq });
}

export function hasEvents(sessionId) {
  if (!db.isReady()) return false;
  return Boolean(db.getDb().prepare('SELECT 1 AS hit FROM transcript_events WHERE session_id = ? LIMIT 1').get(sessionId));
}

export function activeEventCount(sessionId) {
  if (!db.isReady()) return 0;
  return Number(db.getDb().prepare('SELECT COUNT(*) AS n FROM transcript_events WHERE session_id = ?').get(sessionId)?.n || 0);
}

/** 清单 4.3：无事件 且 无活跃节点 且（有归档须 reason='deleted'）。 */
export function isDeadSession(sessionId) {
  if (!db.isReady()) return false;
  const h = db.getDb();
  if (h.prepare('SELECT 1 AS hit FROM transcript_events WHERE session_id = ? LIMIT 1').get(sessionId)) return false;
  const node = h.prepare('SELECT archived_at FROM session_nodes WHERE current_session_id = ?').get(sessionId);
  if (node && node.archived_at == null) return false;
  const deleted = h
    .prepare("SELECT 1 AS hit FROM session_transcript_archives WHERE session_id = ? AND reason = 'deleted'")
    .get(sessionId);
  return Boolean(deleted);
}

export function listUnarchivedSessions() {
  if (!db.isReady()) return [];
  return db
    .getDb()
    .prepare(
      `SELECT n.current_session_id AS sessionId, n.session_key AS sessionKey, n.end_id AS endId,
              n.last_activity_at AS lastActivityAt, n.pinned_at AS pinnedAt, n.kind AS kind
       FROM session_nodes n
       WHERE n.archived_at IS NULL AND n.current_session_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM transcript_events e WHERE e.session_id = n.current_session_id)
       ORDER BY n.last_activity_at ASC`,
    )
    .all();
}

export function markArchived(sessionId, exportPath, at = Date.now()) {
  if (!db.isReady()) return;
  const h = db.getDb();
  h.prepare('UPDATE session_nodes SET archived_at = ? WHERE current_session_id = ?').run(at, sessionId);
  h.prepare('UPDATE session_transcript_index_state SET updated_at = ? WHERE session_id = ?').run(at, sessionId);
  void exportPath;
}

export async function backfillSessions(sessionsDir) {
  if (!db.isReady()) return { imported: 0, skipped: 0 };
  const h = db.getDb();
  let files = [];
  try {
    files = await fs.readdir(sessionsDir);
  } catch {
    return { imported: 0, skipped: 0 };
  }
  let imported = 0;
  let skipped = 0;
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const text = await readFileIfExists(path.join(sessionsDir, file));
    if (!text) continue;
    let session;
    try {
      session = JSON.parse(text);
    } catch {
      continue;
    }
    if (!session?.id) {
      skipped += 1;
      continue;
    }
    if (h.prepare('SELECT 1 AS hit FROM session_nodes WHERE current_session_id = ?').get(session.id)) {
      skipped += 1;
      continue;
    }
    const endId = Object.keys(session.ends || {})[0] || 'unknown';
    const sessionKey = nodes.sessionKeyFor({ sessionId: session.id, endId });
    nodes.upsertNode({ sessionKey, currentSessionId: session.id, endId, at: session.updatedAt || Date.now() });
    const insert = h.prepare(
      'INSERT OR IGNORE INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
    );
    let seq = 0;
    for (const m of session.messages || []) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      if (typeof m.content !== 'string' || !m.content.trim()) continue;
      insert.run(session.id, ++seq, JSON.stringify({ type: m.role, content: m.content }), m.createdAt || null);
    }
    refreshIndexState(h, session.id);
    imported += 1;
  }
  log.info(`会话回填完成 imported=${imported} skipped=${skipped}`);
  return { imported, skipped };
}
