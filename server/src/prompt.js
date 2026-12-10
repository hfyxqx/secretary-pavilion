import path from 'node:path';
import { DATA_DIR, getConfig } from './config.js';
import { atomicWrite, createLogger, ensureDir, genId, readFileIfExists, sha256 } from './util.js';
import { getEngine } from './engines/index.js';
import { callUpstreamOnce, callUpstreamStream } from './upstream.js';

const log = createLogger('prompt');
export const PROMPTS_DIR = path.join(DATA_DIR, 'prompts');
const UNIFIED_FILE = path.join(PROMPTS_DIR, 'unified.md');
const UNIFIED_META_FILE = path.join(PROMPTS_DIR, 'unified.meta.json');

async function personaBrief() {
  try {
    const p = await getEngine().persona();
    const parts = [];
    if (p['SOUL.md']?.trim()) parts.push(p['SOUL.md'].trim());
    if (p['IDENTITY.md']?.trim()) parts.push(p['IDENTITY.md'].trim());
    const text = parts.join('\n\n').trim();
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

export async function capture(endId, systemContents, meta = {}) {
  await ensureDir(PROMPTS_DIR);
  if (!systemContents?.length) return false;
  const file = path.join(PROMPTS_DIR, `${endId}.json`);
  const text = await readFileIfExists(file);
  let rec = text ? JSON.parse(text) : { endId, history: [] };
  let changed = false;
  for (const content of systemContents) {
    const trimmed = String(content || '').trim();
    if (!trimmed) continue;
    const hash = sha256(trimmed);
    if (!rec.history.some((h) => h.hash === hash)) {
      rec.history.unshift({
        hash,
        content: trimmed,
        capturedAt: Date.now(),
        software: meta.software || '',
        userAgent: meta.userAgent || '',
      });
      rec.history = rec.history.slice(0, 10);
      changed = true;
    }
  }
  if (changed) {
    rec.updatedAt = Date.now();
    await atomicWrite(file, JSON.stringify(rec, null, 2));
    scheduleUnify();
  }
  return changed;
}

export async function latestCaptures() {
  const { promises: fs } = await import('node:fs');
  let files = [];
  try {
    files = await fs.readdir(PROMPTS_DIR);
  } catch {
    return {};
  }
  const out = {};
  for (const f of files) {
    if (!f.endsWith('.json') || f === 'unified.meta.json') continue;
    const text = await readFileIfExists(path.join(PROMPTS_DIR, f));
    if (!text) continue;
    try {
      const rec = JSON.parse(text);
      if (rec.history?.length) out[rec.endId || f.replace(/\.json$/, '')] = rec.history[0];
    } catch {
      // skip
    }
  }
  return out;
}

export async function latestKeeps() {
  const { promises: fs } = await import('node:fs');
  let files = [];
  try {
    files = await fs.readdir(PROMPTS_DIR);
  } catch {
    return {};
  }
  const out = {};
  for (const f of files) {
    const m = /^keep-(.+)\.md$/.exec(f);
    if (!m) continue;
    const text = await readFileIfExists(path.join(PROMPTS_DIR, f));
    if (text && text.trim()) out[m[1]] = text.trim();
  }
  return out;
}

export async function readKeep(endId) {
  return (await readFileIfExists(path.join(PROMPTS_DIR, `keep-${endId}.md`))) ?? '';
}

export async function writeKeep(endId, content) {
  await ensureDir(PROMPTS_DIR);
  await atomicWrite(path.join(PROMPTS_DIR, `keep-${endId}.md`), String(content ?? ''));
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
  for (const file of ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md']) {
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

export async function unifyNow(force = false) {
  if (running) {
    dirty = true;
    return { skipped: 'running' };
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

    const canIncremental = Boolean(existing) && prevMeta?.version === 2 && prevMeta.personaHash === personaHash;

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
            { version: 2, inputsHash: snapshot, personaHash, hands, caps, generatedAt: prevMeta.generatedAt || Date.now(), id: prevMeta.id || genId('u') },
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
      const sections = [];
      for (const file of ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md']) {
        const value = inputs.persona[file];
        if (value && value.trim()) sections.push(`## 本体文档 ${file}\n${value.trim()}`);
      }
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
      JSON.stringify({ version: 2, inputsHash: snapshot, personaHash, hands, caps, generatedAt: Date.now(), id: genId('u') }, null, 2),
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

export async function getSystemPrompt() {
  const unified = await readFileIfExists(UNIFIED_FILE);
  if (unified && unified.trim()) return unified;
  // 降级：本体文档顺序拼接 + 各手已确认保留段 + 未审阅端的原始截取
  const persona = await getEngine().persona();
  const captures = await latestCaptures();
  const keeps = await latestKeeps();
  const parts = [];
  for (const file of ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md']) {
    if (persona[file]?.trim()) parts.push(`# ${file}\n${persona[file].trim()}`);
  }
  for (const end of Object.keys(keeps).sort()) {
    parts.push(`# 手：${end}\n${keeps[end]}`);
  }
  for (const end of Object.keys(captures).sort()) {
    if (keeps[end]) continue;
    parts.push(`# 手：${end}（原始截取）\n${captures[end].content}`);
  }
  return parts.join('\n\n');
}

function parseIndexJSON(text) {
  const out = [];
  const push = (obj) => {
    const i = typeof obj.i === 'number' ? obj.i : Number(obj.i);
    if (Number.isFinite(i))
      out.push({
        i,
        keep: !!obj.keep,
        label: typeof obj.label === 'string' ? obj.label : '',
        rewrite: typeof obj.rewrite === 'string' ? obj.rewrite : '',
        rewriteZh: typeof obj.rewriteZh === 'string' ? obj.rewriteZh : '',
      });
  };
  try {
    const arr = JSON.parse(/\[[\s\S]*\]/.exec(text)?.[0] || '[]');
    if (Array.isArray(arr) && arr.length) {
      for (const x of arr) if (x && typeof x === 'object') push(x);
      if (out.length) return out;
    }
  } catch {
    // 逐对象兜底
  }
  for (const m of text.matchAll(/\{[^{}]*\}/g)) {
    try {
      push(JSON.parse(m[0]));
    } catch {
      // skip
    }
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
  const push = (obj) => {
    const i = typeof obj.i === 'number' ? obj.i : Number(obj.i);
    if (Number.isFinite(i) && typeof obj.zh === 'string') out.set(i, obj.zh);
  };
  try {
    const arr = JSON.parse(/\[[\s\S]*\]/.exec(text)?.[0] || '[]');
    if (Array.isArray(arr)) for (const x of arr) if (x && typeof x === 'object') push(x);
  } catch {
    for (const m of text.matchAll(/\{[^{}]*\}/g)) {
      try {
        push(JSON.parse(m[0]));
      } catch {
        // skip
      }
    }
  }
  return out.size ? out : null;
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
          { maxTokens: 5000, timeoutMs: 120000, sessionKey: `intelligent-proxy-classify-${endId}-${Date.now()}-${start}` },
          (sofar) => report({ type: 'line', text: `分类中：${sofar.slice(-120)}` }),
        );
        const arr = parseIndexJSON(text);
        if (arr) {
          for (const it of arr) {
            const seg = segments[it.i];
            if (!seg) continue;
            seg.keep = it.keep;
            if (it.label) seg.label = it.label;
            const ell = (t) => /(…|...)s*$/.test(t || '');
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
          { maxTokens: 4500, timeoutMs: 90000, sessionKey: `intelligent-proxy-translate-${endId}-${Date.now()}-${batch[0]}` },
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
  '（系统提示词已由 Intelligent Proxy 统一管理。身份、人格与长期记忆会在每次对话时自动注入，此处无需重复。）',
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
    const backup = path.join(PROMPTS_DIR, `backup-${endId}-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
    await atomicWrite(backup, cap.content);
  } catch {
    // 备份失败不阻断
  }
  return { ok: true, replacement, original: cap.content };
}

export async function promptInfo() {
  const unified = await readFileIfExists(UNIFIED_FILE);
  const metaText = await readFileIfExists(UNIFIED_META_FILE);
  const captures = await latestCaptures();
  return {
    unified: unified || '',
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
