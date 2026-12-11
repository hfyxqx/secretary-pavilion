import { getConfig } from '../config.js';
import * as identity from '../identity.js';
import * as notes from '../memory/notes.js';
import { createLogger } from '../util.js';

const log = createLogger('engine:mem0');

function mem0Config() {
  return getConfig().consciousness?.mem0 || {};
}

function base() {
  return (mem0Config().baseUrl || '').replace(/\/+$/, '');
}

function headers() {
  const cfg = mem0Config();
  return {
    'Content-Type': 'application/json',
    ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
  };
}

export async function info() {
  return {
    id: 'mem0',
    label: 'Mem0 记忆服务',
    ready: Boolean(base()),
    error: base() ? undefined : '未配置 mem0.baseUrl',
    details: { baseUrl: base() },
  };
}

export async function persona() {
  return identity.inputSnapshot();
}

export async function recall(query, limit = 5) {
  const url = base();
  if (url) {
    try {
      const res = await fetch(`${url}/memories/search`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ query, user_id: 'secretary-pavilion', limit }),
      });
      if (res.ok) {
        const json = await res.json();
        const rows = Array.isArray(json) ? json : json?.results || [];
        if (rows.length) {
          return rows.map((r) => ({ date: 'mem0', line: r.memory || r.text || JSON.stringify(r), score: 1 }));
        }
      }
    } catch (e) {
      log.warn('Mem0 检索失败，退回本地笔记:', e.message);
    }
  }
  return notes.searchNotes(query, limit);
}

export async function afterTurn({ userMsg, assistantMsg }) {
  const url = base();
  if (!url) {
    log.warn('mem0.baseUrl 未配置，跳过记忆写入');
    return { ok: false, error: 'mem0.baseUrl 未配置' };
  }
  const res = await fetch(`${url}/memories`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      messages: [
        { role: 'user', content: userMsg },
        { role: 'assistant', content: assistantMsg },
      ],
      user_id: 'secretary-pavilion',
    }),
  });
  if (!res.ok) return { ok: false, error: `Mem0 add 失败 ${res.status}` };
  return { ok: true, notes: 0, provider: 'mem0' };
}

export async function notesList() {
  return notes.listDates();
}

export async function notesRead(date) {
  return notes.readNote(date);
}
