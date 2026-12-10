import { callUpstreamOnce } from '../upstream.js';
import * as identity from '../identity.js';
import * as notes from '../memory/notes.js';
import { createLogger } from '../util.js';
import { extractMemories } from './extract.js';

const log = createLogger('engine:builtin');

const CONSOLIDATE_INSTRUCTION = [
  '你是记忆整理器（dreaming），不是对话助手。',
  '输入是最近几天的每日记忆笔记。',
  '任务：挑出值得进入长期记忆的条目，并归类：',
  '- memory：事件、决定、稳定事实 → 进入 MEMORY.md',
  '- user：用户偏好、画像、沟通习惯 → 进入 USER.md',
  '- diary：本次整理的简要过程说明（一两句话）→ 进入 DREAMS.md',
  '只输出 JSON：{"memory":["..."],"user":["..."],"diary":"..."}。没有的用空数组或空字符串。不要解释。',
].join('\n');

function parseIntents(text) {
  try {
    const m = /\{[\s\S]*\}/.exec(text);
    if (!m) return null;
    const obj = JSON.parse(m[0]);
    return {
      memory: Array.isArray(obj.memory) ? obj.memory.filter((x) => typeof x === 'string' && x.trim()) : [],
      user: Array.isArray(obj.user) ? obj.user.filter((x) => typeof x === 'string' && x.trim()) : [],
      diary: typeof obj.diary === 'string' ? obj.diary : '',
    };
  } catch {
    return null;
  }
}

let consolidating = false;

export async function info() {
  return {
    id: 'builtin',
    label: '内置（代理自己维护）',
    ready: true,
    details: { daily: (await notes.listDates()).length },
  };
}

export async function persona() {
  return identity.inputSnapshot();
}

export async function recall(query, limit = 5) {
  return notes.searchNotes(query, limit);
}

export async function afterTurn({ userMsg, assistantMsg, endId }) {
  try {
    const items = await extractMemories(userMsg, assistantMsg);
    let count = 0;
    for (const item of items.slice(0, 5)) {
      if (await notes.appendNote(item, { source: endId })) count += 1;
    }
    return { ok: true, notes: count, provider: 'builtin' };
  } catch (e) {
    log.warn('记忆 flush 失败:', e.message);
    return { ok: false, error: e.message };
  }
}

export async function consolidate() {
  if (consolidating) return { skipped: 'running' };
  consolidating = true;
  try {
    const recent = await notes.recentNotes(2, 200);
    if (!recent.length) return { skipped: 'empty' };
    const text = await callUpstreamOnce(
      [
        { role: 'system', content: CONSOLIDATE_INSTRUCTION },
        { role: 'user', content: recent.join('\n') },
      ],
      { maxTokens: 800, timeoutMs: 60000 },
    );
    const intents = parseIntents(text);
    if (!intents) return { skipped: 'unparsable' };
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    if (intents.memory.length) {
      await identity.writeDoc('MEMORY.md', `## 整理于 ${stamp}\n${intents.memory.map((x) => `- ${x}`).join('\n')}\n`, 'append');
    }
    if (intents.user.length) {
      await identity.writeDoc('USER.md', `## 整理于 ${stamp}\n${intents.user.map((x) => `- ${x}`).join('\n')}\n`, 'append');
    }
    const diary = `- ${stamp} 整理：提升 memory ${intents.memory.length} 条 / user ${intents.user.length} 条。${intents.diary || ''}`;
    await identity.writeDoc('DREAMS.md', diary, 'append');
    return { ok: true, promoted: { memory: intents.memory.length, user: intents.user.length } };
  } catch (e) {
    log.warn('记忆整理失败:', e.message);
    return { error: e.message };
  } finally {
    consolidating = false;
  }
}

export async function notesList() {
  return notes.listDates();
}

export async function notesRead(date) {
  return notes.readNote(date);
}
