import { createLogger } from '../util.js';

const log = createLogger('consciousness:schema');

export const SCHEMA_VERSION = 2;

const DDL = `
CREATE TABLE IF NOT EXISTS transcript_events (
  session_id TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  event_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_events_session ON transcript_events (session_id, seq);

CREATE TABLE IF NOT EXISTS session_nodes (
  session_key        TEXT PRIMARY KEY,
  current_session_id TEXT,
  archived_at        INTEGER,
  pinned_at          INTEGER,
  last_activity_at   INTEGER,
  end_id             TEXT,
  kind               TEXT
);

CREATE TABLE IF NOT EXISTS session_transcript_archives (
  session_id   TEXT PRIMARY KEY,
  session_key  TEXT,
  reason       TEXT,
  encoding     TEXT,
  archive_blob BLOB,
  archived_at  INTEGER,
  source_bytes INTEGER,
  event_count  INTEGER,
  sha256       TEXT
);

CREATE TABLE IF NOT EXISTS session_transcript_cold_archives (
  session_id     TEXT NOT NULL,
  generation     INTEGER NOT NULL,
  archive_name   TEXT,
  archive_sha256 TEXT,
  event_count    INTEGER,
  raw_bytes      INTEGER,
  archive_bytes  INTEGER,
  last_seq       INTEGER,
  archived_at    INTEGER,
  storage        TEXT,
  archive_blob   BLOB,
  PRIMARY KEY (session_id, generation)
);

CREATE TABLE IF NOT EXISTS session_transcript_index_state (
  session_id          TEXT PRIMARY KEY,
  indexed_seq         INTEGER,
  leaf_event_id       TEXT,
  needs_rebuild       INTEGER DEFAULT 0,
  active_event_count  INTEGER,
  updated_at          INTEGER
);

CREATE TABLE IF NOT EXISTS memory_index_sources (
  id     INTEGER PRIMARY KEY,
  path   TEXT NOT NULL,
  source TEXT NOT NULL,
  hash   TEXT NOT NULL,
  mtime  REAL NOT NULL,
  size   INTEGER NOT NULL,
  UNIQUE (path, source)
);

CREATE TABLE IF NOT EXISTS memory_index_chunks (
  chunk_rowid INTEGER PRIMARY KEY,
  id          TEXT NOT NULL UNIQUE,
  path        TEXT NOT NULL,
  source      TEXT NOT NULL,
  start_line  INTEGER NOT NULL,
  end_line    INTEGER NOT NULL,
  hash        TEXT NOT NULL,
  model       TEXT NOT NULL,
  text        TEXT NOT NULL,
  embedding   BLOB NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;

CREATE VIRTUAL TABLE IF NOT EXISTS memory_index_chunks_fts USING fts5(
  text,
  id UNINDEXED, path UNINDEXED, source UNINDEXED,
  model UNINDEXED, start_line UNINDEXED, end_line UNINDEXED,
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS memory_index_chunks_fts_after_delete
AFTER DELETE ON memory_index_chunks BEGIN
  DELETE FROM memory_index_chunks_fts WHERE rowid = OLD.chunk_rowid;
END;

CREATE TABLE IF NOT EXISTS memory_index_chunks_vec_rowids (
  rowid        INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT UNIQUE NOT NULL,
  chunk_id     INTEGER,
  chunk_offset INTEGER
);

CREATE TABLE IF NOT EXISTS memory_index_chunk_vectors (
  chunk_rowid INTEGER NOT NULL,
  model       TEXT NOT NULL,
  dims        INTEGER NOT NULL,
  embedding   BLOB NOT NULL,
  PRIMARY KEY (chunk_rowid, model)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_chunk_vectors_model ON memory_index_chunk_vectors (model);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_index_paths_fts USING fts5(
  path UNINDEXED, source UNINDEXED, tokenize='trigram'
);

CREATE TABLE IF NOT EXISTS memory_index_meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS state_kv (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_chunks_path_source ON memory_index_chunks (path, source);
CREATE INDEX IF NOT EXISTS idx_nodes_current_session ON session_nodes (current_session_id);
CREATE INDEX IF NOT EXISTS idx_events_created_at ON transcript_events (created_at);
`;

function tableExists(handle, name) {
  return Boolean(handle.prepare("SELECT 1 AS hit FROM sqlite_master WHERE name = ? AND type IN ('table','view')").get(name));
}

function columnsOf(handle, table) {
  try {
    return handle.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  } catch {
    return [];
  }
}

function renameIfExists(handle, from, to) {
  if (!tableExists(handle, from)) return false;
  if (tableExists(handle, to)) return false;
  handle.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
  return true;
}

/** v0/v1 → v2。幂等；事务内执行。 */
export function migrate(handle) {
  const current = Number(handle.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  if (current >= SCHEMA_VERSION) {
    // 结构已到位时仍保证所有表存在（修复半建库）
    handle.exec(DDL);
    return { from: current, to: current };
  }

  handle.exec('BEGIN IMMEDIATE');
  try {
    const cols = columnsOf(handle, 'transcript_events');
    const v1Events = cols.length > 0 && cols.includes('role');
    if (v1Events) {
      renameIfExists(handle, 'transcript_events', 'transcript_events_v1_backup');
      renameIfExists(handle, 'memory_index_chunks', 'memory_index_chunks_v1_backup');
      renameIfExists(handle, 'memory_index_sources', 'memory_index_sources_v1_backup');
      handle.exec(DDL);
      const rows = handle
        .prepare('SELECT session_id, seq, role, event_json, created_at FROM transcript_events_v1_backup')
        .all();
      const insert = handle.prepare(
        'INSERT OR IGNORE INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
      );
      for (const row of rows) {
        let content = '';
        try {
          content = JSON.parse(row.event_json)?.text ?? '';
        } catch {
          content = '';
        }
        insert.run(row.session_id, row.seq, JSON.stringify({ type: row.role, content }), row.created_at ?? 0);
      }
      if (rows.length) log.info(`v1 事件迁移 ${rows.length} 条`);
    } else {
      // 无 v1 事件表（或已是 v2 结构）：旧索引表仍按需备份后建新表
      renameIfExists(handle, 'memory_index_chunks', 'memory_index_chunks_v1_backup');
      renameIfExists(handle, 'memory_index_sources', 'memory_index_sources_v1_backup');
      handle.exec(DDL);
    }
    handle.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    handle.exec('COMMIT');
    log.info(`schema 迁移完成 v${current} → v${SCHEMA_VERSION}`);
  } catch (e) {
    try {
      handle.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw e;
  }
  return { from: current, to: SCHEMA_VERSION };
}

export function ensureSchema(handle) {
  handle.exec(DDL);
}
