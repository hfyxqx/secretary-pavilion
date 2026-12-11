import path from 'node:path';
import { promises as fs } from 'node:fs';
import * as identity from '../identity.js';
import { createLogger, sha256 } from '../util.js';
import * as db from './db.js';
import * as store from './store.js';
import * as vault from './vault.js';

const log = createLogger('consciousness:index');
const CHUNK_CHARS = 1200;
const OVERLAP = 150;
const MAX_SCAN_ROWS = 400;

function tokenize(q) {
  return String(q || '')
    .toLowerCase()
    .split(/[\s,，。;；:：!！?？、]+/)
    .filter((w) => w.length > 0)
    .slice(0, 8);
}

export function chunkText(text) {
  const lines = String(text || '').split(/\r?\n/);
  const chunks = [];
  let buf = [];
  let size = 0;
  let startLine = 1;

  const flush = (endLine) => {
    if (!buf.length) return;
    const body = buf.join('\n').trim();
    if (body) chunks.push({ text: body, startLine, endLine });
    // 保留少量重叠，便于跨块召回
    const overlapLines = [];
    let overlapSize = 0;
    for (let i = buf.length - 1; i >= 0 && overlapSize < OVERLAP; i -= 1) {
      overlapLines.unshift(buf[i]);
      overlapSize += buf[i].length + 1;
    }
    buf = [...overlapLines];
    size = overlapSize;
    startLine = Math.max(1, endLine - overlapLines.length + 1);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const isHeading = /^#{1,3}\s/.test(line);
    if (isHeading && size > CHUNK_CHARS * 0.4) flush(i);
    buf.push(line);
    size += line.length + 1;
    if (size >= CHUNK_CHARS) flush(i + 1);
  }
  if (buf.length) {
    const body = buf.join('\n').trim();
    if (body && (chunks.length === 0 || body !== chunks[chunks.length - 1].text)) {
      chunks.push({ text: body, startLine, endLine: lines.length });
    }
  }
  return chunks;
}

async function readCapped(file) {
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, 400_000);
    const fh = await fs.open(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, 0);
      return { text: buf.toString('utf8'), mtime: st.mtimeMs, size: st.size };
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export async function rebuildIndex() {
  if (!db.isReady()) return { skipped: 'db-unavailable' };
  const d = db.getDb();
  const roots = [
    { source: 'consciousness', dir: store.consciousnessRoot() },
    { source: 'wiki', dir: store.vaultRoot() },
  ];
  const seen = new Set();
  let updated = 0;
  let skipped = 0;
  let deleted = 0;
  let chunks = 0;

  d.exec('BEGIN');
  try {
    for (const { source, dir } of roots) {
      const files = await vault.listMd(dir, new Set(['.obsidian']));
      for (const full of files) {
        const rel = path.relative(dir, full).replace(/\\/g, '/');
        const key = `${source}:${rel}`;
        seen.add(key);
        const info = await readCapped(full);
        if (!info) continue;
        const hash = sha256(info.text);
        const existing = d
          .prepare('SELECT id, hash FROM memory_index_sources WHERE path = ? AND source = ?')
          .get(rel, source);
        const placeholderCore =
          source === 'consciousness' && identity.CORE_FILES.includes(rel) && identity.isPlaceholderDoc(info.text);
        const pieces = placeholderCore ? [] : chunkText(info.text);
        if (!pieces.length) {
          // 空文件与占位文档不入索引；若曾有旧条目则一并清掉
          if (existing) {
            d.prepare('DELETE FROM memory_index_chunks WHERE source_id = ?').run(existing.id);
            d.prepare('DELETE FROM memory_index_sources WHERE id = ?').run(existing.id);
            deleted += 1;
          }
          continue;
        }
        if (existing && existing.hash === hash) {
          skipped += 1;
          continue;
        }
        if (existing) {
          d.prepare('DELETE FROM memory_index_chunks WHERE source_id = ?').run(existing.id);
          d.prepare('DELETE FROM memory_index_sources WHERE id = ?').run(existing.id);
        }
        const ins = d
          .prepare('INSERT INTO memory_index_sources (path, source, hash, mtime, size) VALUES (?, ?, ?, ?, ?)')
          .run(rel, source, hash, info.mtime, info.size);
        const sourceId = Number(ins.lastInsertRowid);
        const insertChunk = d.prepare(
          'INSERT OR REPLACE INTO memory_index_chunks (id, source_id, seq, start_line, end_line, hash, text) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        pieces.forEach((c, idx) => {
          insertChunk.run(sha256(`${key}:${idx}`).slice(0, 24), sourceId, idx, c.startLine, c.endLine, sha256(c.text), c.text);
        });
        chunks += pieces.length;
        updated += 1;
      }
    }
    const all = d.prepare('SELECT id, path, source FROM memory_index_sources').all();
    for (const row of all) {
      if (!seen.has(`${row.source}:${row.path}`)) {
        d.prepare('DELETE FROM memory_index_chunks WHERE source_id = ?').run(row.id);
        d.prepare('DELETE FROM memory_index_sources WHERE id = ?').run(row.id);
        deleted += 1;
      }
    }
    d.exec('COMMIT');
  } catch (e) {
    try {
      d.exec('ROLLBACK');
    } catch {
      // ignore
    }
    log.warn('索引重建失败:', e.message);
    return { error: e.message };
  }

  const stats = indexStats();
  db.kvSet(
    'index.lastRun',
    JSON.stringify({ at: Date.now(), updated, skipped, deleted, chunks, sources: stats.sources, totalChunks: stats.chunks }),
  );
  log.info(`索引完成 updated=${updated} skipped=${skipped} deleted=${deleted} chunks+${chunks}`);
  return { updated, skipped, deleted, chunks, sources: stats.sources, totalChunks: stats.chunks };
}

function snippet(text, term) {
  const idx = text.toLowerCase().indexOf(term);
  const start = Math.max(0, idx - 80);
  return text.slice(start, start + 240).replace(/\r?\n/g, ' ').trim();
}

export function searchIndex(query, limit = 5) {
  if (!db.isReady()) return [];
  const terms = tokenize(query);
  if (!terms.length) return [];
  const d = db.getDb();
  const where = terms.map(() => 'text LIKE ?').join(' OR ');
  let rows = [];
  try {
    rows = d
      .prepare(
        `SELECT c.text AS text, c.start_line AS startLine, s.path AS path, s.source AS source
         FROM memory_index_chunks c JOIN memory_index_sources s ON s.id = c.source_id
         WHERE ${where}
         LIMIT ${MAX_SCAN_ROWS}`,
      )
      .all(...terms.map((t) => `%${t}%`));
  } catch {
    return [];
  }
  const hits = [];
  for (const row of rows) {
    const low = String(row.text || '').toLowerCase();
    let score = 0;
    for (const t of terms) {
      let idx = 0;
      while ((idx = low.indexOf(t, idx)) !== -1) {
        score += 1;
        idx += t.length;
      }
    }
    if (score > 0) {
      hits.push({
        date: row.path,
        line: snippet(String(row.text || ''), terms[0]),
        score,
      });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

export function indexStats() {
  if (!db.isReady()) return { sources: 0, chunks: 0, lastRun: null };
  const d = db.getDb();
  const sources = Number(d.prepare('SELECT COUNT(*) AS n FROM memory_index_sources').get()?.n || 0);
  const chunks = Number(d.prepare('SELECT COUNT(*) AS n FROM memory_index_chunks').get()?.n || 0);
  let lastRun = null;
  const raw = db.kvGet('index.lastRun');
  if (raw) {
    try {
      lastRun = JSON.parse(raw);
    } catch {
      lastRun = null;
    }
  }
  return { sources, chunks, lastRun };
}
