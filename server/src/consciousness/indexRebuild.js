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
  const cfg = getConfig().consciousness?.embedding || {};
  return {
    sources: ['sessions', `kb:${sources.KB_INDEX_LAYERS.join(',')}`],
    provider: cfg.provider === 'openai' ? 'openai' : cfg.provider === 'none' ? 'none' : 'ollama',
    model: String(cfg.model || 'bge-m3'),
    dims: Number(cfg.dims) || 1024,
    chunkTokens: CHUNK_TOKENS,
    chunkOverlap: CHUNK_OVERLAP,
    chunkingVersion: CHUNKING_VERSION,
    tokenizer: FTS_TOKENIZER,
  };
}

export function scopeHash() {
  return sha256(JSON.stringify(scope()));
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

export function deleteSourceChunks(h, sourceRow) {
  const rows = h
    .prepare('SELECT chunk_rowid AS rowid, id FROM memory_index_chunks WHERE path = ? AND source = ?')
    .all(sourceRow.path, sourceRow.source || (String(sourceRow.path).startsWith('sessions:') ? 'sessions' : 'kb'));
  if (vec.vectorBackend() === 'vec0' && rows.length) vec.vecDeleteByChunkRowids(rows.map((r) => Number(r.rowid)));
  if (rows.length) {
    const delRowid = h.prepare('DELETE FROM memory_index_chunks_vec_rowids WHERE id = ?');
    for (const row of rows) delRowid.run(row.id);
  }
  h.prepare('DELETE FROM memory_index_chunks WHERE path = ? AND source = ?').run(
    sourceRow.path,
    sourceRow.source || (String(sourceRow.path).startsWith('sessions:') ? 'sessions' : 'kb'),
  );
  try {
    h.prepare('DELETE FROM memory_index_paths_fts WHERE rowid = ?').run(sourceRow.id);
  } catch {
    // ignore
  }
  h.prepare('DELETE FROM memory_index_sources WHERE id = ?').run(sourceRow.id);
  if (String(sourceRow.path).startsWith('sessions:')) {
    const sid = String(sourceRow.path).slice('sessions:'.length);
    h.prepare('DELETE FROM session_transcript_index_state WHERE session_id = ?').run(sid);
  }
}

function insertDoc(h, doc, pieces, vectors, model) {
  const ins = h
    .prepare('INSERT INTO memory_index_sources (path, source, hash, mtime, size) VALUES (?, ?, ?, ?, ?)')
    .run(doc.path, doc.source, doc.hash, doc.mtime || Date.now(), doc.size || doc.text.length);
  const sourceId = Number(ins.lastInsertRowid);
  const insertChunk = h.prepare(
    `INSERT INTO memory_index_chunks (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFts = h.prepare(
    'INSERT INTO memory_index_chunks_fts (rowid, text, id, path, source, model, start_line, end_line) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insertVecRow = h.prepare(
    'INSERT OR REPLACE INTO memory_index_chunks_vec_rowids (id, chunk_id, chunk_offset) VALUES (?, ?, 0)',
  );
  pieces.forEach((piece, i) => {
    const lineStart =
      doc.source === 'sessions' ? doc.seqByLine[piece.startLine - 1] ?? piece.startLine : piece.startLine;
    const lineEnd = doc.source === 'sessions' ? doc.seqByLine[piece.endLine - 1] ?? piece.endLine : piece.endLine;
    const id = sha256(`${doc.path}:${i}:${sha256(piece.text)}`).slice(0, 24);
    const f32 = vectors && vectors[i] ? vectors[i] : null;
    const blob = f32 ? Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength) : Buffer.alloc(0);
    const info = insertChunk.run(id, doc.path, doc.source, lineStart, lineEnd, sha256(piece.text), model, piece.text, blob, Date.now());
    const rowid = Number(info.lastInsertRowid);
    insertFts.run(rowid, piece.text, id, doc.path, doc.source, model, lineStart, lineEnd);
    if (f32) {
      insertVecRow.run(id, rowid);
      vec.vecUpsert(rowid, f32);
    }
  });
  h.prepare('INSERT INTO memory_index_paths_fts (rowid, path, source) VALUES (?, ?, ?)').run(sourceId, doc.path, doc.source);
  if (doc.source === 'sessions') {
    h.prepare(
      `INSERT INTO session_transcript_index_state (session_id, indexed_seq, needs_rebuild, active_event_count, updated_at)
       VALUES (?, ?, 0, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET indexed_seq = excluded.indexed_seq, needs_rebuild = 0,
         active_event_count = excluded.active_event_count, updated_at = excluded.updated_at`,
    ).run(doc.sessionId, doc.maxSeq, doc.maxSeq, Date.now());
  }
}

export function purgeOrphanVectors() {
  if (!db.isReady()) return 0;
  const h = db.getDb();
  let removed = 0;
  removed += Number(
    h.prepare('DELETE FROM memory_index_chunks_vec_rowids WHERE id NOT IN (SELECT id FROM memory_index_chunks)').run()
      .changes || 0,
  );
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
      const vecRows = h.prepare('SELECT chunk_rowid AS rowid FROM memory_index_chunks_vec').all();
      const chunkSet = new Set(h.prepare('SELECT chunk_rowid AS rowid FROM memory_index_chunks').all().map((r) => Number(r.rowid)));
      const orphanRowids = vecRows.map((r) => Number(r.rowid)).filter((rowid) => !chunkSet.has(rowid));
      for (const rowid of orphanRowids) {
        try {
          h.prepare('DELETE FROM memory_index_chunks_vec WHERE chunk_rowid = ?').run(rowid);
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
  if (vec.vectorBackend() === 'vec0') {
    try {
      vec0 = Number(h.prepare('SELECT COUNT(*) AS n FROM memory_index_chunks_vec').get().n);
    } catch {
      vec0 = -1;
    }
  }
  const equal =
    chunks === fts &&
    vecRows === vecExpected &&
    (vec0 === null || vec0 === vecExpected) &&
    pathsFts === sources;
  return { sources, chunks, fts, vecExpected, vecRows, vec0, pathsFts, equal, ready: true };
}

export function indexStats() {
  if (!db.isReady()) return { sources: 0, chunks: 0, fts: 0, vecRows: 0, backend: vec.vectorBackend(), meta: {}, lastRun: null };
  const h = db.getDb();
  return {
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

    const docs = [...sources.collectSessionDocs(), ...(await sources.collectKbDocs())];
    const existingRows = h.prepare('SELECT id, path, source, hash FROM memory_index_sources').all();
    const existing = new Map(existingRows.map((r) => [r.path, r]));
    const docPaths = new Set(docs.map((d) => d.path));

    const changed = [];
    let skipped = 0;
    for (const doc of docs) {
      const ex = existing.get(doc.path);
      if (!full && ex && ex.hash === doc.hash) {
        skipped += 1;
        continue;
      }
      changed.push({ doc, ex, pieces: chunkDocument(doc.text, { chunkTokens: CHUNK_TOKENS, overlapTokens: CHUNK_OVERLAP }) });
    }
    const removed = full ? [] : existingRows.filter((r) => !docPaths.has(r.path));

    const allTexts = changed.flatMap((item) => item.pieces.map((p) => p.text));
    let flatVectors = [];
    let embedError = '';
    if (allTexts.length) {
      try {
        flatVectors = await embedding.embedBatch(allTexts);
      } catch (e) {
        embedError = e.message;
      }
      if (!flatVectors.length || flatVectors.length !== allTexts.length) {
        flatVectors = allTexts.map(() => null);
      }
    }
    const hasVectors = flatVectors.some(Boolean);
    const model = hasVectors ? currentScope.model : 'none';

    let offset = 0;
    const inserted = [];
    db.transaction(() => {
      if (!full) {
        for (const row of removed) deleteSourceChunks(h, row);
      } else {
        // vec0 表重建放进事务：DDL 可回滚，避免“表已清空但事务失败”
        vec.resetVecTable(currentScope.dims);
        h.exec('DELETE FROM memory_index_chunks_vec_rowids');
        h.exec('DELETE FROM memory_index_paths_fts');
        h.exec('DELETE FROM memory_index_chunks');
        h.exec('DELETE FROM memory_index_sources');
      }
      for (const item of changed) {
        if (item.ex && !full) deleteSourceChunks(h, item.ex);
        const vectors = item.pieces.map(() => flatVectors[offset++] || null);
        insertDoc(h, item.doc, item.pieces, vectors, model);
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
