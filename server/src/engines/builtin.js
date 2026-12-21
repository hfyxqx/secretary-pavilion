import { getConfig } from '../config.js';
import * as identity from '../identity.js';
import * as notes from '../memory/notes.js';
import { createLogger, estimateTokens } from '../util.js';
import { extractMemoriesFromTranscript } from './extract.js';
import * as db from '../consciousness/db.js';
import * as dreaming from '../consciousness/dreaming.js';
import * as index from '../consciousness/index.js';
import * as schedule from '../consciousness/schedule.js';
import * as transcript from '../consciousness/transcript.js';
import * as vault from '../consciousness/vault.js';

const log = createLogger('engine:builtin');

export async function info() {
  const daily = (await notes.listDates()).length;
  const projects = (await vault.listProjects()).length;
  const layers = await vault.listKbLayers();
  const kb = layers.reduce((n, l) => n + l.count, 0);
  const indexStats = index.indexStats();
  return {
    id: 'builtin',
    label: '内置（默认自带整套机制）',
    ready: true,
    details: {
      persona: identity.CORE_FILES.length,
      daily,
      projects,
      kb,
      db: db.isReady(),
      indexChunks: indexStats.chunks,
      indexSources: indexStats.sources,
      schedule: schedule.status().times,
    },
  };
}

export async function persona() {
  return identity.inputSnapshot();
}

export async function recall(query, limit = 5) {
  const merged = [];
  const seen = new Set();
  // 索引通道用 RRF（≈1/(60+rank)），notes 通道是裸计数；这里把 notes 也折算成 RRF 量纲，
  // 且给索引通道 10% 的微弱优势（语义优先），避免“字面重复最多”的笔记压过语义命中（P3）。
  for (const hit of await index.searchIndex(query, limit)) {
    const key = `${hit.date}|${hit.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(hit);
  }
  const noteHits = await notes.searchNotes(query, limit);
  noteHits.forEach((hit, rank) => {
    const key = `${hit.date}|${hit.line}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({ ...hit, score: (1 / (60 + rank)) * 0.9 });
  });
  merged.sort((a, b) => b.score - a.score);
  return merged.slice(0, limit);
}

export async function afterTurn({ userMsg, assistantMsg, endId, sessionId }) {
  try {
    if (sessionId) {
      await transcript.appendTurn({ sessionId, endId, userMsg, assistantMsg });
    }
    // 入口 2：用户明说「记住：…」→ 走统一记忆写入
    const memo = /^记住[:：]\s*([\s\S]+)$/.exec(String(userMsg || '').trim());
    if (memo?.[1]) {
      const { appendMemory } = await import('../consciousness/memoryWrite.js');
      await appendMemory({ file: 'MEMORY.md', text: memo[1].split(/\r?\n/)[0], entry: 'user-explicit' });
    }
    return { ok: true, notes: 0, provider: 'builtin' };
  } catch (e) {
    log.warn('记忆 flush 失败:', e.message);
    return { ok: false, error: e.message };
  }
}

/** 会话归档时从整段对话抽取长期记忆（不再每轮抽取；由手动归档/会话整理跟着归档设置触发）。 */
export async function archiveSession({ transcriptText = '', endId = '', date = '' } = {}) {
  try {
    const items = await extractMemoriesFromTranscript(transcriptText);
    // 一条归档会话只写一条记录：多个要点合并成一句，不按一句一条拆开
    const merged = items
      .map((x) => String(x || '').trim())
      .filter(Boolean)
      .join('；');
    if (!merged) return { ok: true, notes: 0, provider: 'builtin' };
    const wrote = await notes.appendNote(merged, { source: endId, ...(date ? { date } : {}) });
    return { ok: true, notes: wrote ? 1 : 0, provider: 'builtin' };
  } catch (e) {
    log.warn('归档记忆抽取失败:', e.message);
    return { ok: false, error: e.message, provider: 'builtin' };
  }
}

export async function consolidate() {
  return dreaming.dream({ days: getConfig().consciousness?.consolidateDays || 3 });
}

export async function notesList() {
  return notes.listDates();
}

export async function notesRead(date) {
  return notes.readNote(date);
}

export async function listProjects() {
  return vault.listProjects();
}

export async function readProject(name) {
  return vault.readProject(name);
}

export async function kbTree() {
  return vault.listKbLayers();
}

export async function kbList(layerName, dir = '') {
  return vault.kbList(layerName, dir);
}

export async function kbRead(relPath) {
  return vault.kbRead(relPath);
}

export function coreDocs() {
  return identity.CORE_FILES;
}

export function docTokens(text) {
  return estimateTokens(text);
}
