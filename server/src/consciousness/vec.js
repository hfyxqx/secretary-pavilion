import path from 'node:path';
import { promises as fs } from 'node:fs';
import { REPO_ROOT, getConfig } from '../config.js';
import { createLogger } from '../util.js';
import * as db from './db.js';

const log = createLogger('consciousness:vec');

// SECRETARY_VEC_DLL 可覆盖（测试模拟缺失 / 自定义扩展路径）
const DLL_PATH = process.env.SECRETARY_VEC_DLL || path.join(REPO_ROOT, 'tools', 'sqlite-vec', 'vec0.dll');
// 注意：不能叫 memory_index_chunks_vec——sqlite-vec 会为 vec0 表自建 <表名>_rowids 影子表，
// 与业务映射表 memory_index_chunks_vec_rowids 重名会让 CREATE VIRTUAL TABLE 失败并静默回退 blob。
export const VEC_TABLE = 'memory_index_vec0';

let backend = null;
let dims = 0;
let cache = null;
let cacheKey = '';
let upsertStmt = null;

function f32Buffer(f32) {
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export async function init(dimsIn) {
  upsertStmt = null;
  dims = Math.max(1, Number(dimsIn) || Number(getConfig().consciousness?.embedding?.dims) || 1024);
  const h = db.getDb();
  if (!h) {
    backend = 'blob';
    return { backend, reason: 'db-unavailable' };
  }
  const configured = String(getConfig().consciousness?.vector?.backend || 'auto');
  if (configured === 'blob') {
    backend = 'blob';
    db.metaSet('index.vectorBackend', backend);
    return { backend };
  }
  let hasDll = false;
  try {
    await fs.access(DLL_PATH);
    hasDll = true;
  } catch {
    hasDll = false;
  }
  if (hasDll) {
    try {
      if (typeof h.enableLoadExtension === 'function') h.enableLoadExtension(true);
      h.loadExtension(DLL_PATH);
      h.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS ${VEC_TABLE} USING vec0(chunk_rowid INTEGER PRIMARY KEY, embedding FLOAT[${dims}])`,
      );
      backend = 'vec0';
      log.info(`向量后端 sqlite-vec（dims=${dims}）`);
    } catch (e) {
      log.warn('sqlite-vec 加载/建表失败，回退内置向量:', e.message);
      backend = 'blob';
    }
  } else {
    backend = 'blob';
    log.info(`未找到 ${DLL_PATH}，使用内置向量后端（BLOB+余弦）`);
  }
  db.metaSet('index.vectorBackend', backend);
  return { backend };
}

export function vectorBackend() {
  return backend || 'blob';
}

export function vectorDims() {
  return dims;
}

/**
 * 同步重建 vec0 表（供全量重建在事务内调用；DDL 可随事务回滚，避免“表已清空但事务失败”）。
 * 非 vec0 后端为 no-op。
 */
export function resetVecTable(dimsIn) {
  const nextDims = Math.max(1, Number(dimsIn) || dims || 1024);
  if (backend !== 'vec0') {
    dims = nextDims;
    cache = null;
    cacheKey = '';
    return { backend, rebuilt: false, dims };
  }
  dims = nextDims;
  const h = db.getDb();
  if (!h) return { backend: 'blob', rebuilt: false };
  try {
    h.exec(`DROP TABLE IF EXISTS ${VEC_TABLE}`);
    h.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${VEC_TABLE} USING vec0(chunk_rowid INTEGER PRIMARY KEY, embedding FLOAT[${dims}])`,
    );
    cache = null;
    cacheKey = '';
    upsertStmt = null;
    return { backend, rebuilt: true };
  } catch (e) {
    backend = 'blob';
    db.metaSet('index.vectorBackend', 'blob');
    return { backend, rebuilt: false, reason: e.message };
  }
}

export function vecUpsert(chunkRowid, f32) {
  if (backend !== 'vec0') return;
  const h = db.getDb();
  if (!h) return;
  if (!upsertStmt) upsertStmt = h.prepare(`INSERT INTO ${VEC_TABLE} (chunk_rowid, embedding) VALUES (?, ?)`);
  // node:sqlite 把 JS number 绑成 REAL；vec0 主键只接受整数 → 必须显式 BigInt
  upsertStmt.run(BigInt(chunkRowid), f32Buffer(f32));
}

export function vecDeleteByChunkRowids(rowids) {
  if (backend !== 'vec0' || !rowids.length) return 0;
  const h = db.getDb();
  if (!h) return 0;
  const stmt = h.prepare(`DELETE FROM ${VEC_TABLE} WHERE chunk_rowid = ?`);
  let n = 0;
  for (const rowid of rowids) {
    try {
      stmt.run(BigInt(rowid));
      n += 1;
    } catch {
      // ignore per-row failure
    }
  }
  return n;
}

export function vecSearch(f32, k = 8) {
  if (backend !== 'vec0') return null;
  const h = db.getDb();
  if (!h) return [];
  try {
    return h
      .prepare(`SELECT chunk_rowid, distance FROM ${VEC_TABLE} WHERE embedding MATCH ? AND k = ?`)
      .all(f32Buffer(f32), BigInt(k))
      .map((r) => ({ chunkRowid: Number(r.chunk_rowid), distance: Number(r.distance) }));
  } catch (e) {
    log.warn('向量检索失败:', e.message);
    return [];
  }
}

/** 回退后端：把全部向量载入内存做余弦（按 chunks 统计变化自动失效缓存）。 */
export function blobSearch(f32, k = 8) {
  const h = db.getDb();
  if (!h) return [];
  const stat = h
    .prepare(
      'SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m, COALESCE(MAX(chunk_rowid), 0) AS r FROM memory_index_chunks WHERE embedding IS NOT NULL AND LENGTH(embedding) > 0',
    )
    .get();
  const key = `${dims}:${stat.c}:${stat.m}:${stat.r}`;
  if (!cache || cacheKey !== key) {
    const rows = h
      .prepare('SELECT chunk_rowid, embedding FROM memory_index_chunks WHERE embedding IS NOT NULL AND LENGTH(embedding) > 0')
      .all();
    const ids = [];
    const data = new Float32Array(rows.length * dims);
    rows.forEach((row, i) => {
      ids.push(Number(row.chunk_rowid));
      const u8 = row.embedding;
      const usable = Math.min(dims, Math.floor(u8.byteLength / 4));
      const f32row = new Float32Array(u8.buffer, u8.byteOffset, usable);
      data.set(f32row.subarray(0, usable), i * dims);
    });
    cache = { ids, data };
    cacheKey = key;
  }
  if (!cache.ids.length) return [];
  const q = new Float32Array(dims);
  const usable = Math.min(dims, f32.length);
  q.set(f32.subarray(0, usable));
  const scores = [];
  for (let i = 0; i < cache.ids.length; i += 1) {
    let dot = 0;
    let na = 0;
    let nb = 0;
    const base = i * dims;
    for (let d = 0; d < dims; d += 1) {
      const a = q[d];
      const b = cache.data[base + d];
      dot += a * b;
      na += a * a;
      nb += b * b;
    }
    const sim = na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
    scores.push({ chunkRowid: cache.ids[i], distance: 1 - sim });
  }
  scores.sort((a, b) => a.distance - b.distance);
  return scores.slice(0, k);
}
