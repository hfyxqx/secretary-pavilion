import path from 'node:path';
import { createLogger, ensureDir } from '../util.js';
import * as store from './store.js';
import { migrate } from './schema.js';

const log = createLogger('consciousness:db');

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
    metaGet: handle.prepare('SELECT value FROM memory_index_meta WHERE key = ?'),
    metaSet: handle.prepare(
      'INSERT INTO memory_index_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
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
    handle = new DatabaseSync(file, { allowExtension: true });
    try {
      handle.exec('PRAGMA journal_mode = WAL;');
    } catch {
      handle.exec('PRAGMA journal_mode = DELETE;');
    }
    handle.exec('PRAGMA synchronous = NORMAL;');
    handle.exec('PRAGMA busy_timeout = 5000;');
    handle.exec('PRAGMA foreign_keys = ON;');
    migrate(handle);
    prepareStatements();
    ready = true;
    log.info(`状态库已打开 ${file} (schema v2)`);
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

/** 同步事务：BEGIN IMMEDIATE / COMMIT / ROLLBACK。 */
export function transaction(fn) {
  if (!ready) throw new Error('状态库不可用');
  handle.exec('BEGIN IMMEDIATE');
  try {
    const result = fn(handle);
    handle.exec('COMMIT');
    return result;
  } catch (e) {
    try {
      handle.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw e;
  }
}

/**
 * 进程内写锁：重建索引等长时间异步任务与聊天入库互斥。
 * 数据库调用本身是同步的，锁的作用是串行化“异步准备 + 同步换表”的组合操作。
 */
let writeChain = Promise.resolve();
export function withWriteLock(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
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

export function metaGet(key) {
  if (!ready || !stmts) return null;
  const row = stmts.metaGet.get(key);
  return row ? row.value : null;
}

export function metaSet(key, value) {
  if (!ready || !stmts) return false;
  stmts.metaSet.run(key, String(value));
  return true;
}
