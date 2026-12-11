import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createLogger, readFileIfExists } from '../util.js';
import * as db from './db.js';

const log = createLogger('consciousness:transcript');

export async function appendTurn({ sessionId, endId, userMsg, assistantMsg, at = Date.now() }) {
  if (!db.isReady() || !sessionId) return { ok: false, events: 0 };
  const d = db.getDb();
  try {
    d.prepare(
      `INSERT INTO sessions (session_id, end_id, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at`,
    ).run(sessionId, endId || null, at, at);
    const row = d.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM transcript_events WHERE session_id = ?').get(sessionId);
    let seq = Number(row?.seq || 0);
    const insert = d.prepare(
      'INSERT INTO transcript_events (session_id, seq, role, event_json, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    let events = 0;
    if (userMsg && String(userMsg).trim()) {
      insert.run(sessionId, ++seq, 'user', JSON.stringify({ text: String(userMsg) }), at);
      events += 1;
    }
    if (assistantMsg && String(assistantMsg).trim()) {
      insert.run(sessionId, ++seq, 'assistant', JSON.stringify({ text: String(assistantMsg) }), at);
      events += 1;
    }
    return { ok: true, events };
  } catch (e) {
    log.warn('会话事件入库失败:', e.message);
    return { ok: false, events: 0, error: e.message };
  }
}

export function listUnarchivedSessions() {
  if (!db.isReady()) return [];
  return db
    .getDb()
    .prepare(
      `SELECT s.session_id AS sessionId, s.end_id AS endId, s.created_at AS createdAt
       FROM sessions s
       WHERE s.archived_at IS NULL
         AND EXISTS (SELECT 1 FROM transcript_events e WHERE e.session_id = s.session_id AND e.archived_at IS NULL)
       ORDER BY s.created_at ASC`,
    )
    .all();
}

export function eventsFor(sessionId) {
  if (!db.isReady()) return [];
  return db
    .getDb()
    .prepare(
      'SELECT seq, role, event_json AS eventJson, created_at AS createdAt FROM transcript_events WHERE session_id = ? ORDER BY seq ASC',
    )
    .all(sessionId)
    .map((row) => {
      let text = '';
      try {
        text = JSON.parse(row.eventJson).text || '';
      } catch {
        text = '';
      }
      return { seq: row.seq, role: row.role, text, createdAt: row.createdAt };
    });
}

export function markArchived(sessionId, exportPath) {
  if (!db.isReady()) return;
  const now = Date.now();
  const d = db.getDb();
  d.prepare('UPDATE sessions SET archived_at = ?, exported_at = ?, export_path = ? WHERE session_id = ?').run(
    now,
    now,
    exportPath || null,
    sessionId,
  );
  d.prepare('UPDATE transcript_events SET archived_at = ? WHERE session_id = ?').run(now, sessionId);
}

export async function backfillSessions(sessionsDir) {
  if (!db.isReady()) return { imported: 0, skipped: 0 };
  const d = db.getDb();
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
    const exists = d.prepare('SELECT 1 AS hit FROM sessions WHERE session_id = ?').get(session.id);
    if (exists) {
      skipped += 1;
      continue;
    }
    d.prepare(
      'INSERT OR IGNORE INTO sessions (session_id, end_id, created_at, updated_at, fingerprint) VALUES (?, ?, ?, ?, ?)',
    ).run(session.id, Object.keys(session.ends || {})[0] || null, session.createdAt || null, session.updatedAt || null, session.fingerprint || null);
    const insert = d.prepare(
      'INSERT OR IGNORE INTO transcript_events (session_id, seq, role, event_json, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    let seq = 0;
    for (const m of session.messages || []) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      if (typeof m.content !== 'string' || !m.content.trim()) continue;
      insert.run(session.id, ++seq, m.role, JSON.stringify({ text: m.content }), m.createdAt || null);
    }
    imported += 1;
  }
  log.info(`会话回填完成 imported=${imported} skipped=${skipped}`);
  return { imported, skipped };
}
