import path from 'node:path';
import { promises as fs } from 'node:fs';
import { getConfig } from '../config.js';
import * as identity from '../identity.js';
import * as notes from '../memory/notes.js';
import { callUpstreamOnce } from '../upstream.js';
import { atomicWrite, createLogger, ensureDir, estimateTokens, readFileIfExists, todayStr, timeStr } from '../util.js';
import * as db from './db.js';
import * as index from './index.js';
import * as store from './store.js';
import * as transcript from './transcript.js';
import * as vault from './vault.js';

const log = createLogger('consciousness:dreaming');

const GEN_START = '<!-- secretary-pavilion:dreaming:diary:start -->';
const GEN_END = '<!-- secretary-pavilion:dreaming:diary:end -->';

const DREAM_INSTRUCTION = [
  '你是记忆整理器（dreaming），不是对话助手。',
  '输入：当前 MEMORY.md、当前 USER.md、最近几天的每日记忆笔记。',
  '任务：从每日笔记里挑出值得进入长期记忆的内容，并给出修正/合并意图：',
  '- memory：事件、决定、稳定事实 → 写入 MEMORY.md',
  '- user：用户偏好、画像、沟通习惯 → 写入 USER.md',
  '- 每条可带 replaces 数组：若某条新内容是在修正/替代已有条目，把被替代条目的关键片段放进 replaces，旧行会被删除后写入新行',
  '- 重复或同义内容不要重复提升',
  '- diary：本次整理的简要说明（一两句话）',
  '只输出 JSON：{"promote":{"memory":[{"text":"...","replaces":["..."]}],"user":[{"text":"...","replaces":["..."]}]},"diary":"..."}',
  '没有内容时用空数组。不要解释，不要 Markdown 代码块。',
].join('\n');

let dreaming = false;

function parseIntents(text) {
  try {
    const m = /\{[\s\S]*\}/.exec(text);
    if (!m) return null;
    const obj = JSON.parse(m[0]);
    const clean = (arr) =>
      Array.isArray(arr)
        ? arr
            .filter((x) => x && typeof x.text === 'string' && x.text.trim())
            .map((x) => ({
              text: x.text.trim(),
              replaces: Array.isArray(x.replaces) ? x.replaces.filter((r) => typeof r === 'string' && r.trim().length >= 4) : [],
            }))
        : [];
    return {
      memory: clean(obj?.promote?.memory),
      user: clean(obj?.promote?.user),
      diary: typeof obj.diary === 'string' ? obj.diary : '',
    };
  } catch {
    return null;
  }
}

function normalizeLine(line) {
  return line.replace(/^[-*]\s+/, '').replace(/\s+/g, ' ').trim();
}

function applyPromotions(current, items) {
  const lines = current.replace(/\r?\n$/, '').split(/\r?\n/);
  const removed = [];
  const keptLines = lines.filter((line) => {
    const norm = normalizeLine(line);
    if (!norm) return true;
    const hit = items.some((item) => item.replaces.some((r) => norm.includes(r.replace(/\s+/g, ' ').trim())));
    if (hit) removed.push(norm);
    return !hit;
  });
  const existing = new Set(keptLines.map((l) => normalizeLine(l)));
  const added = [];
  for (const item of items) {
    const norm = normalizeLine(item.text);
    if (!norm || existing.has(norm)) continue;
    existing.add(norm);
    added.push(`- ${item.text}`);
  }
  if (!added.length && !removed.length) return { text: current, added: 0, removed: 0 };
  const stamp = `${todayStr()} ${timeStr()}`;
  const next = [...keptLines];
  if (added.length) {
    next.push('', `## 整理于 ${stamp}`, ...added);
  }
  return { text: `${next.join('\n').replace(/\s+$/, '')}\n`, added: added.length, removed: removed.length };
}

function enforceBudget(text, budgetTokens) {
  if (!budgetTokens || estimateTokens(text) <= budgetTokens) return { text, dropped: 0 };
  const sections = text.split(/\n(?=## )/);
  if (sections.length <= 2) return { text, dropped: 0 };
  let dropped = 0;
  // 保护第一个（头部）区块，从最旧的“## 整理于”区块开始淘汰
  while (sections.length > 2 && estimateTokens(sections.join('\n')) > budgetTokens) {
    sections.splice(1, 1);
    dropped += 1;
  }
  return { text: `${sections.join('\n').replace(/\s+$/, '')}\n`, dropped };
}

function setGeneratedRegion(text, inner) {
  const startIdx = text.indexOf(GEN_START);
  const endIdx = text.indexOf(GEN_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    return `${text.slice(0, startIdx + GEN_START.length)}\n${inner}\n${text.slice(endIdx)}`;
  }
  return `${text.replace(/\s+$/, '')}\n\n${GEN_START}\n${inner}\n${GEN_END}\n`;
}

function generatedInner(text) {
  const startIdx = text.indexOf(GEN_START);
  const endIdx = text.indexOf(GEN_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return '';
  return text.slice(startIdx + GEN_START.length, endIdx).trim();
}

async function appendDreamDiary(line) {
  const file = path.join(store.consciousnessRoot(), 'DREAMS.md');
  const current = (await readFileIfExists(file)) ?? '# 整理日志\n';
  const prev = generatedInner(current);
  const lines = prev ? prev.split(/\r?\n/).filter(Boolean) : [];
  lines.push(line);
  const trimmed = lines.slice(-80).join('\n');
  await atomicWrite(file, setGeneratedRegion(current, trimmed));
}

export async function snapshotCore() {
  if (!db.isReady()) return null;
  const dir = path.join(store.snapshotDir(), new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19));
  await ensureDir(dir);
  for (const file of store.coreDocFiles()) {
    const src = path.join(store.consciousnessRoot(), file);
    const text = await readFileIfExists(src);
    if (text !== null) await fs.writeFile(path.join(dir, file), text);
  }
  return dir;
}

async function writeDreamArtifacts({ date, recentCount, promotions, diary }) {
  const base = path.join(store.consciousnessRoot(), 'memory', 'dreaming');
  const light = [
    `# ${date} light`,
    '',
    `- 输入：最近 ${recentCount} 条每日笔记`,
    `- 时间：${new Date().toISOString()}`,
    '',
  ].join('\n');
  const rem = [`# ${date} rem`, '', diary || '（本次无整理说明）', ''].join('\n');
  const deep = [
    `# ${date} deep`,
    '',
    `## MEMORY 提升 ${promotions.memory.added} 条 / 修正 ${promotions.memory.removed} 条`,
    ...promotions.memory.items.map((t) => `- ${t}`),
    '',
    `## USER 提升 ${promotions.user.added} 条 / 修正 ${promotions.user.removed} 条`,
    ...promotions.user.items.map((t) => `- ${t}`),
    '',
  ].join('\n');
  await atomicWrite(path.join(base, 'light', `${date}.md`), light);
  await atomicWrite(path.join(base, 'rem', `${date}.md`), rem);
  await atomicWrite(path.join(base, 'deep', `${date}.md`), deep);
}

export async function dream({ days } = {}) {
  if (!db.isReady()) return { skipped: 'db-unavailable' };
  if (dreaming) return { skipped: 'running' };
  dreaming = true;
  try {
    const cfg = getConfig();
    const windowDays = Math.max(1, Number(days || cfg.consciousness?.consolidateDays || 3));
    const recent = await notes.recentNotes(windowDays, 400);
    if (!recent.length) return { skipped: 'empty' };

    await snapshotCore();
    const memoryText = await identity.readDoc('MEMORY.md');
    const userText = await identity.readDoc('USER.md');
    const payload = [
      `# 当前 MEMORY.md\n${memoryText || '（空）'}`,
      `# 当前 USER.md\n${userText || '（空）'}`,
      `# 最近每日笔记\n${recent.join('\n')}`,
    ].join('\n\n');

    const text = await callUpstreamOnce(
      [
        { role: 'system', content: DREAM_INSTRUCTION },
        { role: 'user', content: payload },
      ],
      {
        maxTokens: 1400,
        timeoutMs: 120000,
        sessionKey: `secretary-pavilion-dream-${Date.now()}`,
      },
    );
    const intents = parseIntents(text);
    if (!intents) return { skipped: 'unparsable' };

    const mem = applyPromotions(memoryText, intents.memory);
    const usr = applyPromotions(userText, intents.user);
    const budget = Number(cfg.consciousness?.coreTokenBudget) || 12000;
    const memFinal = enforceBudget(mem.text, budget);
    const usrFinal = enforceBudget(usr.text, budget);
    if (memFinal.text !== memoryText) await identity.writeDoc('MEMORY.md', memFinal.text, 'replace');
    if (usrFinal.text !== userText) await identity.writeDoc('USER.md', usrFinal.text, 'replace');

    const stamp = new Date().toISOString().slice(11, 16);
    const diary = `- ${todayStr()} ${stamp} 整理：memory +${mem.added}/−${mem.removed}，user +${usr.added}/−${usr.removed}${intents.diary ? `；${intents.diary}` : ''}`;
    await appendDreamDiary(diary);
    await writeDreamArtifacts({
      date: todayStr(),
      recentCount: recent.length,
      promotions: {
        memory: { added: mem.added, removed: mem.removed, items: intents.memory.map((x) => x.text) },
        user: { added: usr.added, removed: usr.removed, items: intents.user.map((x) => x.text) },
      },
      diary: intents.diary,
    });

    await index.rebuildIndex();
    return {
      ok: true,
      promoted: { memory: mem.added, user: usr.added },
      replaced: { memory: mem.removed, user: usr.removed },
      droppedSections: { memory: memFinal.dropped, user: usrFinal.dropped },
    };
  } catch (e) {
    log.warn('整理提升失败:', e.message);
    return { error: e.message };
  } finally {
    dreaming = false;
  }
}

export async function tidy() {
  if (!db.isReady()) return { skipped: 'db-unavailable' };
  const sessions = transcript.listUnarchivedSessions();
  const exported = [];
  for (const session of sessions) {
    const events = transcript.eventsFor(session.sessionId);
    if (!events.length) continue;
    const rel = await vault.exportSession({
      sessionId: session.sessionId,
      endId: session.endId,
      events,
      createdAt: session.createdAt,
    });
    if (rel) {
      transcript.markArchived(session.sessionId, rel);
      exported.push(rel);
    }
  }
  log.info(`会话整理完成 sessions=${exported.length}`);
  return { sessions: exported.length, files: exported.slice(0, 20) };
}
