import path from 'node:path';
import { createLogger, ensureDir } from '../util.js';
import * as store from './store.js';

const log = createLogger('consciousness:db');

const DDL = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  end_id TEXT,
  created_at INTEGER,
  updated_at INTEGER,
  fingerprint TEXT,
  exported_at INTEGER,
  archived_at INTEGER,
  export_path TEXT
);
CREATE TABLE IF NOT EXISTS transcript_events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  event_json TEXT NOT NULL,
  created_at INTEGER,
  archived_at INTEGER,
  PRIMARY KEY (session_id, seq)
);
CREATE TABLE IF NOT EXISTS memory_index_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  source TEXT NOT NULL,
  hash TEXT,
  mtime REAL,
  size INTEGER,
  UNIQUE (path, source)
);
CREATE TABLE IF NOT EXISTS memory_index_chunks (
  id TEXT PRIMARY KEY,
  source_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  start_line INTEGER,
  end_line INTEGER,
  hash TEXT,
  text TEXT,
  FOREIGN KEY (source_id) REFERENCES memory_index_sources (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_chunks_source ON memory_index_chunks (source_id);
CREATE TABLE IF NOT EXISTS state_kv (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at INTEGER
);
`;

let handle = null;
let ready = false;
let reason = '';
let stmts = null;

function prepareStatements() {
  stmts = {
    kvGet: handle.prepare('SELECT value FROM state_kv WHERE key = ?'),
    kvSet: handle.prepare(
      'INSERT INTO state_kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ),
  };
}

export async function open() {
  if (handle) return { ready, reason };
  const file = store.dbFile();
  await ensureDir(path.dirname(file));
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch (e) {
    ready = false;
    reason = `node:sqlite 不可用（需要 Node >= 24）: ${e.message}`;
    log.warn(reason);
    return { ready, reason };
  }
  try {
    handle = new DatabaseSync(file);
    try {
      handle.exec('PRAGMA journal_mode = WAL;');
    } catch {
      handle.exec('PRAGMA journal_mode = DELETE;');
    }
    handle.exec('PRAGMA synchronous = NORMAL;');
    handle.exec('PRAGMA busy_timeout = 5000;');
    handle.exec('PRAGMA foreign_keys = ON;');
    handle.exec(DDL);
    prepareStatements();
    ready = true;
    log.info(`状态库已打开 ${file}`);
  } catch (e) {
    ready = false;
    reason = `状态库打开失败: ${e.message}`;
    log.warn(reason);
  }
  return { ready, reason };
}

export function getDb() {
  return ready ? handle : null;
}

export function isReady() {
  return ready;
}

export function status() {
  return { ready, reason, file: store.dbFile() };
}

export function kvGet(key) {
  if (!ready || !stmts) return null;
  const row = stmts.kvGet.get(key);
  return row ? row.value : null;
}

export function kvSet(key, value) {
  if (!ready || !stmts) return false;
  stmts.kvSet.run(key, String(value), Date.now());
  return true;
}
