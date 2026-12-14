import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { getConfig } from '../config.js';
import { createLogger } from '../util.js';
import * as db from './db.js';
import * as nodes from './sessionNodes.js';
import * as transcript from './transcript.js';

const log = createLogger('consciousness:archive');

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function encode(buf) {
  if (typeof zlib.zstdCompressSync === 'function') return { encoding: 'zstd', blob: zlib.zstdCompressSync(buf) };
  return { encoding: 'gzip', blob: zlib.gzipSync(buf) };
}

function decode(encoding, blob) {
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  if (encoding === 'zstd') {
    if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('当前 Node 不支持 zstd 解压');
    return zlib.zstdDecompressSync(buf);
  }
  if (encoding === 'gzip') return zlib.gunzipSync(buf);
  throw new Error(`未知归档编码: ${encoding}`);
}

function eventsToJsonl(events) {
  return Buffer.from(
    events
      .map((e) => JSON.stringify({ seq: e.seq, created_at: e.createdAt, event: { type: e.type, content: e.content } }))
      .join('\n') + (events.length ? '\n' : ''),
    'utf8',
  );
}

function jsonlToRows(raw) {
  const rows = [];
  for (const line of raw.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const obj = JSON.parse(line);
    rows.push({
      seq: Number(obj.seq),
      createdAt: Number(obj.created_at) || Date.now(),
      type: obj.event?.type || 'user',
      content: String(obj.event?.content ?? ''),
    });
  }
  return rows;
}

function coldSlices(raw, events) {
  const cfg = getConfig().consciousness?.tidy || {};
  const maxEvents = Math.max(1, Number(cfg.coldEvents) || 50000);
  const maxBytes = Math.max(256, Number(cfg.coldBytes) || 8 * 1024 * 1024);
  if (events.length < maxEvents && raw.byteLength < maxBytes) return [{ raw, events }];
  const slices = [];
  let current = [];
  let currentLines = [];
  let bytes = 0;
  for (const evt of events) {
    const line = Buffer.from(
      JSON.stringify({ seq: evt.seq, created_at: evt.createdAt, event: { type: evt.type, content: evt.content } }) + '\n',
      'utf8',
    );
    current.push(evt);
    currentLines.push(line);
    bytes += line.byteLength;
    if (current.length >= maxEvents || bytes >= maxBytes) {
      slices.push({ raw: Buffer.concat(currentLines), events: current });
      current = [];
      currentLines = [];
      bytes = 0;
    }
  }
  if (current.length) slices.push({ raw: Buffer.concat(currentLines), events: current });
  return slices;
}

/** 归档会话正文。reason='deleted' 时由调用方随后移除事件；'archived' 保留事件。 */
export function archiveSession({ sessionId, sessionKey, reason, at = Date.now() }) {
  const h = db.getDb();
  if (!h) return { ok: false, error: 'db-unavailable' };
  const events = transcript.eventsFor(sessionId);
  if (!events.length) return { ok: true, reason, events: 0 };
  const raw = eventsToJsonl(events);
  const digest = sha256(raw);
  const slices = coldSlices(raw, events);

  // 压缩/切分在事务外完成，事务内只做同步 SQL：失败回滚后旧分片原样保留
  const coldRows =
    slices.length > 1
      ? slices.map((slice, generation) => {
          const { encoding, blob } = encode(slice.raw);
          return {
            generation,
            encoding,
            blob,
            sha: sha256(slice.raw),
            eventCount: slice.events.length,
            rawBytes: slice.raw.byteLength,
            lastSeq: slice.events[slice.events.length - 1].seq,
          };
        })
      : null;
  const single = slices.length === 1 ? encode(slices[0].raw) : null;

  db.transaction(() => {
    h.prepare('DELETE FROM session_transcript_cold_archives WHERE session_id = ?').run(sessionId);
    if (coldRows) {
      const insert = h.prepare(
        `INSERT INTO session_transcript_cold_archives
         (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes, archive_bytes, last_seq, archived_at, storage, archive_blob)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      );
      for (const row of coldRows) {
        insert.run(
          sessionId,
          row.generation,
          `${sessionId}.${row.generation}.${row.encoding}`,
          row.sha,
          row.eventCount,
          row.rawBytes,
          row.blob.byteLength,
          row.lastSeq,
          at,
          row.encoding,
          row.blob,
        );
      }
      // 冷分片同时写一条“索引行”（无 blob），供判死/列表使用
      h.prepare(
        `INSERT INTO session_transcript_archives
         (session_id, session_key, reason, encoding, archive_blob, archived_at, source_bytes, event_count, sha256)
         VALUES (?,?,?,?,NULL,?,?,?,?)
         ON CONFLICT(session_id) DO UPDATE SET
           session_key = excluded.session_key, reason = excluded.reason, encoding = excluded.encoding,
           archive_blob = NULL, archived_at = excluded.archived_at,
           source_bytes = excluded.source_bytes, event_count = excluded.event_count, sha256 = excluded.sha256`,
      ).run(sessionId, sessionKey || null, reason, 'zstd', at, raw.byteLength, events.length, digest);
    } else {
      h.prepare(
        `INSERT INTO session_transcript_archives
         (session_id, session_key, reason, encoding, archive_blob, archived_at, source_bytes, event_count, sha256)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(session_id) DO UPDATE SET
           session_key = excluded.session_key, reason = excluded.reason, encoding = excluded.encoding,
           archive_blob = excluded.archive_blob, archived_at = excluded.archived_at,
           source_bytes = excluded.source_bytes, event_count = excluded.event_count, sha256 = excluded.sha256`,
      ).run(sessionId, sessionKey || null, reason, single.encoding, single.blob, at, raw.byteLength, events.length, digest);
    }
  });
  log.info(`归档 ${sessionId} reason=${reason} events=${events.length} bytes=${raw.byteLength} slices=${slices.length}`);
  if (reason === 'deleted') {
    const node = nodes.nodeBySessionId(sessionId);
    if (node) nodes.markNodeArchived(node.session_key, at);
  }
  return {
    ok: true,
    reason,
    encoding: coldRows ? coldRows[0].encoding : single.encoding,
    events: events.length,
    rawBytes: raw.byteLength,
    slices: slices.length,
    sha256: digest,
  };
}

export function removeEvents(sessionId) {
  const h = db.getDb();
  if (!h) return 0;
  const info = h.prepare('DELETE FROM transcript_events WHERE session_id = ?').run(sessionId);
  h.prepare(
    `INSERT INTO session_transcript_index_state (session_id, indexed_seq, needs_rebuild, active_event_count, updated_at)
     VALUES (?, 0, 1, 0, ?)
     ON CONFLICT(session_id) DO UPDATE SET needs_rebuild = 1, active_event_count = 0, updated_at = excluded.updated_at`,
  ).run(sessionId, Date.now());
  return Number(info.changes || 0);
}

function readArchiveRaw(sessionId) {
  const h = db.getDb();
  if (!h) return null;
  const cold = h
    .prepare('SELECT * FROM session_transcript_cold_archives WHERE session_id = ? ORDER BY generation ASC')
    .all(sessionId);
  if (cold.length) {
    const raws = [];
    for (const row of cold) {
      const raw = decode(row.storage || 'zstd', row.archive_blob);
      if (row.archive_sha256 && sha256(raw) !== row.archive_sha256) {
        throw new Error(`冷归档 generation=${row.generation} sha256 校验失败`);
      }
      raws.push(raw);
    }
    return { raw: Buffer.concat(raws), sessionKey: null };
  }
  const row = h.prepare('SELECT * FROM session_transcript_archives WHERE session_id = ?').get(sessionId);
  if (!row) return null;
  const raw = decode(row.encoding || 'zstd', row.archive_blob);
  if (row.sha256 && sha256(raw) !== row.sha256) throw new Error('归档 sha256 校验失败');
  return { raw, sessionKey: row.session_key };
}

/** 恢复会话事件（可同时重建最小 sessions JSON）。 */
export async function restoreSession(sessionId, { restoreJson = true } = {}) {
  const h = db.getDb();
  if (!h) return { ok: false, error: 'db-unavailable' };
  let packed;
  try {
    packed = readArchiveRaw(sessionId);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (!packed) return { ok: false, error: '没有可恢复的归档' };
  const rows = jsonlToRows(packed.raw);
  const insert = h.prepare(
    'INSERT OR IGNORE INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
  );
  for (const row of rows) {
    insert.run(sessionId, row.seq, JSON.stringify({ type: row.type, content: row.content }), row.createdAt);
  }
  const sessionKey = nodes.nodeBySessionId(sessionId)?.session_key || packed.sessionKey || `end:unknown:chat`;
  nodes.upsertNode({ sessionKey, currentSessionId: sessionId, at: Date.now() });
  nodes.clearNodeArchived(sessionKey);
  h.prepare(
    `INSERT INTO session_transcript_index_state (session_id, indexed_seq, needs_rebuild, active_event_count, updated_at)
     VALUES (?, 0, 1, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET needs_rebuild = 1, active_event_count = excluded.active_event_count, updated_at = excluded.updated_at`,
  ).run(sessionId, rows.length, Date.now());

  if (restoreJson) {
    try {
      const store = await import('../store.js');
      const now = Date.now();
      const messages = rows.map((row) => ({
        id: `m_${sessionId}_${row.seq}`,
        createdAt: row.createdAt,
        role: row.type,
        content: row.content,
      }));
      await store.saveSession({
        id: sessionId,
        createdAt: rows[0]?.createdAt || now,
        updatedAt: now,
        fingerprint: null,
        ends: { restored: { lastAt: now } },
        messages,
      });
    } catch (e) {
      log.warn('恢复会话 JSON 失败（事件已恢复）:', e.message);
    }
  }
  log.info(`恢复 ${sessionId} events=${rows.length}`);
  return { ok: true, events: rows.length };
}

export function listArchives({ reason, limit = 50 } = {}) {
  const h = db.getDb();
  if (!h) return [];
  const rows = h
    .prepare(
      `SELECT session_id AS sessionId, session_key AS sessionKey, reason, encoding, archived_at AS archivedAt,
              source_bytes AS sourceBytes, event_count AS eventCount, sha256
       FROM session_transcript_archives
       WHERE session_id NOT IN (SELECT session_id FROM session_transcript_cold_archives)
       ${reason ? 'AND reason = ?' : ''}
       ORDER BY archived_at DESC LIMIT ?`,
    )
    .all(...(reason ? [reason, limit] : [limit]));
  const cold = h
    .prepare(
      `SELECT session_id AS sessionId, SUM(event_count) AS eventCount, SUM(raw_bytes) AS sourceBytes,
              MAX(archived_at) AS archivedAt, COUNT(*) AS generations
       FROM session_transcript_cold_archives GROUP BY session_id ORDER BY archivedAt DESC LIMIT ?`,
    )
    .all(limit);
  return [
    ...rows,
    ...cold.map((c) => ({ ...c, reason: 'deleted|archived', encoding: 'zstd', cold: true })),
  ];
}
