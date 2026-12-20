import path from 'node:path';
import { getConfig } from '../config.js';
import { atomicWrite, createLogger, ensureDir, sha256 } from '../util.js';
import { chunkDocument } from './chunker.js';
import * as db from './db.js';
import * as embedding from './embedding.js';
import * as sources from './indexSources.js';
import * as store from './store.js';
import * as vec from './vec.js';

const log = createLogger('consciousness:index');

export const CHUNK_TOKENS = 400;
export const CHUNK_OVERLAP = 80;
export const CHUNKING_VERSION = 2;
export const FTS_TOKENIZER = 'trigram';

function scope() {
  const emb = embedding.embeddingConfig();
  return {
    sources: ['sessions', `kb:${sources.KB_INDEX_LAYERS.join(',')}`],
    provider: emb.provider,
    model: emb.model,
    dims: emb.dims,
    ...(emb.provider === 'embedded' ? { embedModels: embedding.installedEmbedModelIds() } : {}),
    chunkTokens: CHUNK_TOKENS,
    chunkOverlap: CHUNK_OVERLAP,
    chunkingVersion: CHUNKING_VERSION,
    tokenizer: FTS_TOKENIZER,
  };
}

export function scopeHash() {
  return sha256(JSON.stringify(scope()));
}

/** 启动时对齐索引：嵌入配置/模型变了而索引还是旧 scope，就后台全量重建一次。 */
export async function ensureIndexScope() {
  if (!db.isReady()) return { skipped: 'db-unavailable' };
  const hash = scopeHash();
  if (db.metaGet('scopeHash') === hash) return { skipped: 'in-sync' };
  return rebuildIndex({ reason: 'scope-change' });
}

export function readMeta() {
  if (!db.isReady()) return {};
  const rows = db.getDb().prepare('SELECT key, value FROM memory_index_meta').all();
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

function writeMeta(obj) {
  for (const [k, v] of Object.entries(obj)) db.metaSet(k, typeof v === 'string' ? v : JSON.stringify(v));
}

/** 索引删改前导出元数据 JSON（清单 6.4）。 */
export async function exportIndexMeta(reason = 'manual') {
  if (!db.isReady()) return null;
  const dir = path.join(store.snapshotDir(), 'index-meta');
  await ensureDir(dir);
  const file = path.join(dir, `${new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)}-${reason}.json`);
  const counts = verifyCounts();
  await atomicWrite(file, JSON.stringify({ takenAt: new Date().toISOString(), reason, scope: scope(), scopeHash: scopeHash(), meta: readMeta(), counts }, null, 2));
  return file;
}

/** 重建事务内共用的预编译语句（避免逐文档/逐块重复 prepare）。 */
function prepareStatements(h) {
  const stmts = {
    insertSource: h.prepare('INSERT INTO memory_index_sources (path, source, hash, mtime, size) VALUES (?, ?, ?, ?, ?)'),
    insertChunk: h.prepare(
      `INSERT INTO memory_index_chunks (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    insertFts: h.prepare(
      'INSERT INTO memory_index_chunks_fts (rowid, text, id, path, source, model, start_line, end_line) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    insertVecRow: h.prepare(
      'INSERT OR REPLACE INTO memory_index_chunks_vec_rowids (id, chunk_id, chunk_offset) VALUES (?, ?, 0)',
    ),
    upsertChunkVector: h.prepare(
      'INSERT OR REPLACE INTO memory_index_chunk_vectors (chunk_rowid, model, dims, embedding) VALUES (?, ?, ?, ?)',
    ),
    delChunkVector: h.prepare('DELETE FROM memory_index_chunk_vectors WHERE chunk_rowid = ?'),
    insertPathsFts: h.prepare('INSERT INTO memory_index_paths_fts (rowid, path, source) VALUES (?, ?, ?)'),
    upsertState: h.prepare(
      `INSERT INTO session_transcript_index_state (session_id, indexed_seq, needs_rebuild, active_event_count, updated_at)
       VALUES (?, ?, 0, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET indexed_seq = excluded.indexed_seq, needs_rebuild = 0,
         active_event_count = excluded.active_event_count, updated_at = excluded.updated_at`,
    ),
    selChunks: h.prepare('SELECT chunk_rowid AS rowid, id FROM memory_index_chunks WHERE path = ? AND source = ?'),
    delVecRowid: h.prepare('DELETE FROM memory_index_chunks_vec_rowids WHERE id = ?'),
    delChunks: h.prepare('DELETE FROM memory_index_chunks WHERE path = ? AND source = ?'),
    delSource: h.prepare('DELETE FROM memory_index_sources WHERE id = ?'),
    delState: h.prepare('DELETE FROM session_transcript_index_state WHERE session_id = ?'),
    delPathsFts: null,
  };
  try {
    stmts.delPathsFts = h.prepare('DELETE FROM memory_index_paths_fts WHERE rowid = ?');
  } catch {
    stmts.delPathsFts = null;
  }
  return stmts;
}

export function deleteSourceChunks(h, sourceRow, stmtsIn = null) {
  const stmts = stmtsIn || prepareStatements(h);
  const source = sourceRow.source || (String(sourceRow.path).startsWith('sessions:') ? 'sessions' : 'kb');
  const rows = stmts.selChunks.all(sourceRow.path, source);
  if (vec.vectorBackend() === 'vec0' && rows.length) vec.vecDeleteByChunkRowids(rows.map((r) => Number(r.rowid)));
  for (const row of rows) {
    stmts.delVecRowid.run(row.id);
    try {
      stmts.delChunkVector.run(row.rowid);
    } catch {
      // 旧库可能还没有 chunk_vectors 表
    }
  }
  stmts.delChunks.run(sourceRow.path, source);
  try {
    stmts.delPathsFts?.run(sourceRow.id);
  } catch {
    // ignore
  }
  stmts.delSource.run(sourceRow.id);
  if (String(sourceRow.path).startsWith('sessions:')) {
    stmts.delState.run(String(sourceRow.path).slice('sessions:'.length));
  }
}

function insertDoc(h, stmts, doc, pieces, vectors, models, fallbackModel) {
  const ins = stmts.insertSource.run(doc.path, doc.source, doc.hash, doc.mtime || Date.now(), doc.size || doc.text.length);
  const sourceId = Number(ins.lastInsertRowid);
  pieces.forEach((piece, i) => {
    const lineStart =
      doc.source === 'sessions' ? doc.seqByLine[piece.startLine - 1] ?? piece.startLine : piece.startLine;
    const lineEnd = doc.source === 'sessions' ? doc.seqByLine[piece.endLine - 1] ?? piece.endLine : piece.endLine;
    const id = sha256(`${doc.path}:${i}:${sha256(piece.text)}`).slice(0, 24);
    const f32 = vectors && vectors[i] ? vectors[i] : null;
    const chunkModel = (models && models[i]) || fallbackModel || 'none';
    const blob = f32 ? Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength) : Buffer.alloc(0);
    const info = stmts.insertChunk.run(
      id,
      doc.path,
      doc.source,
      lineStart,
      lineEnd,
      sha256(piece.text),
      chunkModel,
      piece.text,
      blob,
      Date.now(),
    );
    const rowid = Number(info.lastInsertRowid);
    stmts.insertFts.run(rowid, piece.text, id, doc.path, doc.source, chunkModel, lineStart, lineEnd);
    if (f32) {
      stmts.insertVecRow.run(id, rowid);
      stmts.upsertChunkVector.run(rowid, chunkModel, f32.length, blob);
      // 多语言索引时 vec0 表只收与当前默认维度一致的向量；检索走 chunk_vectors
      if (f32.length === vec.vectorDims()) vec.vecUpsert(rowid, f32);
    }
  });
  stmts.insertPathsFts.run(sourceId, doc.path, doc.source);
  if (doc.source === 'sessions') {
    stmts.upsertState.run(doc.sessionId, doc.maxSeq, doc.maxSeq, Date.now());
  }
}

/** 按来源路径批量删除索引（源、分块、FTS、向量映射），供会话清理等同步场景使用。 */
export function deleteIndexPaths(paths = []) {
  if (!db.isReady()) return 0;
  const list = [...new Set((Array.isArray(paths) ? paths : []).map(String).filter(Boolean))];
  if (!list.length) return 0;
  const h = db.getDb();
  const stmts = prepareStatements(h);
  const sel = h.prepare('SELECT id, path, source FROM memory_index_sources WHERE path = ?');
  let removed = 0;
  db.transaction(() => {
    for (const p of list) {
      for (const row of sel.all(p)) {
        deleteSourceChunks(h, row, stmts);
        removed += 1;
      }
    }
  });
  return removed;
}

export function purgeOrphanVectors() {
  if (!db.isReady()) return 0;
  const h = db.getDb();
  let removed = 0;
  removed += Number(
    h.prepare('DELETE FROM memory_index_chunks_vec_rowids WHERE id NOT IN (SELECT id FROM memory_index_chunks)').run()
      .changes || 0,
  );
  try {
    removed += Number(
      h.prepare(
        'DELETE FROM memory_index_chunk_vectors WHERE chunk_rowid NOT IN (SELECT chunk_rowid FROM memory_index_chunks)',
      ).run().changes || 0,
    );
  } catch {
    // 旧库可能还没有该表
  }
  // paths_fts 的 rowid 与 sources.id 对齐；孤儿行会占用未来复用的 id（FTS5 主键冲突）
  try {
    removed += Number(
      h.prepare('DELETE FROM memory_index_paths_fts WHERE rowid NOT IN (SELECT id FROM memory_index_sources)').run()
        .changes || 0,
    );
  } catch {
    // ignore
  }
  if (vec.vectorBackend() === 'vec0') {
    try {
      const vecRows = h.prepare(`SELECT chunk_rowid AS rowid FROM ${vec.VEC_TABLE}`).all();
      const chunkSet = new Set(h.prepare('SELECT chunk_rowid AS rowid FROM memory_index_chunks').all().map((r) => Number(r.rowid)));
      const orphanRowids = vecRows.map((r) => Number(r.rowid)).filter((rowid) => !chunkSet.has(rowid));
      for (const rowid of orphanRowids) {
        try {
          h.prepare(`DELETE FROM ${vec.VEC_TABLE} WHERE chunk_rowid = ?`).run(BigInt(rowid));
          removed += 1;
        } catch {
          // ignore
        }
      }
    } catch {
      // vec0 不存在或不可用
    }
  }
  return removed;
}

export function verifyCounts() {
  if (!db.isReady()) return { chunks: 0, fts: 0, vecRows: 0, vec0: null, equal: false, ready: false };
  const h = db.getDb();
  const sources = Number(h.prepare('SELECT COUNT(*) AS n FROM memory_index_sources').get().n);
  const chunks = Number(h.prepare('SELECT COUNT(*) AS n FROM memory_index_chunks').get().n);
  const fts = Number(h.prepare('SELECT COUNT(*) AS n FROM memory_index_chunks_fts').get().n);
  const vecExpected = Number(
    h.prepare('SELECT COUNT(*) AS n FROM memory_index_chunks WHERE LENGTH(embedding) > 0').get().n,
  );
  const vecRows = Number(h.prepare('SELECT COUNT(*) AS n FROM memory_index_chunks_vec_rowids').get().n);
  const pathsFts = Number(h.prepare('SELECT COUNT(*) AS n FROM memory_index_paths_fts').get().n);
  let vec0 = null;
  let vec0Expected = vecExpected;
  if (vec.vectorBackend() === 'vec0') {
    try {
      vec0 = Number(h.prepare(`SELECT COUNT(*) AS n FROM ${vec.VEC_TABLE}`).get().n);
      // 多语言索引下 vec0 只放与当前默认模型同维度的向量
      const scopeModel = embedding.embeddingConfig().model;
      vec0Expected = Number(
        h
          .prepare('SELECT COUNT(*) AS n FROM memory_index_chunks WHERE LENGTH(embedding) > 0 AND model = ?')
          .get(scopeModel).n,
      );
    } catch {
      vec0 = -1;
    }
  }
  const equal =
    chunks === fts &&
    vecRows === vecExpected &&
    (vec0 === null || vec0 === vec0Expected) &&
    pathsFts === sources;
  return { sources, chunks, fts, vecExpected, vecRows, vec0, vec0Expected, pathsFts, equal, ready: true };
}

let statsCache = { at: 0, value: null };

export function invalidateIndexStatsCache() {
  statsCache = { at: 0, value: null };
}

export function indexStats() {
  if (!db.isReady()) return { sources: 0, chunks: 0, fts: 0, vecRows: 0, backend: vec.vectorBackend(), meta: {}, lastRun: null };
  const now = Date.now();
  if (statsCache.value && now - statsCache.at < 30000) return statsCache.value;
  const h = db.getDb();
  const value = {
    sources: Number(h.prepare('SELECT COUNT(*) AS n FROM memory_index_sources').get().n),
    ...verifyCounts(),
    backend: vec.vectorBackend(),
    meta: readMeta(),
    lastRun: (() => {
      const raw = db.kvGet('index.lastRun');
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    })(),
  };
  statsCache = { at: now, value };
  return value;
}

/**
 * 重建/增量索引（清单 4.5 的等价离线独占：进程内写锁 + 原子换入）。
 */
export async function rebuildIndex({ reason = 'manual', force = false } = {}) {
  if (!db.isReady()) return { skipped: 'db-unavailable' };
  return db.withWriteLock(async () => {
    const h = db.getDb();
    await exportIndexMeta(reason);

    const currentScope = scope();
    const hash = scopeHash();
    // 注意：writeMeta 写入的键是 scopeHash（无 index. 前缀）
    const metaHash = db.metaGet('scopeHash');
    const full = force || metaHash !== hash;

    const existingRows = h.prepare('SELECT id, path, source, hash, mtime, size FROM memory_index_sources').all();
    const existing = new Map(existingRows.map((r) => [r.path, r]));

    // 上一轮嵌入失败的源：内容未变也要强制重嵌（回补）；全量重建时自然覆盖
    let pending = [];
    if (!full) {
      try {
        const raw = JSON.parse(db.metaGet('embedPending') || '[]');
        if (Array.isArray(raw)) pending = raw.filter((x) => typeof x === 'string');
      } catch {
        pending = [];
      }
    }
    const pendingPaths = new Set(pending);
    const pendingSessionIds = pending
      .filter((p) => p.startsWith('sessions:'))
      .map((p) => p.slice('sessions:'.length));

    const sessionDocs = sources.collectSessionDocs({ onlyChanged: !full, forceSessionIds: pendingSessionIds });
    const kbDocs = await sources.collectKbDocs(full ? {} : { existing, forcePaths: pendingPaths });
    const docs = [...sessionDocs, ...kbDocs];

    // 删除判定基于「当前全部源」：增量时未变会话不在 docs 里，不能用 docs 当全集
    const allPaths = new Set([...kbDocs.map((d) => d.path), ...sources.allSessionPaths()]);

    const changed = [];
    let skipped = 0;
    for (const doc of docs) {
      const ex = existing.get(doc.path);
      if (!full && !doc.force && ex && ex.hash === doc.hash) {
        skipped += 1;
        continue;
      }
      changed.push({
        doc,
        ex,
        pieces: chunkDocument(doc.text || '', { chunkTokens: CHUNK_TOKENS, overlapTokens: CHUNK_OVERLAP }),
      });
    }
    const removed = full ? [] : existingRows.filter((r) => !allPaths.has(r.path));

    const allTexts = changed.flatMap((item) => item.pieces.map((p) => p.text));
    let flatVectors = [];
    let flatModels = [];
    let embedError = '';
    if (allTexts.length) {
      try {
        if (currentScope.provider === 'embedded') {
          // 内置小模型：中文片段用中文模型、英文片段用英文模型（按需路由）
          const routed = await embedding.embedBatchByLanguage(allTexts);
          flatVectors = routed.vectors;
          flatModels = routed.models;
        } else {
          flatVectors = await embedding.embedBatch(allTexts);
          flatModels = allTexts.map(() => currentScope.model);
        }
      } catch (e) {
        embedError = e.message;
      }
      if (!flatVectors.length || flatVectors.length !== allTexts.length) {
        flatVectors = allTexts.map(() => null);
        flatModels = allTexts.map(() => currentScope.model);
      }
    }
    const hasVectors = flatVectors.some(Boolean);
    const model = hasVectors ? currentScope.model : 'none';
    const embedFailed =
      currentScope.provider !== 'none' && allTexts.length > 0 && !flatVectors.every(Boolean);
    const pendingNext = embedFailed ? changed.map((c) => c.doc.path) : [];

    const stmts = prepareStatements(h);
    let offset = 0;
    const inserted = [];
    db.transaction(() => {
      if (!full) {
        for (const row of removed) deleteSourceChunks(h, row, stmts);
      } else {
        // vec0 表重建放进事务：DDL 可回滚，避免“表已清空但事务失败”
        vec.resetVecTable(currentScope.dims);
        h.exec('DELETE FROM memory_index_chunk_vectors');
        h.exec('DELETE FROM memory_index_chunks_vec_rowids');
        h.exec('DELETE FROM memory_index_paths_fts');
        h.exec('DELETE FROM memory_index_chunks');
        h.exec('DELETE FROM memory_index_sources');
      }
      for (const item of changed) {
        if (item.ex && !full) deleteSourceChunks(h, item.ex, stmts);
        const count = item.pieces.length;
        const vectors = flatVectors.slice(offset, offset + count);
        const models = flatModels.slice(offset, offset + count);
        offset += count;
        insertDoc(h, stmts, item.doc, item.pieces, vectors, models, model);
        inserted.push(item.doc.path);
      }
      writeMeta({
        provider: currentScope.provider,
        model,
        vectorDims: currentScope.dims,
        chunkTokens: CHUNK_TOKENS,
        chunkOverlap: CHUNK_OVERLAP,
        chunkingVersion: CHUNKING_VERSION,
        scopeHash: hash,
        vectorBackend: vec.vectorBackend(),
        ftsTokenizer: FTS_TOKENIZER,
        embedError: embedError || '',
        embedPending: JSON.stringify(pendingNext),
        updatedAt: new Date().toISOString(),
      });
      const counts = verifyCounts();
      if (!counts.equal) throw new Error(`三表行数不一致: ${JSON.stringify(counts)}`);
    });

    const purged = purgeOrphanVectors();
    const stats = indexStats();
    const result = {
      ok: true,
      reason,
      full,
      changed: changed.length,
      insertedSources: inserted.length,
      removed: removed.length,
      skipped,
      chunks: Number(h.prepare('SELECT COUNT(*) AS n FROM memory_index_chunks').get().n),
      sources: stats.sources,
      vectors: hasVectors,
      embedError,
      purged,
      counts: verifyCounts(),
    };
    db.kvSet('index.lastRun', JSON.stringify({ at: Date.now(), ...result }));
    log.info(
      `索引完成 full=${full} changed=${result.changed} removed=${result.removed} skipped=${skipped} chunks=${result.chunks} vectors=${hasVectors}${embedError ? ` embedError=${embedError}` : ''}`,
    );
    return result;
  });
}
