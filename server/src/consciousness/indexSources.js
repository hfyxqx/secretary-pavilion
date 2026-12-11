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
export const KB_INDEX_LAYERS = ['10-素材', '30-背景', '40-知识', '45-派生', '50-文献'];

/**
 * 会话索引源：只从 transcript_events 读。
 * 注：已归档（archived）会话仍入索引——这是有意设计：已结束的对话恰恰最需要被回顾；
 * 召回结果用 hit.archived 标注，与活会话同权（不做降权），供上层展示区分。
 */
export function collectSessionDocs({ onlyChanged = false } = {}) {
  if (!db.isReady()) return [];
  const h = db.getDb();
  const sessions = h
    .prepare(
      `SELECT session_id AS sessionId, COUNT(*) AS n, MAX(seq) AS maxSeq, MAX(created_at) AS lastAt
       FROM transcript_events GROUP BY session_id`,
    )
    .all();
  const docs = [];
  for (const s of sessions) {
    if (onlyChanged) {
      const st = h.prepare('SELECT indexed_seq FROM session_transcript_index_state WHERE session_id = ?').get(s.sessionId);
      if (st && Number(st.indexed_seq) === Number(s.maxSeq)) continue;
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
    docs.push({
      path: `sessions:${s.sessionId}`,
      source: 'sessions',
      text,
      hash: sha256(text),
      sessionId: s.sessionId,
      seqByLine,
      maxSeq: Number(s.maxSeq),
    });
  }
  return docs;
}

export async function collectKbDocs() {
  const root = store.vaultRoot();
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
      const rel = path.relative(root, full).replace(/\\/g, '/');
      docs.push({
        path: `kb:${rel}`,
        source: 'kb',
        text,
        hash: sha256(text),
        rel,
        mtime: st.mtimeMs,
        size: st.size,
      });
    }
  }
  return docs;
}

export function pathToSessionId(p) {
  return String(p || '').startsWith('sessions:') ? String(p).slice('sessions:'.length) : null;
}
