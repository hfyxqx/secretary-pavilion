import path from 'node:path';
import { promises as fs } from 'node:fs';
import { todayStr } from './util.js';
import { consciousnessRoot } from './consciousness/store.js';

/**
 * 归属判定（只用于注入时筛选，不改文档原文）：
 * - 字面强信号：盘符/Windows 路径 → 归「本机（Windows 桌面）」；软件名/工具名 → 归对应 agent 软件。
 * - 判不出来 → 通用，照常注入并记一笔待规范。
 * - 关键原则：宁可多注入，不错删。
 */

const SOFTWARE_PATTERNS = [
  ['openclaw', /\bopenclaw\b/i],
  ['openclaw', /\.openclaw[\\/]/i],
  ['operit', /\boperit\b/i],
  ['hermes', /\bhermes\b/i],
  ['claude-code', /\bclaude\s*code\b/i],
  ['codex', /\bcodex\b/i],
  ['trae', /\btrae\b/i],
];

const WINDOWS_PATH_RE = /(?:[A-Za-z]:[\\/]|~[\\/]\.(?:openclaw|clawdbot|moltbot)|%LOCALAPPDATA%[\\/]|%USERPROFILE%[\\/])/i;

/** 当前这只手是否跑在 Windows 本机（Operit 之类移动端提示词里带 Android 终端，视为非本机）。 */
export function isLocalWindowsHand({ endId = '', software = '', handPrompt = '' } = {}) {
  const prompt = String(handPrompt || '');
  const id = String(endId || '').toLowerCase();
  const sw = String(software || '').toLowerCase();
  if (/android|proot|termux/i.test(prompt)) return false;
  if (/\bios\b|iphone|ipad/i.test(prompt) && !/windows/i.test(prompt)) return false;
  if (id === 'operit' || sw === 'operit') return false;
  if (id === 'desktop') return true;
  if (/windows/i.test(prompt)) return true;
  return true;
}

function normalizeSoftware(software) {
  return String(software || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-');
}

function softwareOwnersIn(line) {
  const out = [];
  for (const [id, re] of SOFTWARE_PATTERNS) {
    if (re.test(line) && !out.includes(id)) out.push(id);
  }
  return out;
}

/** 单行归属：返回 { owner: 'universal' | 'windows' | 'software:<id>', software: string[], windows: boolean } */
export function classifyLine(line) {
  const text = String(line ?? '');
  const softwares = softwareOwnersIn(text);
  const windows = WINDOWS_PATH_RE.test(text);
  let owner = 'universal';
  if (softwares.length === 1) owner = `software:${softwares[0]}`;
  else if (softwares.length > 1) owner = 'universal';
  else if (windows) owner = 'windows';
  return { owner, software: softwares, windows };
}

function lineBelongsToHand(info, hand) {
  if (info.owner === 'universal') return true;
  const curSw = normalizeSoftware(hand.software);
  const curEnd = String(hand.endId || '').toLowerCase();
  if (info.owner === 'windows') return hand.localWindows !== false;
  if (info.owner.startsWith('software:')) {
    const sw = info.owner.slice('software:'.length);
    if (sw === curSw) return true;
    if (curEnd && sw === curEnd) return true;
    // OpenClaw 桌面板可能只带 end=desktop、软件名尚未识别
    if (sw === 'openclaw' && curEnd === 'desktop') return true;
    return false;
  }
  return true;
}

const SECTIONS_SOFTWARE_ALIAS = { desktop: 'openclaw' };

function makeHand(ctx = {}) {
  return {
    endId: String(ctx.endId || '').toLowerCase(),
    software: normalizeSoftware(ctx.software),
    localWindows: isLocalWindowsHand({ endId: ctx.endId, software: ctx.software, handPrompt: ctx.handPrompt }),
  };
}

/**
 * 混写句子拆子句：按分号/句号/竖线切开，规则子句留下、带路径或别家软件信号的子句略过。
 * 返回 { text, dropped, trimmed }; trimmed 表示整行都被略过。
 */
function keepClauses(line, hand) {
  const info = classifyLine(line);
  if (lineBelongsToHand(info, hand)) return { text: line, dropped: [], trimmed: false };
  // 表格行/代码类整行判定，拆半截会变成残表
  if (/^\s*\|/.test(line) || /^\s*</.test(line)) {
    return { text: '', dropped: [{ line, owner: info.owner }], trimmed: true };
  }
  const segments = String(line).split(/([；;。｜|])/);
  const kept = [];
  let removedOwner = info.owner;
  for (let i = 0; i < segments.length; i += 2) {
    const seg = segments[i];
    const sep = segments[i + 1] || '';
    if (!seg || !seg.trim()) {
      if (kept.length && sep) kept.push(sep);
      continue;
    }
    const segInfo = classifyLine(seg);
    if (lineBelongsToHand(segInfo, hand)) {
      kept.push(seg + sep);
    } else {
      removedOwner = removedOwner || segInfo.owner;
    }
  }
  const text = kept.join('').replace(/[\s；;｜|]+$/, '');
  // 只剩列表符号或过短的碎片不要（避免留下没意义的 `-`）
  const bare = text.replace(/^\s*[-*+]\s*/, '').trim();
  if (!bare || bare.length < 4) return { text: '', dropped: [{ line, owner: removedOwner }], trimmed: true };
  return { text, dropped: [{ line, owner: removedOwner }], trimmed: false };
}

/**
 * 按当前手筛选一段核心文档正文（逐行，代码围栏按块处理）。
 * 返回 { text, dropped: [{ line, owner }] }。
 */
export function filterTextForHand(text, ctx = {}) {
  const hand = makeHand(ctx);
  const lines = String(text ?? '').split(/\r?\n/);
  const out = [];
  const dropped = [];
  let fence = null; // 当前代码围栏块缓存

  const flushFence = () => {
    if (!fence) return;
    const block = fence.join('\n');
    // 代码围栏里含 Windows 路径且当前不是本机手 → 整块略过
    if (WINDOWS_PATH_RE.test(block) && hand.localWindows === false) {
      const firstContent = block.split('\n').find((l) => l.trim() && !/^\s*```/.test(l)) || block.split('\n')[0];
      dropped.push({ line: firstContent || '```', owner: 'windows' });
    } else {
      out.push(...fence);
    }
    fence = null;
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (fence) {
        fence.push(line);
        flushFence();
      } else {
        fence = [line];
      }
      continue;
    }
    if (fence) {
      fence.push(line);
      continue;
    }
    const res = keepClauses(line, hand);
    if (res.text) out.push(res.text);
    for (const d of res.dropped) dropped.push(d);
  }
  if (fence) flushFence();
  return { text: out.join('\n'), dropped };
}

/**
 * 判断 tools.md 某个分节 key 是否属于当前这只手。
 * 现有分节都是按端/软件存的：end:<端id>、<软件id>:<...>、<软件id>（偏好按软件分节）。
 */
export function sectionBelongsToHand(key, ctx = {}) {
  const k = String(key || '').trim();
  if (!k) return true;
  let owner = '';
  if (k.startsWith('end:')) owner = k.slice(4).toLowerCase();
  else if (k.includes(':')) owner = k.split(':')[0].toLowerCase();
  else owner = k.toLowerCase();
  if (!owner) return true;
  if (owner === 'general' || owner === 'common') return true;
  const curEnd = String(ctx.endId || '').toLowerCase();
  const curSw = normalizeSoftware(ctx.software);
  if (owner === curEnd) return true;
  if (curSw && owner === curSw) return true;
  if (SECTIONS_SOFTWARE_ALIAS[owner] && SECTIONS_SOFTWARE_ALIAS[owner] === curSw) return true;
  if (SECTIONS_SOFTWARE_ALIAS[curEnd] && owner === SECTIONS_SOFTWARE_ALIAS[curEnd]) return true;
  return false;
}

function deferredFile() {
  return path.join(consciousnessRoot(), 'notes', 'ownership-deferred.jsonl');
}

const recorded = new Set();

/**
 * 把本轮因归属对不上而略过的行记一笔（去重、不阻塞）。
 * 这些记录用于后续规范化（哪类写法需要定归属）；不自动改文档。
 */
export async function recordDeferred(dropped, meta = {}) {
  const list = (dropped || []).filter((d) => String(d?.line || '').trim());
  if (!list.length) return 0;
  const file = deferredFile();
  let added = 0;
  const rows = [];
  const fileLabel = (d) => String(d.file || meta.file || '');
  for (const d of list.slice(0, 50)) {
    const line = String(d.line).trim().slice(0, 400);
    const key = `${meta.endId || ''}|${fileLabel(d)}|${line}`;
    if (recorded.has(key)) continue;
    recorded.add(key);
    rows.push(
      JSON.stringify({
        ts: Date.now(),
        date: todayStr(),
        endId: meta.endId || '',
        software: meta.software || '',
        file: fileLabel(d),
        owner: d.owner || '',
        line,
      }),
    );
    added += 1;
  }
  if (added) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, `${rows.join('\n')}\n`, 'utf8');
  }
  return added;
}

/** 读取归属记录并汇总（给每日维护/健康巡检看是否需要补规范化）。 */
export async function summarizeDeferred({ limit = 20 } = {}) {
  const text = await fs.readFile(deferredFile(), 'utf8').catch(() => '');
  const counts = new Map();
  let total = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      const key = `${rec.file || ''} :: ${String(rec.line || '').slice(0, 120)}`;
      counts.set(key, (counts.get(key) || 0) + 1);
      total += 1;
    } catch {
      // skip
    }
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([line, n]) => ({ line, n }));
  return { total, distinct: counts.size, top };
}
