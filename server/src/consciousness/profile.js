import path from 'node:path';
import { getConfig } from '../config.js';
import * as identity from '../identity.js';
import * as notes from '../memory/notes.js';
import { callUpstreamOnce } from '../upstream.js';
import { atomicWrite, createLogger, ensureDir, todayStr, timeStr } from '../util.js';
import * as db from './db.js';
import * as events from './events.js';
import * as memoryWrite from './memoryWrite.js';
import * as store from './store.js';

const log = createLogger('consciousness:profile');

const PROFILE_INSTRUCTION = [
  '你是画像回顾器。',
  '输入：当前 USER.md + 最近一周的每日记忆；输入开头会给出“路径：<笔记文件>”。',
  '任务：维护「关于用户」的画像：挑出值得写入 USER.md 的稳定偏好/画像/沟通习惯（不要事件流水）。',
  '每条给出 text（一句话、只记一件事）、confidence 0–1、evidence 数组 [{"file":"<路径给出的笔记文件>","line":<该文件中的行号>}]；该行内容必须与候选有重叠，否则不会写入。',
  '只输出 JSON：{"user":[{"text":"...","confidence":0.8,"evidence":[{"file":"...","line":2}]}]}。不要解释。',
].join('\n');

function parseJson(text) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

/** 周日 22:00 画像回顾：读取近 7 天笔记 + USER.md，候选走统一记忆写入。 */
export async function runProfileReview({ date = todayStr() } = {}) {
  if (!db.isReady()) return { skipped: 'db-unavailable' };
  const recent = await notes.recentNotes(7, 400);
  if (!recent.length) {
    log.info('画像回顾：无笔记，空跑');
    return { ok: true, skipped: 'empty' };
  }
  const dates = await notes.listDates();
  const evidenceFile = dates.length ? `memory/${dates[0]}.md` : `memory/${date}.md`;
  try {
    const t0 = Date.now();
    const text = await callUpstreamOnce(
      [
        { role: 'system', content: PROFILE_INSTRUCTION },
        {
          role: 'user',
          content: [
            `路径：${evidenceFile}`,
            '',
            `# 当前 USER.md\n${(await identity.readDoc('USER.md')) || '（空）'}`,
            '',
            `# 最近一周笔记\n${recent.join('\n')}`,
          ].join('\n'),
        },
      ],
      { maxTokens: 1400, timeoutMs: 120000, sessionKey: `sp-task:profile:${date}` },
    );
    await events.appendLlmLog({
      task: 'profile',
      stage: 'review',
      model: (await import('../config.js')).getConfig().upstream?.model,
      ms: Date.now() - t0,
      ok: true,
    });
    const obj = parseJson(text);
    const items = Array.isArray(obj?.user) ? obj.user : [];
    const results = [];
    for (const raw of items) {
      const body = memoryWrite.appendMemory({
        file: 'USER.md',
        text: String(raw?.text || ''),
        entry: 'deep',
        evidence: Array.isArray(raw?.evidence) ? raw.evidence : [],
        confidence: Number(raw?.confidence) || 0,
      });
      results.push(await body);
    }
    const written = results.filter((r) => r.ok && !r.deduped).length;

    const rel = `memory/dreaming/profile/${date}.md`;
    const file = path.join(store.consciousnessRoot(), rel);
    await ensureDir(path.dirname(file));
    await atomicWrite(
      file,
      [
        `# 画像回顾 ${date}`,
        '',
        `- 输入：最近 7 天笔记 ${recent.length} 条；USER.md 条目 ${items.length}`,
        `- 写入：${written}`,
        '',
        '## 候选',
        ...items.map(
          (x, i) =>
            `- [${i + 1}] ${x.text}（confidence=${x.confidence}，evidence=${JSON.stringify(x.evidence || [])}）`,
        ),
      ].join('\n') + '\n',
    );
    const { appendDreamDiary } = await import('./dreaming.js');
    await appendDreamDiary(`- ${todayStr()} ${timeStr()} 画像回顾：候选 ${items.length}，写入 USER.md ${written}`);
    log.info(`画像回顾完成 items=${items.length} written=${written}`);
    return { ok: true, items: items.length, written, report: rel };
  } catch (e) {
    log.warn('画像回顾失败:', e.message);
    return { error: e.message };
  }
}
