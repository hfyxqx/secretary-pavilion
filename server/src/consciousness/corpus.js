import path from 'node:path';
import { getConfig } from '../config.js';
import { atomicWrite, createLogger, ensureDir, todayStr } from '../util.js';
import * as db from './db.js';
import * as store from './store.js';

const log = createLogger('consciousness:corpus');

/**
 * 清单 3.3 语料切片：把窗口期内 user/assistant 正文抽成 txt，供梦境 Light 使用。
 * 过滤：非 user/assistant、空内容、cron/subagent 会话。
 */
export async function buildCorpusSlice({ date, days } = {}) {
  if (!db.isReady()) return null;
  const h = db.getDb();
  const windowDays = Math.max(1, Number(days || getConfig().consciousness?.dreaming?.corpusDays || 2));
  const day = date || todayStr();
  const end = new Date(`${day}T23:59:59.999`);
  const start = new Date(end);
  start.setDate(start.getDate() - windowDays);
  start.setHours(0, 0, 0, 0);

  const rows = h
    .prepare(
      `SELECT e.session_id AS sessionId, e.seq, e.event_json AS eventJson, e.created_at AS createdAt,
              n.kind AS kind
       FROM transcript_events e
       LEFT JOIN session_nodes n ON n.current_session_id = e.session_id
       WHERE e.created_at >= ? AND e.created_at <= ?
       ORDER BY e.created_at ASC, e.seq ASC`,
    )
    .all(start.getTime(), end.getTime());

  const lines = [];
  const sessions = new Set();
  let skipped = 0;
  for (const row of rows) {
    if (row.kind === 'cron' || row.kind === 'subagent') {
      skipped += 1;
      continue;
    }
    let evt;
    try {
      evt = JSON.parse(row.eventJson);
    } catch {
      skipped += 1;
      continue;
    }
    if (evt.type !== 'user' && evt.type !== 'assistant') {
      skipped += 1;
      continue;
    }
    const content = String(evt.content || '').trim();
    if (!content) {
      skipped += 1;
      continue;
    }
    lines.push(`[${row.sessionId}#${row.seq}] ${content.replace(/\r?\n/g, ' ')}`);
    sessions.add(row.sessionId);
  }

  const rel = `.dreams/session-corpus/${day}.txt`;
  if (!lines.length) return { path: rel, file: null, lines: 0, sessions: 0, skipped };
  const file = path.join(store.consciousnessRoot(), rel);
  await ensureDir(path.dirname(file));
  const body = `# corpus ${day} days=${windowDays}\n路径：${rel}\n\n${lines.join('\n')}\n`;
  await atomicWrite(file, body);
  log.info(`语料切片 ${rel} lines=${lines.length} sessions=${sessions.size} skipped=${skipped}`);
  return { path: rel, file, lines: lines.length, sessions: sessions.size, skipped };
}
