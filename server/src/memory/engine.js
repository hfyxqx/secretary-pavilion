import { getConfig } from '../config.js';
import { callUpstreamOnce } from '../upstream.js';
import * as notes from './notes.js';
import { createLogger } from '../util.js';

const log = createLogger('memory');

const EXTRACT_INSTRUCTION = [
  '你是记忆抽取器，不是对话助手。',
  '从给定的这一轮对话里抽取值得长期记住的信息（用户偏好、身份事实、重要决定、进行中的事项）。',
  '只输出 JSON 数组，元素为短句字符串；没有值得记的内容就输出 []。不要任何解释。',
].join('\n');

const CONSOLIDATE_INSTRUCTION = [
  '你是记忆整理器（dreaming），不是对话助手。',
  '输入是最近几天的每日记忆笔记。',
  '任务：挑出值得进入长期记忆的条目，并归类：',
  '- memory：事件、决定、稳定事实 → 进入 MEMORY.md',
  '- user：用户偏好、画像、沟通习惯 → 进入 USER.md',
  '- diary：本次整理的简要过程说明（一两句话）→ 进入 DREAMS.md',
  '只输出 JSON：{"memory":["..."],"user":["..."],"diary":"..."}。没有的用空数组或空字符串。不要解释。',
].join('\n');

function parseJSONArray(text) {
  try {
    const m = /\[[\s\S]*\]/.exec(text);
    if (!m) return [];
    const arr = JSON.parse(m[0]);
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x.trim()) : [];
  } catch {
    return [];
  }
}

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

async function extractFile(userMsg, assistantMsg) {
  const transcript = `用户: ${String(userMsg).slice(0, 2000)}\n助手: ${String(assistantMsg).slice(0, 2000)}`;
  const text = await callUpstreamOnce(
    [
      { role: 'system', content: EXTRACT_INSTRUCTION },
      { role: 'user', content: transcript },
    ],
    { maxTokens: 400, timeoutMs: 30000 },
  );
  return parseJSONArray(text);
}

async function extractMem0(userMsg, assistantMsg) {
  const cfg = getConfig();
  const base = (cfg.mem0?.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('mem0.baseUrl 未配置');
  const res = await fetch(`${base}/memories`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.mem0.apiKey ? { Authorization: `Bearer ${cfg.mem0.apiKey}` } : {}),
    },
    body: JSON.stringify({
      messages: [
        { role: 'user', content: userMsg },
        { role: 'assistant', content: assistantMsg },
      ],
      user_id: 'xiaomo',
    }),
  });
  if (!res.ok) throw new Error(`Mem0 add 失败 ${res.status}`);
  return [];
}

export async function flushTurn({ userMsg, assistantMsg, endId }) {
  const provider = getConfig().memoryProvider || 'file';
  try {
    if (provider === 'mem0') {
      await extractMem0(userMsg, assistantMsg);
      return { ok: true, notes: 0, provider: 'mem0' };
    }
    const items = await extractFile(userMsg, assistantMsg);
    let count = 0;
    for (const item of items.slice(0, 5)) {
      if (await notes.appendNote(item, { source: endId })) count += 1;
    }
    return { ok: true, notes: count, provider: 'file' };
  } catch (e) {
    log.warn('记忆 flush 失败:', e.message);
    return { ok: false, error: e.message };
  }
}

let consolidating = false;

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
    const { writeDoc } = await import('../identity.js');
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    if (intents.memory.length) {
      await writeDoc('MEMORY.md', `## 整理于 ${stamp}\n${intents.memory.map((x) => `- ${x}`).join('\n')}\n`, 'append');
    }
    if (intents.user.length) {
      await writeDoc('USER.md', `## 整理于 ${stamp}\n${intents.user.map((x) => `- ${x}`).join('\n')}\n`, 'append');
    }
    const diary = `- ${stamp} 整理：提升 memory ${intents.memory.length} 条 / user ${intents.user.length} 条。${intents.diary || ''}`;
    await writeDoc('DREAMS.md', diary, 'append');
    return { ok: true, promoted: { memory: intents.memory.length, user: intents.user.length } };
  } catch (e) {
    log.warn('记忆整理失败:', e.message);
    return { error: e.message };
  } finally {
    consolidating = false;
  }
}

export async function search(query, limit = 5) {
  const provider = getConfig().memoryProvider || 'file';
  if (provider === 'mem0') {
    try {
      const cfg = getConfig();
      const base = (cfg.mem0?.baseUrl || '').replace(/\/+$/, '');
      if (base) {
        const res = await fetch(`${base}/memories/search`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(cfg.mem0.apiKey ? { Authorization: `Bearer ${cfg.mem0.apiKey}` } : {}),
          },
          body: JSON.stringify({ query, user_id: 'xiaomo', limit }),
        });
        if (res.ok) {
          const json = await res.json();
          const rows = Array.isArray(json) ? json : json?.results || [];
          return rows.map((r) => ({ date: 'mem0', line: r.memory || r.text || JSON.stringify(r), score: 1 }));
        }
      }
    } catch (e) {
      log.warn('Mem0 检索失败，退回本地笔记:', e.message);
    }
  }
  return notes.searchNotes(query, limit);
}

let consolidateTimer = null;

export function startConsolidateSchedule() {
  stopConsolidateSchedule();
  const interval = getConfig().consolidateIntervalMs || 0;
  if (interval > 0) {
    consolidateTimer = setInterval(() => {
      consolidate().catch((e) => log.warn('定时整理失败:', e.message));
    }, interval);
    if (consolidateTimer.unref) consolidateTimer.unref();
  }
}

export function stopConsolidateSchedule() {
  if (consolidateTimer) clearInterval(consolidateTimer);
  consolidateTimer = null;
}
