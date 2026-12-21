// 会话归档时的记忆抽取：不再每轮对话都调模型，只按归档设置（会话整理/手动归档）批量抽取。
import * as db from './db.js';
import { isBridgeSetupCommand } from '../prompt.js';
import { createLogger, todayStr } from '../util.js';

const log = createLogger('consciousness:session-memory');

const MAX_TRANSCRIPT_CHARS = 8000;
const MAX_TURN_CHARS = 1200;

function cursorKey(sessionId) {
  return `memory_extract_seq:${sessionId}`;
}

function cursorOf(sessionId) {
  if (!db.isReady()) return 0;
  try {
    return Number(db.kvGet(cursorKey(sessionId))) || 0;
  } catch {
    return 0;
  }
}

function stripReminders(text) {
  return String(text ?? '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 拼归档抽取用的紧凑对话文本：跳过纯安装指令回合，单条与总量都有截断。 */
export function buildMemoryTranscript(events) {
  const lines = [];
  let skipNextAssistant = false;
  for (const e of events || []) {
    const type = e?.type === 'assistant' ? 'assistant' : e?.type === 'user' ? 'user' : '';
    if (!type) continue;
    let content = stripReminders(e.content);
    if (!content) continue;
    if (type === 'user' && isBridgeSetupCommand(content)) {
      skipNextAssistant = true;
      continue;
    }
    if (type === 'assistant' && skipNextAssistant) {
      skipNextAssistant = false;
      continue;
    }
    skipNextAssistant = false;
    if (content.length > MAX_TURN_CHARS) content = `${content.slice(0, MAX_TURN_CHARS)}…`;
    lines.push(`${type === 'assistant' ? '助手' : '用户'}: ${content}`);
  }
  let text = lines.join('\n');
  if (text.length > MAX_TRANSCRIPT_CHARS) text = text.slice(-MAX_TRANSCRIPT_CHARS);
  return text;
}

/** 抽取一个会话尚未处理过的事件里的长期记忆；处理成功后用游标避免恢复/再次归档时重复抽取。 */
export async function extractMemoriesForSession({ sessionId = '', endId = '', events = [], at = Date.now() } = {}) {
  try {
    if (!sessionId || !Array.isArray(events) || !events.length) {
      return { ok: true, notes: 0, skipped: 'empty' };
    }
    const lastSeq = cursorOf(sessionId);
    const fresh = events.filter((e) => (Number(e?.seq) || 0) > lastSeq);
    if (!fresh.length) return { ok: true, notes: 0, skipped: 'no-new-events' };
    const maxSeq = Math.max(...fresh.map((e) => Number(e?.seq) || 0));
    const transcriptText = buildMemoryTranscript(fresh);
    if (!transcriptText) {
      if (db.isReady()) {
        try {
          db.kvSet(cursorKey(sessionId), String(maxSeq));
        } catch {
          // ignore
        }
      }
      return { ok: true, notes: 0, skipped: 'no-usable-turns' };
    }
    const lastEvent = [...fresh].reverse().find((e) => e?.createdAt) || null;
    const date = todayStr(new Date(Number(lastEvent?.createdAt) || at));
    const { flushArchivedSession } = await import('../memory/engine.js');
    const res = await flushArchivedSession({ sessionId, endId, transcriptText, date });
    if (res?.ok !== false && db.isReady()) {
      try {
        db.kvSet(cursorKey(sessionId), String(maxSeq));
      } catch {
        // ignore
      }
    }
    return { ...(res || {}), sessionId, events: fresh.length, date };
  } catch (e) {
    log.warn('归档记忆抽取失败:', e?.message || e);
    return { ok: false, error: e?.message || String(e), notes: 0 };
  }
}
