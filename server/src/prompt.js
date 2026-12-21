import path from 'node:path';
import { promises as fs } from 'node:fs';
import { DATA_DIR, getConfig } from './config.js';
import { atomicWrite, createLogger, ensureDir, genId, readFileIfExists, sha256 } from './util.js';
import { getEngine } from './engines/index.js';
import { callUpstreamOnce, callUpstreamStream } from './upstream.js';
import * as identity from './identity.js';
import { guessSoftware, endIdForSoftware } from './software.js';

export { guessSoftware, endIdForSoftware };

const log = createLogger('prompt');
export const PROMPTS_DIR = path.join(DATA_DIR, 'prompts');
const UNIFIED_FILE = path.join(PROMPTS_DIR, 'unified.md');
const UNIFIED_META_FILE = path.join(PROMPTS_DIR, 'unified.meta.json');

/** 端标识用于拼文件名，必须先清洗，防止路径穿越。 */
function sanitizeEnd(endId) {
  const clean = String(endId || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '_')
    .slice(0, 64);
  return clean || 'unknown';
}

async function personaBrief() {
  try {
    const p = await getEngine().persona();
    const text = String(p['SOUL.md'] || '').trim();
    return text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text;
  } catch {
    return '';
  }
}

const MERGE_INSTRUCTION = [
  '你是系统提示词整理器，不是对话助手。',
  '输入包含两部分：1) 智能体本体（人格、身份、运行准则、用户画像、长期记忆）；2) 它名下各只「手」的资料——每只手是一个 agent 软件，带来自己的能力、环境与界面约定（按端分组）。',
  '任务：把本体与各手资料合并为一段连贯、无冲突、可直接作为系统提示词使用的文本，输出 Markdown。',
  '要求：',
  '- 必须完整保留本体的实质内容，用合适的小节组织；',
  '- 每只手以独立小节描述（能力、环境、约定），保留其特征信息，不得当作噪音删除；',
  '- 各手提示词中重复的规则去重合并；冲突时以本体人格与运行准则为准；',
  '- 不虚构任何输入中没有的事实；某只手的资料为空时如实略过；',
  '- 只输出合并后的系统提示词正文，不要任何解释、前言或代码围栏。',
].join('\n');

const MERGE_INCREMENTAL_INSTRUCTION = [
  '你是系统提示词整理器，不是对话助手。',
  '输入包含：1) 智能体当前的统一系统提示词全文（现有版本）；2) 本次新收纳（或更新）的「手」的资料——每只手是一个 agent 软件，带来自己的能力、环境与界面约定。',
  '任务：把新手的资料增量并入现有提示词，输出完整更新稿。',
  '要求：',
  '- 现有版本中与这些手无关的部分一字不动；',
  '- 每只手以独立小节描述（能力、环境、约定），已有该手小节则更新它，没有则加入合适位置；',
  '- 冲突时以现有版本中的人格与运行准则为准；不虚构、不重复已有内容；',
  '- 只输出更新后的系统提示词正文，不要任何解释、前言或代码围栏。',
].join('\n');

function buildSegmentInstruction(personaText) {
  const head = [
    '【你不是对话助手，而是“多端智能体代理”的提示词整理器】',
    '背景：一个统一智能体运行在代理里，拥有自己的人格、身份与长期记忆（由代理单独维护）。它的能力通过若干 agent 软件注入，这些软件相当于智能体的不同“手”；统一意识需要认识每只手的能力与特点。',
  ];
  if (personaText) {
    head.push('【你就是这个统一智能体。以下是你自己当前的人格与身份，冲突判断以它为准】');
    head.push(personaText);
    head.push('【你的人格与身份到此为止，以下规则中的「你自己」都指上文这个统一智能体】');
  }
  head.push(
    '你收到的片段来自其中一个 agent 软件（软件名写在输入第一行）。请逐段整理为可长期保存的资料：',
    '1) 身份冲突必须消除：任何身份自述（You are X / 你是 X / 由某公司构建的某 Agent 等）都与你自己（上文人格与身份）冲突，必须从保存内容中移除；若该段除身份外还有可沿用内容 → keep=true 并给出最小改写（只删身份/冲突句，其余逐字保留，label 前加「已改写：」）；若只有身份自述 → keep=false，label 标「（纯身份自述，不保存）」。',
    '2) 客户端专属资料必须保留：技能机制、插件/工具用法、运行环境（平台、目录、权限、可用工具）、工作流程、界面与格式约定，都是这只“手”的说明，用于区分各软件能力，必须 keep=true；label 用「{软件名} 专属：用途简述」（如「Hermes 专属：技能机制」「Hermes 专属：运行环境」）。这类内容无需改写，除非其中夹带身份自述句（只删该句）。',
    '3) 软件运行逻辑：不同软件运行方式不同（例如 Hermes 有 runtime environment 块、skill_view/skill_manage 技能机制、MEDIA/preview 渲染约定；Codex/Claude 类软件各有其工具与格式）。整理时保留这些特征性说明，不要当作噪音。',
    '4) keep=false 仅限：空文本、分隔线/注释标记、完全重复、无任何信息的模板占位。凡是包含链接、文档地址、技能名（如 skill_view/skill_manage）、命令、路径、目录、平台/环境、配置或排障线索——即使只有一句——都属于有用的“手”资料，keep=true，禁止误判为空占位。',
    '5) 词句级身份指代：若片段仅个别词句涉及身份（如「你自己」「你的功能」「your own capabilities」「yourself」「You are…」），只做词句级最小替换——「你自己/yourself」→「本软件/该客户端」，「your own」→「本软件的」，「You are X」整句删除（其余逐字保留）；除这些词句外不得改动、不得整段改写、不得整段舍弃。',
    '6) 输出 JSON 数组，元素形如 {"i":0,"keep":true,"label":"中文备注","rewrite":"可选，原文语言最小改写","rewriteZh":"可选，简体中文"}。rewrite 仅在需要消除身份冲突时给出：最小改动、完整覆盖全文、不得以省略号结尾。',
    '7) 只输出 JSON，不要解释、不要代码围栏。',
  );
  return head.join('\n');
}

const REPLACE_INSTRUCTION = [
  '你是替换提示词生成器，不是对话助手。',
  '用户会提供某个 agent 客户端当前的系统提示词，以及其中「已确认由代理长期保存」的部分。',
  '任务：生成一段简短的替换用系统提示词，用户会把它粘贴回原客户端替换旧内容（旧内容用户会自行备份）。',
  '要求：',
  '- 说明身份、人格与长期记忆已由代理统一管理，会在每次对话时自动注入，此处无需重复；',
  '- 仅保留该客户端完成界面操作与工具调用所需的最小说明；',
  '- 不包含任何具体人格内容，不虚构事实；',
  '- 只输出提示词正文（可含一两行说明），不要任何解释或代码围栏。',
].join('\n');

let debounceTimer = null;
let running = false;
let dirty = false;
let capturesCache = null;
let keepsCache = null;

function invalidateCaptureCaches() {
  capturesCache = null;
  keepsCache = null;
}

async function promptFilesSignature(names) {
  const parts = [];
  for (const name of [...names].sort()) {
    const st = await fs.stat(path.join(PROMPTS_DIR, name)).catch(() => null);
    if (st) parts.push(`${name}:${st.mtimeMs}:${st.size}`);
  }
  return parts.join('|');
}

export async function capture(endId, systemContents, meta = {}) {
  await ensureDir(PROMPTS_DIR);
  // 辅助提示词（起标题/摘要/安全审批等）不进这只手的主提示词历史，避免顶掉真正的主系统提示词
  const usable = (Array.isArray(systemContents) ? systemContents : []).filter(
    (c) => typeof c === 'string' && c.trim() && !isAuxiliaryPrompt(c),
  );
  if (!usable.length) return false;
  const safeEnd = sanitizeEnd(endId);
  const file = path.join(PROMPTS_DIR, `${safeEnd}.json`);
  const text = await readFileIfExists(file);
  let rec = text ? JSON.parse(text) : { endId: safeEnd, history: [] };
  let changed = false;
  for (let i = 0; i < rec.history.length; i += 1) {
    const h = rec.history[i];
    if (!h.software) {
      const guessed = guessSoftware(h.userAgent, [h.content]);
      if (guessed) {
        h.software = guessed;
        changed = true;
      }
    }
  }
  for (const content of usable) {
    const trimmed = String(content || '').trim();
    if (!trimmed) continue;
    const hash = sha256(trimmed);
    const software = meta.software || guessSoftware(meta.userAgent, [trimmed]);
    const existing = rec.history.find((h) => h.hash === hash);
    if (existing) {
      // 同一份提示词之前可能没识别出软件名（如 Operit 中文提示词），补全元数据
      if (!existing.software && software) {
        existing.software = software;
        changed = true;
      }
      if (!existing.userAgent && meta.userAgent) {
        existing.userAgent = meta.userAgent;
        changed = true;
      }
      continue;
    }
    rec.history.unshift({
      hash,
      content: trimmed,
      capturedAt: Date.now(),
      software,
      userAgent: meta.userAgent || '',
    });
    rec.history = rec.history.slice(0, 10);
    changed = true;
  }
  if (changed) {
    rec.history = rec.history.slice().sort((a, b) => (Number(b.capturedAt) || 0) - (Number(a.capturedAt) || 0));
    rec.updatedAt = Date.now();
    await atomicWrite(file, JSON.stringify(rec, null, 2));
    invalidateCaptureCaches();
    scheduleUnify();
  }
  return changed;
}

/** 历史里真正最近的一条：按 capturedAt 取最大，不假设数组一定按时间排序。 */
function newestOf(history) {
  if (!Array.isArray(history) || !history.length) return null;
  let latest = history[0];
  for (const h of history) {
    if ((Number(h?.capturedAt) || 0) > (Number(latest?.capturedAt) || 0)) latest = h;
  }
  return latest;
}

/** 辅助用途的系统提示词（起会话标题、摘要等）不是这只手的本体提示词，不参与“最新截取”选择。 */
/** 桥接安装提示词开头标记：代理识别到后不注入意识/记忆/工具，直接透传给上游模型执行安装。 */
export const BRIDGE_SETUP_MARKER = '[SP-BRIDGE-SETUP]';

/** 是否为以桥接安装标记开头的用户消息（容忍 BOM、前导空白与首个换行）。 */
export function isBridgeSetupPrompt(text) {
  return /^\uFEFF?\s*\[SP-BRIDGE-SETUP\]/.test(String(text ?? ''));
}

/** 去掉开头的桥接安装标记行（转发给上游前剥离，避免多余标记进入模型上下文）。 */
export function stripBridgeSetupMarker(text) {
  const raw = String(text ?? '');
  if (!isBridgeSetupPrompt(raw)) return raw;
  return raw.replace(/^\uFEFF?\s*\[SP-BRIDGE-SETUP\][ \t]*\r?\n?/, '');
}

export function isBridgeSetupCommand(text) {
  return /^msg(?:01|02|1|2|3)$/i.test(String(text ?? '').trim());
}

export function isAuxiliaryPrompt(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  const head = t.slice(0, 600);
  if (/^(?:you\s+)?name\s+chat\s+sessions?\b/i.test(head)) return true;
  if (/^you\s+(?:write|generate|create)\s+(?:a\s+)?(?:short\s+|concise\s+)?(?:chat\s+)?titles?\b/i.test(head)) return true;
  if (/write a title that lets them find this conversation/i.test(head)) return true;
  if (/^generate\s+(?:a\s+)?(?:short\s+|concise\s+)?(?:title|summary)\b/i.test(head) && t.length < 4000) return true;
  // 客户端内部辅助调用（安全审批 / 命令审批 / 会话整理等），不是这只手的主系统提示词
  if (/^you are a security reviewer for an ai coding agent\b/i.test(head)) return true;
  // DeepSeek Harness / DSH Go 的会话起标题/改标题辅助调用
  if (/^create a concise title for an ai coding-assistant session\b/i.test(head)) return true;
  if (/^(?:generate|update) the session title\b/i.test(head)) return true;
  // Operit 的会话摘要/起标题辅助调用（不能当主系统提示词，否则会顶掉真正的主提示词）
  if (/^summarize this coding exchange\b/i.test(head)) return true;
  if (/^你负责生成.*(?:对话)?标题/.test(head)) return true;
  if (t.length < 2500 && /(?:command|tool call) (?:was |is )?flagged as|reply with (?:only )?(?:json )?["']?(?:APPROVE|DENY)|approve or deny/i.test(head)) {
    return true;
  }
  if (/^you are (?:a |an )?(?:conversation |session |chat )?(?:titler|summarizer|compactor)\b/i.test(head)) return true;
  return false;
}

/** 选这只手的主系统提示词：最新的一条非辅助提示词；都像辅助就退回最新一条。 */
export function pickMainCapture(history) {
  if (!Array.isArray(history)) return null;
  const list = history.filter((h) => h && typeof h.content === 'string' && h.content.trim());
  if (!list.length) return null;
  const main = list.filter((h) => !isAuxiliaryPrompt(h.content));
  return newestOf(main.length ? main : list);
}

export async function latestCaptures() {
  let files = [];
  try {
    files = await fs.readdir(PROMPTS_DIR);
  } catch {
    return {};
  }
  const relevant = files.filter((f) => f.endsWith('.json') && f !== 'unified.meta.json');
  const sig = await promptFilesSignature(relevant);
  if (capturesCache && capturesCache.sig === sig) return capturesCache.value;
  const out = {};
  for (const f of relevant) {
    const text = await readFileIfExists(path.join(PROMPTS_DIR, f));
    if (!text) continue;
    try {
      const rec = JSON.parse(text);
      const latest = pickMainCapture(rec.history);
      if (latest) {
        // 识别规则更新后（如 DSH Go 从误判的 “an AI agent powered” 改为品牌名），读时以能识别出的最新软件名为准
        const guessed = guessSoftware(latest.userAgent, [latest.content]);
        const software = guessed || latest.software || '';
        out[rec.endId || f.replace(/\.json$/, '')] = software === latest.software ? latest : { ...latest, software };
      }
    } catch {
      // skip
    }
  }
  capturesCache = { sig, value: out };
  return out;
}

/**
 * 旧数据迁移：以前没带 X-End-Id 的客户端全记在 desktop 名下（Hermes/Operit 共用同一个 key 时也会挤在一起）。
 * 把 desktop.json 历史里能识别出软件名的条目拆到独立端文件（软件小写，如 operit/hermes），
 * 并从 desktop 历史里移除；识别不出的（如通用 "You are a helpful assistant."）留在 desktop。
 * 返回 { moved: [{ from, to, software }] }，可重复调用（幂等）。
 */
export async function migrateLegacyDesktopCaptures() {
  const srcFile = path.join(PROMPTS_DIR, 'desktop.json');
  const text = await readFileIfExists(srcFile);
  if (!text) return { moved: [] };
  let rec;
  try {
    rec = JSON.parse(text);
  } catch {
    return { moved: [] };
  }
  const history = Array.isArray(rec.history) ? rec.history : [];
  const remain = [];
  const buckets = new Map();
  for (const h of history) {
    const software = h.software || guessSoftware(h.userAgent, [h.content]);
    const slug = software ? endIdForSoftware(software) : '';
    if (slug && slug !== 'desktop') {
      if (!buckets.has(slug)) buckets.set(slug, { software, entries: [] });
      buckets.get(slug).entries.push({ ...h, software: h.software || software });
    } else {
      remain.push(h);
    }
  }
  if (!buckets.size) return { moved: [] };
  const moved = [];
  for (const [slug, { software, entries }] of buckets) {
    const file = path.join(PROMPTS_DIR, `${sanitizeEnd(slug)}.json`);
    let dst = { endId: sanitizeEnd(slug), history: [] };
    const dstText = await readFileIfExists(file);
    if (dstText) {
      try {
        dst = JSON.parse(dstText);
      } catch {
        dst = { endId: sanitizeEnd(slug), history: [] };
      }
    }
    dst.history = Array.isArray(dst.history) ? dst.history : [];
    for (const e of entries) {
      if (!dst.history.some((x) => x.hash === e.hash)) {
        dst.history.push(e);
        moved.push({ from: 'desktop', to: sanitizeEnd(slug), software });
      }
    }
    dst.history = dst.history.slice().sort((a, b) => (Number(b.capturedAt) || 0) - (Number(a.capturedAt) || 0)).slice(0, 10);
    dst.updatedAt = Date.now();
    await atomicWrite(file, JSON.stringify(dst, null, 2));
  }
  rec.history = remain;
  rec.updatedAt = Date.now();
  await atomicWrite(srcFile, JSON.stringify(rec, null, 2));
  invalidateCaptureCaches();
  return { moved };
}

/** 删除某端截取的系统提示词与保留档案（移除 agent 时清理）。 */
export async function removeEndPromptData(endId) {
  const safe = sanitizeEnd(endId);
  let removed = false;
  for (const file of [path.join(PROMPTS_DIR, `${safe}.json`), path.join(PROMPTS_DIR, `keep-${safe}.md`)]) {
    try {
      await fs.unlink(file);
      removed = true;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  if (removed) invalidateCaptureCaches();
  return removed;
}

export async function latestKeeps() {
  let files = [];
  try {
    files = await fs.readdir(PROMPTS_DIR);
  } catch {
    return {};
  }
  const relevant = files.filter((f) => /^keep-(.+)\.md$/.test(f));
  const sig = await promptFilesSignature(relevant);
  if (keepsCache && keepsCache.sig === sig) return keepsCache.value;
  const out = {};
  for (const f of relevant) {
    const m = /^keep-(.+)\.md$/.exec(f);
    if (!m) continue;
    const text = await readFileIfExists(path.join(PROMPTS_DIR, f));
    if (text && text.trim()) out[m[1]] = text.trim();
  }
  keepsCache = { sig, value: out };
  return out;
}

export async function readKeep(endId) {
  return (await readFileIfExists(path.join(PROMPTS_DIR, `keep-${sanitizeEnd(endId)}.md`))) ?? '';
}

export async function writeKeep(endId, content) {
  await ensureDir(PROMPTS_DIR);
  await atomicWrite(path.join(PROMPTS_DIR, `keep-${sanitizeEnd(endId)}.md`), String(content ?? ''));
  invalidateCaptureCaches();
  scheduleUnify();
}

async function computeInputs() {
  const persona = await getEngine().persona();
  const keeps = await latestKeeps();
  const captures = await latestCaptures();
  return { persona, keeps, captures };
}

function personaHashOf(persona) {
  const parts = [];
  for (const file of ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md']) {
    parts.push(`${file}:${sha256(persona[file] || '')}`);
  }
  return sha256(parts.join('|'));
}

function inputsSnapshotHash({ persona, keeps, captures }) {
  const parts = [personaHashOf(persona)];
  for (const end of Object.keys(keeps).sort()) parts.push(`K:${end}:${sha256(keeps[end])}`);
  for (const end of Object.keys(captures).sort()) {
    if (!keeps[end]) parts.push(`E:${end}:${captures[end].hash}`);
  }
  return sha256(parts.join('|'));
}

export function scheduleUnify() {
  if (debounceTimer) clearTimeout(debounceTimer);
  const delay = getConfig().unifyDebounceMs ?? 30000;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    unifyNow(false).catch((e) => log.error('unify 失败:', e.message));
  }, delay);
  if (debounceTimer.unref) debounceTimer.unref();
}

async function managedToolsText(ctx = null) {
  const text = await identity.readDoc('tools.md').catch(() => '');
  if (!text || !text.trim() || identity.isPlaceholderDoc(text)) return '';
  const full = text.trim();
  if (!ctx?.endId) return full;
  // 按当前这只手筛选 tools.md 分节：只留通用分节 + 本端/本软件自己的分节
  const toolsDoc = await import('./toolsDoc.js');
  const { sectionBelongsToHand } = await import('./handOwnership.js');
  const { preamble, sections } = toolsDoc.parseToolsDoc(full);
  const kept = sections.filter((s) => sectionBelongsToHand(s.key, ctx));
  if (!kept.length) return '';
  const parts = [preamble];
  for (const s of kept) parts.push(`## ${s.title}\n<!-- key: ${s.key} -->\n${s.content}`);
  return parts.join('\n\n').trim();
}

export async function unifyNow(force = false) {
  if (running) {
    dirty = true;
    return { skipped: 'running' };
  }
  if (await managedToolsText()) {
    return { skipped: 'tools-managed', note: 'tools.md 由逐步接入/导入维护，不覆盖' };
  }
  running = true;
  dirty = false;
  try {
    await ensureDir(PROMPTS_DIR);
    const inputs = await computeInputs();
    const snapshot = inputsSnapshotHash(inputs);
    const personaHash = personaHashOf(inputs.persona);
    const hands = {};
    for (const end of Object.keys(inputs.keeps)) hands[end] = sha256(inputs.keeps[end]);
    const captureOnlyEnds = Object.keys(inputs.captures).filter((end) => !inputs.keeps[end]).sort();
    const caps = {};
    for (const end of captureOnlyEnds) caps[end] = inputs.captures[end].hash;

    const metaText = await readFileIfExists(UNIFIED_META_FILE);
    let prevMeta = null;
    if (metaText) {
      try {
        prevMeta = JSON.parse(metaText);
      } catch {
        prevMeta = null;
      }
    }
    if (!force && prevMeta && prevMeta.inputsHash === snapshot) {
      return { skipped: 'unchanged' };
    }

    const existing = ((await readFileIfExists(UNIFIED_FILE)) ?? '').trim();

    const handSection = (end) => {
      const parts = [`## 手：${end} 的档案（已确认保留）\n${inputs.keeps[end]}`];
      const cap = inputs.captures[end];
      if (cap) parts.push(`### ${end} 最新截取的系统提示词（参考）\n${cap.content}`);
      return parts.join('\n\n');
    };
    const captureOnlySection = (end) => `## 手：${end}（未审阅，原始截取）\n${inputs.captures[end].content}`;

    const canIncremental = Boolean(existing) && prevMeta?.version === 3 && prevMeta.personaHash === personaHash;

    let content = '';
    let mode = 'full';
    if (canIncremental) {
      const changedHands = Object.keys(inputs.keeps)
        .filter((end) => !prevMeta.hands || prevMeta.hands[end] !== hands[end])
        .sort();
      const changedCaptures = captureOnlyEnds.filter((end) => !prevMeta.caps || prevMeta.caps[end] !== caps[end]);
      const parts = [];
      for (const end of changedHands) parts.push(handSection(end));
      for (const end of changedCaptures) parts.push(captureOnlySection(end));
      if (!parts.length) {
        await atomicWrite(
          UNIFIED_META_FILE,
          JSON.stringify(
            { version: 3, inputsHash: snapshot, personaHash, hands, caps, generatedAt: prevMeta.generatedAt || Date.now(), id: prevMeta.id || genId('u') },
            null,
            2,
          ),
        );
        return { ok: true, note: '没有需要并入的变化', inputsHash: snapshot };
      }
      mode = 'incremental';
      content = await callUpstreamOnce(
        [
          { role: 'system', content: MERGE_INCREMENTAL_INSTRUCTION },
          { role: 'user', content: `【现有统一系统提示词】\n${existing}\n\n【本次要并入的手】\n${parts.join('\n\n')}` },
        ],
        { maxTokens: getConfig().unifyMaxTokens || 4096, timeoutMs: 120000 },
      );
    } else {
      // 本体（SOUL 等四件）由 identity.composeInjection 每轮无条件注入，不再并入统一稿（meta v3）
      const sections = [];
      for (const end of Object.keys(inputs.keeps).sort()) sections.push(handSection(end));
      for (const end of captureOnlyEnds) sections.push(captureOnlySection(end));
      if (!sections.length) {
        log.info('无输入，跳过统一提示词整理');
        return { skipped: 'empty' };
      }
      content = await callUpstreamOnce(
        [
          { role: 'system', content: MERGE_INSTRUCTION },
          { role: 'user', content: sections.join('\n\n') },
        ],
        { maxTokens: getConfig().unifyMaxTokens || 4096, timeoutMs: 120000 },
      );
    }
    if (!content || !content.trim()) throw new Error('模型返回为空');

    await atomicWrite(UNIFIED_FILE, content.trim() + '\n');
    await atomicWrite(
      UNIFIED_META_FILE,
      JSON.stringify({ version: 3, inputsHash: snapshot, personaHash, hands, caps, generatedAt: Date.now(), id: genId('u') }, null, 2),
    );
    log.info(`统一提示词已更新（${mode === 'incremental' ? '增量并入' : '全量重建'}），输入快照`, snapshot.slice(0, 12));
    return { ok: true, mode, inputsHash: snapshot };
  } catch (e) {
    log.warn('统一提示词整理失败，沿用旧版本:', e.message);
    return { error: e.message };
  } finally {
    running = false;
    if (dirty) scheduleUnify();
  }
}

const TOOLS_PROMPT_FRAME =
  '> 注入说明：以下 tools.md 内容是当前这只手所用客户端软件的工具、界面与格式约定，仅作为工具使用参考。' +
  '其中若出现“你是某 Agent / 某软件 / 某模型”等身份描述，指的是该客户端软件的默认设定，不覆盖你在 SOUL.md 与内置基线中的身份与人格。\n\n';

export async function getSystemPrompt(ctx = null) {
  const managed = await managedToolsText(ctx);
  if (managed) return TOOLS_PROMPT_FRAME + managed;
  if (ctx?.endId) {
    // tools.md 已存在但没有属于当前手/通用的分节 → 明确不注入别家软件提示词
    const rawTools = await identity.readDoc('tools.md').catch(() => '');
    if (rawTools && rawTools.trim() && !identity.isPlaceholderDoc(rawTools)) return '';
  }
  const unified = await readFileIfExists(UNIFIED_FILE);
  if (unified && unified.trim()) return unified;
  // 降级：仅各手（keeps/未审阅截取）。本体五件由 context 的 composeInjection 无条件注入。
  const captures = await latestCaptures();
  const keeps = await latestKeeps();
  const parts = [];
  for (const end of Object.keys(keeps).sort()) {
    if (ctx?.endId && end !== ctx.endId) continue;
    parts.push(`# 手：${end}\n${keeps[end]}`);
  }
  for (const end of Object.keys(captures).sort()) {
    if (keeps[end]) continue;
    if (ctx?.endId && end !== ctx.endId) continue;
    parts.push(`# 手：${end}（原始截取）\n${captures[end].content}`);
  }
  return parts.join('\n\n');
}

/** 模型输出的索引对象提取：优先整体 JSON 数组，失败时逐对象兜底；空数组是否兜底由调用方决定。 */
function extractIndexObjects(text, { fallbackWhenEmpty = true } = {}) {
  const src = String(text || '');
  try {
    const arr = JSON.parse(/\[[\s\S]*\]/.exec(src)?.[0] || '[]');
    if (Array.isArray(arr)) {
      const objs = arr.filter((x) => x && typeof x === 'object');
      if (objs.length || !fallbackWhenEmpty) return objs;
    }
  } catch {
    // 落到逐对象兜底
  }
  const out = [];
  for (const m of src.matchAll(/\{[^{}]*\}/g)) {
    try {
      out.push(JSON.parse(m[0]));
    } catch {
      // skip
    }
  }
  return out;
}

function parseIndexJSON(text) {
  const out = [];
  for (const obj of extractIndexObjects(text)) {
    const i = typeof obj.i === 'number' ? obj.i : Number(obj.i);
    if (!Number.isFinite(i)) continue;
    out.push({
      i,
      keep: !!obj.keep,
      label: typeof obj.label === 'string' ? obj.label : '',
      rewrite: typeof obj.rewrite === 'string' ? obj.rewrite : '',
      rewriteZh: typeof obj.rewriteZh === 'string' ? obj.rewriteZh : '',
    });
  }
  return out.length ? out : null;
}

function heuristicSplit(content) {
  const text = String(content).replace(/\r\n/g, '\n');
  const blocks = text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const isHeading = (line) => /^#{1,6}\s/.test(line) || /^<\/?[a-zA-Z_][\w-]*>/.test(line) || /^\*\*[^*]+\*\*\s*$/.test(line);
  const rawUnits = [];
  const pushSplit = (block) => {
    if (block.length <= 900) {
      rawUnits.push(block);
      return;
    }
    const lines = block.split('\n');
    let cur = '';
    const groups = [];
    for (const line of lines) {
      const startsNew = isHeading(line.trim()) && cur.trim().length > 0;
      if (startsNew) {
        groups.push(cur.trim());
        cur = line;
        continue;
      }
      cur += (cur ? '\n' : '') + line;
      if (cur.length > 1400) {
        groups.push(cur.trim());
        cur = '';
      }
    }
    if (cur.trim()) groups.push(cur.trim());
    for (const g of groups) {
      if (g.length <= 1600) {
        rawUnits.push(g);
      } else {
        const parts = g.split(/(?<=[。.!?；;:：])\s+/).filter(Boolean);
        let c = '';
        for (const part of parts) {
          if ((c + part).length > 1200 && c) {
            rawUnits.push(c.trim());
            c = part;
          } else {
            c += (c ? ' ' : '') + part;
          }
        }
        if (c.trim()) rawUnits.push(c.trim());
      }
    }
  };
  for (const b of blocks) pushSplit(b);
  const merged = [];
  for (const u of rawUnits) {
    if (merged.length && u.length < 80 && merged[merged.length - 1].length + u.length < 1000) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}\n${u}`;
    } else {
      merged.push(u);
    }
  }
  const source = merged.slice(0, 60);
  const keepRe = /guideline|principle|rule|preference|be direct|discipline|风格|准则|称呼|偏好/i;
  return source.map((p) => ({
    text: p,
    keep: keepRe.test(p),
    label: keepRe.test(p) ? '通用行为准则' : '客户端/环境说明',
    zh: '',
    rewrite: '',
    rewriteZh: '',
  }));
}

const TRANSLATE_INSTRUCTION = [
  '你是翻译器，不是对话助手。',
  '输入是按编号列出的段落。把每一段完整翻译成简体中文（代码、路径、标记符号等保持原样）。',
  '只输出 JSON 数组，元素形如 {"i":编号,"zh":"该段完整中文译文"}，必须覆盖所有编号，不要解释、不要代码围栏。',
].join('\n');

function parseIndexZh(text) {
  const out = new Map();
  for (const obj of extractIndexObjects(text, { fallbackWhenEmpty: false })) {
    const i = typeof obj.i === 'number' ? obj.i : Number(obj.i);
    if (Number.isFinite(i) && typeof obj.zh === 'string') out.set(i, obj.zh);
  }
  return out.size ? out : null;
}

/** 模型是否用省略号截断了结尾（允许尾随空白/换行）。 */
export function isEllipsisTail(text) {
  return /(…|\.\.\.)\s*$/.test(String(text || ''));
}

async function callModelProgress(messages, opts, onLine) {
  const cfg = getConfig();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs || 90000);
  try {
    const iter = await callUpstreamStream(
      {
        model: cfg.upstream.model,
        messages,
        temperature: 0,
        max_tokens: opts.maxTokens || 2000,
      },
      { signal: ac.signal, sessionKey: opts.sessionKey },
    );
    let text = '';
    let lastEmit = 0;
    for await (const frame of iter) {
      const delta = frame?.choices?.[0]?.delta?.content;
      if (!delta) continue;
      text += delta;
      if (onLine) {
        const now = Date.now();
        if (now - lastEmit > 250) {
          lastEmit = now;
          onLine(text);
        }
      }
    }
    if (onLine && text) onLine(text);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

function stripIdentityPrefix(text) {
  const src = String(text || '').trim();
  if (!src) return { matched: false, rest: '' };
  const enMatch = /^\s*(You are\s+[A-Z][\s\S]{0,200}?(?:\.|!|\n|$))/.exec(src);
  if (enMatch && /Agent|assistant|助手|智能体|Hermes|Nous|Codex|Claude/i.test(enMatch[1] + src.slice(0, 80))) {
    return { matched: true, rest: src.slice(enMatch[0].length).trim() };
  }
  const zhMatch = /^\s*(你是[^。！？\n]{0,80}?[。！？\n])/.exec(src);
  if (zhMatch && /Hermes|Agent|助手|智能体/i.test(zhMatch[1])) {
    return { matched: true, rest: src.slice(zhMatch[0].length).trim() };
  }
  return { matched: false, rest: src };
}

// 翻译完成后执行：英文原文与中文译文各自独立剥离身份自述与指代，保证两种视图都有实际改写
function applyDeterministicIdentity(segments) {
  for (const seg of segments) {
    if (!seg.keep) continue;
    const enSrc = (seg.text || '').trim();
    const zhSrc = (seg.zh || '').trim();
    const en = stripIdentityPrefix(enSrc);
    const zh = zhSrc ? stripIdentityPrefix(zhSrc) : { matched: false, rest: '' };
    if (en.matched || zh.matched) {
      const restEn = en.matched ? en.rest : enSrc;
      const restZh = zh.matched ? zh.rest : zhSrc;
      const enLong = restEn.length >= 40;
      const zhLong = restZh.length >= 40;
      if (!enLong && !zhLong) {
        seg.keep = false;
        seg.rewrite = '';
        seg.rewriteZh = '';
        seg.label = `${seg.label ? seg.label + ' ' : ''}（纯身份自述，不保存）`;
        continue;
      }
      let changed = false;
      if (en.matched && restEn && restEn !== enSrc) {
        seg.rewrite = restEn;
        changed = true;
      }
      if (zh.matched && restZh && restZh !== zhSrc) {
        seg.rewriteZh = restZh;
        changed = true;
      }
      if (changed) seg.label = `${seg.label ? seg.label + ' ' : ''}（已去除身份自述）`;
    }
    // 身份指代词句级中性化（你自己 / your own …），只做词句替换
    const enBase = seg.rewrite || seg.text || '';
    const zhBase = seg.rewriteZh || seg.zh || '';
    const en1 = enBase.replace(/your own/gi, '本软件的').replace(/yourself/gi, '本软件');
    const zh1 = zhBase.replace(/你自己/g, '本软件');
    let neutral = false;
    if (en1 !== enBase) {
      seg.rewrite = en1;
      neutral = true;
    }
    if (zh1 !== zhBase) {
      seg.rewriteZh = zh1;
      neutral = true;
    }
    if (neutral) seg.label = `${seg.label ? seg.label + ' ' : ''}（已中性化身份指代）`;
  }
}

async function analyzeCore(endId, emit) {
  const report = (evt) => {
    if (emit) {
      try {
        emit(evt);
      } catch {
        // 客户端断开，忽略
      }
    }
  };
  const captures = await latestCaptures();
  const cap = captures[endId];
  if (!cap) return { error: `尚未截取到 ${endId} 端的系统提示词` };
  const segments = heuristicSplit(cap.content);
  const segInstruction = buildSegmentInstruction(await personaBrief());
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

  // 预算批次数用于真实进度
  const CLASSIFY_BATCH = 12;
  const classifyBatches = [];
  for (let start = 0; start < segments.length; start += CLASSIFY_BATCH) {
    classifyBatches.push([start, Math.min(start + CLASSIFY_BATCH, segments.length)]);
  }
  const translateBatches = [];
  {
    let cur = [];
    let chars = 0;
    segments.forEach((s, i) => {
      cur.push(i);
      chars += s.text.length;
      if (chars > 2600 || cur.length >= 8) {
        translateBatches.push(cur);
        cur = [];
        chars = 0;
      }
    });
    if (cur.length) translateBatches.push(cur);
  }
  const totalUnits = classifyBatches.length + translateBatches.length;
  let doneUnits = 0;
  const tick = (stage) => {
    doneUnits += 1;
    report({ type: 'progress', stage, done: doneUnits, total: totalUnits });
  };

  let classifiedCount = 0;
  for (const [start, endEx] of classifyBatches) {
    const batch = segments.slice(start, endEx);
    const listing = batch
      .map((s, k) => `[${start + k}] ${s.text.replace(/\r?\n/g, ' ')}`)
      .join('\n');
    let ok = false;
    for (let attempt = 1; attempt <= 2 && !ok; attempt += 1) {
      try {
        if (attempt > 1) await sleepMs(800);
        const text = await callModelProgress(
          [
            { role: 'system', content: segInstruction },
            { role: 'user', content: `当前片段来自 agent 软件：${cap.software || '未知'}\n` + listing },
          ],
          { maxTokens: 5000, timeoutMs: 120000, sessionKey: `secretary-pavilion-classify-${endId}-${Date.now()}-${start}` },
          (sofar) => report({ type: 'line', text: `分类中：${sofar.slice(-120)}` }),
        );
        const arr = parseIndexJSON(text);
        if (arr) {
          for (const it of arr) {
            const seg = segments[it.i];
            if (!seg) continue;
            seg.keep = it.keep;
            if (it.label) seg.label = it.label;
            const ell = isEllipsisTail;
            const discardRewrite = (it.rewrite && ell(it.rewrite) && !ell(seg.text)) || (it.rewriteZh && ell(it.rewriteZh) && !ell(seg.zh));
            if (!discardRewrite) {
              if (it.rewrite && it.rewrite.trim() !== seg.text.trim()) seg.rewrite = it.rewrite;
              if (it.rewriteZh && it.rewriteZh.trim() !== (seg.zh || '').trim()) seg.rewriteZh = it.rewriteZh;
            }
            // 信息性内容强制保留（防误判为空占位）
            if (!seg.keep) {
              const informative = /(https?:\/\/|skill_view|skill_manage|runtime environment|MEDIA:|::preview|命令|目录|环境变量|配置|排障|文档)/i;
              if (informative.test(seg.text || '') || informative.test(seg.zh || '')) {
                seg.keep = true;
                seg.label = (seg.label ? seg.label.replace(/（[^）]*无信息[^）]*）/g, '').trim() + ' ' : '') + '（含可用信息，保留）';
              }
            }
            classifiedCount += 1;
          }
          ok = true;
        } else {
          log.warn(`分类不可解析（批 ${start} 第 ${attempt} 次）`);
        }
      } catch (e) {
        log.warn(`分类失败（批 ${start} 第 ${attempt} 次）:`, e.message);
      }
    }
    tick('classify');
  }
  const classified = classifiedCount >= Math.ceil(segments.length * 0.6);

  let zhCount = 0;
  for (const batch of translateBatches) {
    const listing = batch.map((i) => `[${i}] ${segments[i].text}`).join('\n\n');
    let ok = false;
    for (let attempt = 1; attempt <= 2 && !ok; attempt += 1) {
      try {
        if (attempt > 1) await sleepMs(800);
        const text = await callModelProgress(
          [
            { role: 'system', content: TRANSLATE_INSTRUCTION },
            { role: 'user', content: listing },
          ],
          { maxTokens: 4500, timeoutMs: 90000, sessionKey: `secretary-pavilion-translate-${endId}-${Date.now()}-${batch[0]}` },
          (sofar) => report({ type: 'line', text: `翻译中：${sofar.slice(-120)}` }),
        );
        const map = parseIndexZh(text);
        if (map) {
          for (const [i, zh] of map) {
            if (segments[i]) segments[i].zh = zh;
          }
          zhCount = segments.filter((s) => s.zh && s.zh.trim()).length;
          ok = true;
        } else {
          log.warn(`翻译不可解析（批 ${batch[0]} 第 ${attempt} 次）`);
        }
      } catch (e) {
        log.warn(`翻译失败（批 ${batch[0]} 第 ${attempt} 次）:`, e.message);
      }
    }
    tick('translate');
  }
  if (zhCount < segments.length) log.warn(`翻译覆盖 ${zhCount}/${segments.length}`);

  applyDeterministicIdentity(segments);

  return {
    ok: true,
    segments,
    translation: '',
    source: classified ? 'model' : 'fallback',
    software: cap.software || '',
  };
}

export async function analyzeSegmentation(endId) {
  return analyzeCore(endId, null);
}

export async function analyzeSegmentationStreaming(endId, emit) {
  const result = await analyzeCore(endId, emit);
  emit({ type: 'result', data: result });
  return result;
}

const REPLACE_FALLBACK = [
  '（系统提示词已由秘书阁统一管理。身份、人格与长期记忆会在每次对话时自动注入，此处无需重复。）',
  '',
  '请保留本客户端原有的界面操作、工具调用与格式约定；其余内容可以清空。',
].join('\n');

export async function generateReplacement(endId) {
  const captures = await latestCaptures();
  const cap = captures[endId];
  if (!cap) return { error: '尚未截取到该端的系统提示词' };
  const keep = await readKeep(endId);
  let replacement = '';
  try {
    const text = await callUpstreamOnce(
      [
        { role: 'system', content: REPLACE_INSTRUCTION },
        { role: 'user', content: `【已确认保存的部分】\n${keep || '（无）'}\n\n【客户端当前系统提示词】\n${cap.content}` },
      ],
      { maxTokens: 800, timeoutMs: 60000 },
    );
    if (text && text.trim()) replacement = text.trim();
  } catch (e) {
    log.warn('替换提示词生成失败:', e.message);
  }
  if (!replacement) replacement = REPLACE_FALLBACK;
  try {
    const backup = path.join(PROMPTS_DIR, `backup-${sanitizeEnd(endId)}-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
    await atomicWrite(backup, cap.content);
  } catch {
    // 备份失败不阻断
  }
  return { ok: true, replacement, original: cap.content };
}

export async function promptInfo() {
  const managed = await managedToolsText();
  const unified = await readFileIfExists(UNIFIED_FILE);
  const metaText = await readFileIfExists(UNIFIED_META_FILE);
  const captures = await latestCaptures();
  return {
    unified: managed || unified || '',
    source: managed ? 'tools' : unified && unified.trim() ? 'unified' : '',
    meta: metaText ? JSON.parse(metaText) : null,
    captures: Object.fromEntries(
      Object.entries(captures).map(([end, rec]) => [
        end,
        {
          hash: rec.hash,
          capturedAt: rec.capturedAt,
          content: rec.content,
          software: rec.software || '',
          userAgent: rec.userAgent || '',
        },
      ]),
    ),
  };
}
