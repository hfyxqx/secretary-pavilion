import path from 'node:path';
import { promises as fs } from 'node:fs';
import { sha256 } from '../util.js';
import * as db from './db.js';
import * as store from './store.js';
import * as vault from './vault.js';

/**
 * 清单 4.3 索引源硬规则：
 *  - 会话一律从 transcript_events 读（source='sessions'，path='sessions:<id>'）
 *  - 知识库独有分区从文件读（source='kb'，path='kb:<层>/<相对路径>'）
 *  - 20-对话 / 每日记忆 / dreaming 产物 / corpus / 核心文档 一律不入索引
 */
export const KB_INDEX_LAYERS = ['10-素材', '30-背景', '40-知识', '50-派生', '60-文献'];

/**
 * 会话索引源：只从 transcript_events 读。
 * 注：已归档（archived）会话仍入索引——这是有意设计：已结束的对话恰恰最需要被回顾；
 * 召回结果用 hit.archived 标注，与活会话同权（不做降权），供上层展示区分。
 */
export function collectSessionDocs({ onlyChanged = false, forceSessionIds = [] } = {}) {
  if (!db.isReady()) return [];
  const h = db.getDb();
  const force = new Set(forceSessionIds.map(String));
  const sessions = h
    .prepare(
      `SELECT session_id AS sessionId, COUNT(*) AS n, MAX(seq) AS maxSeq, MAX(created_at) AS lastAt
       FROM transcript_events GROUP BY session_id`,
    )
    .all();
  const docs = [];
  for (const s of sessions) {
    const forced = force.has(String(s.sessionId));
    if (onlyChanged && !forced) {
      const st = h
        .prepare('SELECT indexed_seq, needs_rebuild FROM session_transcript_index_state WHERE session_id = ?')
        .get(s.sessionId);
      if (st && !Number(st.needs_rebuild) && Number(st.indexed_seq) === Number(s.maxSeq)) continue;
    }
    const rows = h
      .prepare('SELECT seq, event_json AS eventJson FROM transcript_events WHERE session_id = ? ORDER BY seq ASC')
      .all(s.sessionId);
    const lines = [];
    const seqByLine = [];
    for (const row of rows) {
      let evt;
      try {
        evt = JSON.parse(row.eventJson);
      } catch {
        continue;
      }
      if (evt.type !== 'user' && evt.type !== 'assistant') continue;
      const content = String(evt.content || '').trim();
      if (!content) continue;
      for (const piece of content.split(/\r?\n/)) {
        lines.push(`[${row.seq}] ${evt.type}: ${piece}`);
        seqByLine.push(Number(row.seq));
      }
    }
    if (!lines.length) continue;
    const text = lines.join('\n');
    const doc = {
      path: `sessions:${s.sessionId}`,
      source: 'sessions',
      text,
      hash: sha256(text),
      sessionId: s.sessionId,
      seqByLine,
      maxSeq: Number(s.maxSeq),
    };
    if (forced) doc.force = true; // 回补向量：内容未变也要重入
    docs.push(doc);
  }
  return docs;
}

/** 全部有事件的会话路径（增量时 docs 只含变更会话，删除判定必须用全量路径）。 */
export function allSessionPaths() {
  if (!db.isReady()) return [];
  return db
    .getDb()
    .prepare('SELECT DISTINCT session_id AS id FROM transcript_events')
    .all()
    .map((r) => `sessions:${r.id}`);
}

export async function collectKbDocs({ existing = null, forcePaths = [] } = {}) {
  const root = store.vaultRoot();
  const force = forcePaths instanceof Set ? forcePaths : new Set(forcePaths || []);
  const docs = [];
  for (const layer of KB_INDEX_LAYERS) {
    const files = await vault.listMd(path.join(root, layer));
    for (const full of files) {
      // 分区 README 是给人导航的指针，不作为知识入库
      if (path.basename(full).toLowerCase() === 'readme.md') continue;
      let st;
      try {
        st = await fs.stat(full);
      } catch {
        continue;
      }
      const rel = path.relative(root, full).replace(/\\/g, '/');
      const p = `kb:${rel}`;
      const ex = existing?.get?.(p);
      const forced = force.has(p);
      // mtime+size 未变且已索引：复用旧哈希，不读正文（增量省 IO；强制回补除外）
      if (ex && !forced && Number(ex.size) === Number(st.size) && Number(ex.mtime) === st.mtimeMs) {
        docs.push({ path: p, source: 'kb', hash: ex.hash, rel, mtime: st.mtimeMs, size: st.size, text: null, unchanged: true });
        continue;
      }
      const len = Math.min(st.size, 400_000);
      const fh = await fs.open(full, 'r');
      let text = '';
      try {
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, 0);
        text = buf.toString('utf8');
      } finally {
        await fh.close();
      }
      if (!text.trim()) continue;
      const doc = { path: p, source: 'kb', text, hash: sha256(text), rel, mtime: st.mtimeMs, size: st.size };
      if (forced) doc.force = true;
      docs.push(doc);
    }
  }
  return docs;
}

export function pathToSessionId(p) {
  return String(p || '').startsWith('sessions:') ? String(p).slice('sessions:'.length) : null;
}
