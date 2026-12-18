import { getConfig } from '../config.js';
import * as identity from '../identity.js';
import { createLogger } from '../util.js';
import * as db from './db.js';
import * as embedding from './embedding.js';
import { pathToSessionId } from './indexSources.js';
import * as nodes from './sessionNodes.js';
import * as transcript from './transcript.js';
import * as vec from './vec.js';

const log = createLogger('consciousness:search');

function snippet(text, term) {
  const low = String(text || '').toLowerCase();
  const idx = term ? low.indexOf(String(term).toLowerCase()) : 0;
  const start = Math.max(0, (idx < 0 ? 0 : idx) - 60);
  return String(text || '').slice(start, start + 220).replace(/\r?\n/g, ' ').trim();
}

function fetchRows(chunkRowids) {
  if (!chunkRowids.length) return new Map();
  const h = db.getDb();
  const rows = h
    .prepare(
      `SELECT chunk_rowid AS rowid, id, path, source, start_line AS startLine, end_line AS endLine, text, model
       FROM memory_index_chunks WHERE chunk_rowid IN (${chunkRowids.map(() => '?').join(',')})`,
    )
    .all(...chunkRowids);
  return new Map(rows.map((r) => [Number(r.rowid), r]));
}

function cosineDistance(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return 1 - dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

function f32FromBlob(u8) {
  return new Float32Array(u8.buffer, u8.byteOffset, Math.floor(u8.byteLength / 4));
}

export async function searchVector(query, k = 8) {
  if (!db.isReady()) return [];
  const cfg = embedding.embeddingConfig();
  if (cfg.provider === 'embedded') {
    // 按查询语言自动选模型：中文→中文模型，英文→英文模型；再在对应模型的向量里找最近
    let qr = null;
    try {
      qr = await embedding.embedQueryForSearch(query);
    } catch {
      qr = null;
    }
    if (!qr || !qr.vector) return [];
    const h = db.getDb();
    let vecRows = [];
    try {
      vecRows = h
        .prepare('SELECT chunk_rowid AS rowid, embedding FROM memory_index_chunk_vectors WHERE model = ?')
        .all(qr.model);
    } catch {
      vecRows = [];
    }
    if (!vecRows.length) return [];
    const scored = vecRows
      .map((r) => ({ chunkRowid: Number(r.rowid), distance: cosineDistance(qr.vector, f32FromBlob(r.embedding)) }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, k);
    const rows = fetchRows(scored.map((r) => r.chunkRowid));
    return scored
      .map((r) => {
        const row = rows.get(r.chunkRowid);
        if (!row) return null;
        return { row, distance: r.distance, via: 'vector' };
      })
      .filter(Boolean);
  }
  let q = null;
  try {
    q = await embedding.embedOne(query);
  } catch {
    q = null;
  }
  if (!q) return [];
  const raw = vec.vectorBackend() === 'vec0' ? vec.vecSearch(q, k) : vec.blobSearch(q, k);
  if (!raw || !raw.length) return [];
  const rows = fetchRows(raw.map((r) => r.chunkRowid));
  return raw
    .map((r) => {
      const row = rows.get(r.chunkRowid);
      if (!row) return null;
      return { row, distance: r.distance, via: 'vector' };
    })
    .filter(Boolean);
}

/** FTS5(trigram) 关键词兜底；<3 字符降级 instr。 */
export function searchFts(query, k = 8) {
  if (!db.isReady()) return [];
  const q = String(query || '').trim();
  if (!q) return [];
  const h = db.getDb();
  const chars = [...q].length;
  try {
    if (chars >= 3) {
      const rows = h
        .prepare(
          `SELECT c.chunk_rowid AS rowid, c.id, c.path, c.source, c.start_line AS startLine, c.end_line AS endLine,
                  c.text, c.model
           FROM memory_index_chunks_fts f
           JOIN memory_index_chunks c ON c.chunk_rowid = f.rowid
           WHERE memory_index_chunks_fts MATCH ?
           ORDER BY bm25(memory_index_chunks_fts)
           LIMIT ?`,
        )
        .all(`"${q.replace(/"/g, '""')}"`, k);
      return rows.map((row) => ({ row, via: 'fts' }));
    }
  } catch (e) {
    log.warn('FTS 查询失败，回退 instr:', e.message);
  }
  try {
    const rows = h
      .prepare(
        `SELECT chunk_rowid AS rowid, id, path, source, start_line AS startLine, end_line AS endLine, text, model
         FROM memory_index_chunks WHERE instr(lower(text), lower(?)) > 0 LIMIT ?`,
      )
      .all(q, k);
    return rows.map((row) => ({ row, via: 'fts-instr' }));
  } catch {
    return [];
  }
}

/**
 * 召回顺序（清单 4.4）：向量 → FTS 兜底 → 命中回原文；MEMORY.md 单独给出“当时的判断”。
 */
export async function recallSearch(query, { topK = 8 } = {}) {
  if (!db.isReady()) return { hits: [], memoryJudgement: '', stats: { vector: 0, fts: 0 } };
  const [vectorHits, ftsHits] = [await searchVector(query, topK), searchFts(query, topK)];

  const merged = new Map();
  const add = (list) => {
    list.forEach((hit, rank) => {
      const key = hit.row.id;
      const current = merged.get(key);
      const score = 1 / (60 + rank);
      if (current) {
        current.score += score;
        current.viaSet.add(hit.via);
      } else {
        merged.set(key, { row: hit.row, score, viaSet: new Set([hit.via]) });
      }
    });
  };
  add(vectorHits);
  add(ftsHits);

  const hits = [];
  for (const item of [...merged.values()].sort((a, b) => b.score - a.score).slice(0, topK)) {
    const row = item.row;
    const hit = {
      id: row.id,
      path: row.path,
      source: row.source,
      startLine: Number(row.startLine),
      endLine: Number(row.endLine),
      text: snippet(row.text, [...String(query || '').trim()].slice(0, 3).join('')),
      score: Number(item.score.toFixed(6)),
      via: [...item.viaSet].join('+'),
    };
    if (row.source === 'sessions') {
      const sid = pathToSessionId(row.path);
      if (!sid) continue;
      if (transcript.isDeadSession(sid)) continue; // 索引去尸兜底
      const node = nodes.nodeBySessionId(sid);
      hit.sessionId = sid;
      hit.archived = Boolean(node?.archived_at);
      hit.date = `session/${sid}`;
      hit.line = `#${hit.startLine}-${hit.endLine} ${hit.text}`;
    } else {
      hit.rel = String(row.path).replace(/^kb:/, '');
      hit.date = hit.rel;
      hit.line = hit.text;
    }
    hits.push(hit);
  }

  // MEMORY.md：确认“当时得出的判断是什么”（不参与打分，只做并列信息）
  let memoryJudgement = '';
  try {
    const memory = await identity.readDoc('MEMORY.md');
    if (memory && memory.trim()) {
      const tokens = String(query || '')
        .toLowerCase()
        .split(/[\s,，。;；:：!！?？、]+/)
        .filter((w) => w.length >= 2)
        .slice(0, 4);
      if (tokens.length) {
        const lines = memory
          .split(/\r?\n/)
          .filter((l) => l.startsWith('- ') && tokens.some((t) => l.toLowerCase().includes(t)))
          .slice(0, 5);
        if (lines.length) memoryJudgement = lines.join('\n');
      }
    }
  } catch {
    // ignore
  }

  return { hits, memoryJudgement, stats: { vector: vectorHits.length, fts: ftsHits.length } };
}

/** 命中回原文：会话取事件窗口（含归档/删除状态），KB 返回文件内容与行区间。 */
export async function openOriginal(hit) {
  if (!db.isReady()) return null;
  if (hit?.source === 'sessions' && hit.sessionId) {
    const sid = hit.sessionId;
    const node = nodes.nodeBySessionId(sid);
    if (transcript.isDeadSession(sid)) {
      const archive = await import('./archive.js');
      const list = archive
        .listArchives({ limit: 200 })
        .filter((a) => a.sessionId === sid)
        .slice(0, 1);
      return { kind: 'session', sessionId: sid, deleted: true, archive: list[0] || null };
    }
    const allEvents = transcript.eventsFor(sid);
    const events = allEvents.filter((e) => e.seq >= Number(hit.startLine) && e.seq <= Number(hit.endLine));
    return {
      kind: 'session',
      sessionId: sid,
      archived: Boolean(node?.archived_at),
      events: events.length ? events : allEvents.slice(0, 50),
    };
  }
  if (hit?.source === 'kb' && hit.rel) {
    const vault = await import('./vault.js');
    const file = await vault.kbRead(hit.rel);
    return { kind: 'kb', rel: hit.rel, content: file?.content || '' };
  }
  return null;
}
