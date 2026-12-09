import path from 'node:path';
import { DATA_DIR, getConfig } from './config.js';
import { atomicWrite, createLogger, ensureDir, genId, readFileIfExists, sha256 } from './util.js';
import * as identity from './identity.js';
import { callUpstreamOnce, callUpstreamStream } from './upstream.js';

const log = createLogger('prompt');
export const PROMPTS_DIR = path.join(DATA_DIR, 'prompts');
const UNIFIED_FILE = path.join(PROMPTS_DIR, 'unified.md');
const UNIFIED_META_FILE = path.join(PROMPTS_DIR, 'unified.meta.json');

const MERGE_INSTRUCTION = [
  '你是一个系统提示词整理器，不是对话助手。',
  '输入包含两部分：1) 多个客户端各自带来的系统提示词（按端分组）；2) 该智能体的核心身份文档（人格、身份、运行准则、用户画像、长期记忆）。',
  '任务：把它们合并为一段连贯、无冲突、可直接作为系统提示词使用的文本，输出 Markdown。',
  '要求：',
  '- 必须完整保留人格与身份部分（SOUL/IDENTITY/AGENTS/USER/MEMORY 的实质内容），用合适的小节组织；',
  '- 各端提示词中重复的规则去重合并；冲突时以人格与运行准则为准，客户端规则可被吸收为通用行为说明；',
  '- 不虚构任何输入中没有的事实；核心文档为空时如实略过对应小节；',
  '- 只输出合并后的系统提示词正文，不要任何解释、前言或代码围栏。',
].join('\n');

const SEGMENT_INSTRUCTION = [
  '你是系统提示词分类器，不是对话助手。',
  '用户给出按编号列出的「细粒度片段」（来自某个 agent 客户端的系统提示词，可能是英文）。',
  '为每个片段判断 keep，并给出中文备注 label（给用户看的用途说明：如「身份自述」「通用行为准则」「桌面端界面说明」「插件/技能说明」「工具调用规范」）。',
  'keep=true 的标准：与具体客户端/插件无关、值得长期沿用的通用行为准则、做事纪律、对用户的称呼与偏好。',
  'keep=false（但仍要给出 label 备注）：身份自述（You are…/你是…）、具体客户端界面与格式说明、具体插件/技能/环境细节、示例与噪音。',
  '只输出 JSON 数组，元素形如 {"i":0,"keep":true,"label":"中文备注"}。不要解释，不要代码围栏。',
].join('\n');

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
  const captures = await latestCaptures();
  const core = await identity.inputSnapshot();
  const keeps = await latestKeeps();
  return { captures, core, keeps };
}

function inputsSnapshotHash({ captures, core, keeps }) {
  const parts = [];
  for (const end of Object.keys(captures).sort()) parts.push(`E:${end}:${captures[end].hash}`);
  for (const file of Object.keys(core).sort()) parts.push(`C:${file}:${sha256(core[file])}`);
  for (const end of Object.keys(keeps).sort()) parts.push(`K:${end}:${sha256(keeps[end])}`);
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
    const metaText = await readFileIfExists(UNIFIED_META_FILE);
    if (!force && metaText) {
      const meta = JSON.parse(metaText);
      if (meta.inputsHash === snapshot) {
        return { skipped: 'unchanged' };
      }
    }

    const sections = [];
    for (const file of ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md']) {
      const content = inputs.core[file];
      if (content && content.trim()) sections.push(`## 核心文档 ${file}\n${content.trim()}`);
    }
    for (const end of Object.keys(inputs.keeps).sort()) {
      sections.push(`## ${end} 端已确认保留的系统提示词\n${inputs.keeps[end]}`);
    }
    for (const end of Object.keys(inputs.captures).sort()) {
      sections.push(`## 来自 ${end} 端的系统提示词\n${inputs.captures[end].content}`);
    }
    if (!sections.length) {
      log.info('无输入，跳过统一提示词整理');
      return { skipped: 'empty' };
    }

    const content = await callUpstreamOnce(
      [
        { role: 'system', content: MERGE_INSTRUCTION },
        { role: 'user', content: sections.join('\n\n') },
      ],
      { maxTokens: getConfig().unifyMaxTokens || 4096, timeoutMs: 120000 },
    );
    if (!content || !content.trim()) throw new Error('模型返回为空');

    await atomicWrite(UNIFIED_FILE, content.trim() + '\n');
    await atomicWrite(
      UNIFIED_META_FILE,
      JSON.stringify({ inputsHash: snapshot, generatedAt: Date.now(), id: genId('u') }, null, 2),
    );
    log.info('统一提示词已更新，输入快照', snapshot.slice(0, 12));
    return { ok: true, inputsHash: snapshot };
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
  // 降级：核心文档顺序拼接 + 已确认保留段 + 各端最新截取稿
  const core = await identity.inputSnapshot();
  const captures = await latestCaptures();
  const keeps = await latestKeeps();
  const parts = [];
  for (const file of ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md']) {
    if (core[file]?.trim()) parts.push(`# ${file}\n${core[file].trim()}`);
  }
  for (const end of Object.keys(keeps).sort()) {
    parts.push(`# ${end} 端已确认保留的系统提示词\n${keeps[end]}`);
  }
  for (const end of Object.keys(captures).sort()) {
    parts.push(`# 来自 ${end} 端的系统提示词\n${captures[end].content}`);
  }
  return parts.join('\n\n');
}

function parseIndexJSON(text) {
  const out = [];
  const push = (obj) => {
    const i = typeof obj.i === 'number' ? obj.i : Number(obj.i);
    if (Number.isFinite(i)) out.push({ i, keep: !!obj.keep, label: typeof obj.label === 'string' ? obj.label : '' });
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
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

  // 预算批次数用于真实进度
  const CLASSIFY_BATCH = 25;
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
      .map((s, k) => `[${start + k}] ${s.text.slice(0, 300).replace(/\r?\n/g, ' ')}`)
      .join('\n');
    let ok = false;
    for (let attempt = 1; attempt <= 2 && !ok; attempt += 1) {
      try {
        if (attempt > 1) await sleepMs(800);
        const text = await callModelProgress(
          [
            { role: 'system', content: SEGMENT_INSTRUCTION },
            { role: 'user', content: listing },
          ],
          { maxTokens: 2000, timeoutMs: 60000, sessionKey: `xiaomo-classify-${endId}-${Date.now()}-${start}` },
          (sofar) => report({ type: 'line', text: `分类中：${sofar.slice(-120)}` }),
        );
        const arr = parseIndexJSON(text);
        if (arr) {
          for (const it of arr) {
            const seg = segments[it.i];
            if (!seg) continue;
            seg.keep = it.keep;
            if (it.label) seg.label = it.label;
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
          { maxTokens: 4500, timeoutMs: 90000, sessionKey: `xiaomo-translate-${endId}-${Date.now()}-${batch[0]}` },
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
  '（系统提示词已由代理·小墨统一管理。身份、人格与长期记忆会在每次对话时自动注入，此处无需重复。）',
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
