import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { useTempData } from './helpers.mjs';

const dataDir = useTempData();

test('v1 → v2 迁移：role 列转 event_json.type，幂等', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(path.join(dataDir, 'state'), { recursive: true });
  const file = path.join(dataDir, 'state', 'migrate.sqlite');

  const v1 = new DatabaseSync(file);
  v1.exec(`
    CREATE TABLE transcript_events (
      session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL,
      event_json TEXT NOT NULL, created_at INTEGER, archived_at INTEGER,
      PRIMARY KEY (session_id, seq));
    CREATE TABLE memory_index_sources (id INTEGER PRIMARY KEY, path TEXT, source TEXT, hash TEXT, mtime REAL, size INTEGER);
    CREATE TABLE memory_index_chunks (id TEXT PRIMARY KEY, source_id INTEGER, seq INTEGER, start_line INTEGER, end_line INTEGER, hash TEXT, text TEXT);
  `);
  v1.prepare('INSERT INTO transcript_events VALUES (?,?,?,?,?,?)').run(
    's1', 1, 'user', JSON.stringify({ text: '你好' }), 1, null,
  );
  v1.close();

  const { migrate, SCHEMA_VERSION } = await import('../src/consciousness/schema.js');
  const db = new DatabaseSync(file);
  const r = migrate(db);
  assert.equal(r.to, SCHEMA_VERSION);
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 2);
  const row = db.prepare('SELECT event_json FROM transcript_events WHERE session_id = ?').get('s1');
  const evt = JSON.parse(row.event_json);
  assert.equal(evt.type, 'user');
  assert.equal(evt.content, '你好');
  // 旧表保留备份
  assert.ok(db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE name='transcript_events_v1_backup'").get());
  assert.ok(db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE name='memory_index_chunks_v1_backup'").get());
  // 幂等
  migrate(db);
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 2);
  db.close();
});

test('全新库直接建 v2：FTS5(trigram) 与触发器存在', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { migrate } = await import('../src/consciousness/schema.js');
  const db = new DatabaseSync(':memory:');
  migrate(db);
  const fts = db.prepare("SELECT name FROM sqlite_master WHERE name='memory_index_chunks_fts'").get();
  assert.ok(fts);
  const trig = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE name='memory_index_chunks_fts_after_delete'").get();
  assert.ok(trig);
  db.close();
});
