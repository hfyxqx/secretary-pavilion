import path from 'node:path';
import { promises as fs } from 'node:fs';
import { getConfig } from './config.js';
import { BASELINE_PROMPT } from './baselinePrompt.js';
import { consciousnessRoot } from './consciousness/store.js';
import { atomicWrite, createLogger, ensureDir, estimateTokens, readFileIfExists, sha256, truncateToTokens } from './util.js';

const log = createLogger('identity');

/** 核心文档目录跟随 consciousness.root（避免与 store 解析出的根分裂）。 */
export function identityDir() {
  return consciousnessRoot();
}

export const CORE_FILES = ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md', 'tools.md'];

// 兼容旧接口名；实际内容为只读基线，每轮并入 AGENTS.md 注入块。
export const ENV_DESCRIPTION = BASELINE_PROMPT;

const LEGACY_IDENTITY_PLACEHOLDER = '# 身份\n\n（空。由秘书阁在运行时整理。）';

const PLACEHOLDERS = {
  'SOUL.md': '# 人格\n\n（空。由秘书阁在运行时整理。）\n',
  'AGENTS.md': '# 运行准则\n\n（空。由秘书阁在运行时整理。）\n',
  'USER.md': '# 用户画像\n\n（空。由整理流程维护。）\n',
  'MEMORY.md': '# 长期记忆\n\n（空。由整理流程维护。）\n',
  'DREAMS.md': '# 整理日志\n\n（空。整理日志记录于此。）\n',
  'tools.md': '# 工具软件提示词\n\n（空。由代理记录接入的 agent 软件提示词。）\n',
};

let changeListener = null;
export function setCoreChangeListener(fn) {
  changeListener = fn;
}

export function isCoreFile(file) {
  return CORE_FILES.includes(file);
}

async function retireLegacyIdentity() {
  const legacy = path.join(identityDir(), 'IDENTITY.md');
  const text = await readFileIfExists(legacy);
  if (text === null) return;
  const placeholder = !text.trim() || isPlaceholderDoc(text) || text.trim() === LEGACY_IDENTITY_PLACEHOLDER;
  if (placeholder) {
    await fs.rm(legacy, { force: true });
    return;
  }
  const soulFile = path.join(identityDir(), 'SOUL.md');
  const soul = (await readFileIfExists(soulFile)) ?? '';
  const merged = mergeSoulIdentity(soul, text);
  if (merged !== soul) await atomicWrite(soulFile, merged);
  const archiveDir = path.join(identityDir(), 'archive');
  await ensureDir(archiveDir);
  let dst = path.join(archiveDir, 'IDENTITY.md');
  if ((await readFileIfExists(dst)) !== null) {
    dst = path.join(archiveDir, `IDENTITY-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
  }
  await fs.rename(legacy, dst);
  log.info(`IDENTITY.md 已并入 SOUL.md，旧文件归档到 ${dst}`);
}

export async function ensureIdentity() {
  await ensureDir(identityDir());
  await retireLegacyIdentity();
  for (const file of CORE_FILES) {
    const full = path.join(identityDir(), file);
    const exists = await readFileIfExists(full);
    if (exists === null) await atomicWrite(full, PLACEHOLDERS[file] || `# ${file}\n\n`);
  }
}

export async function readDoc(file) {
  if (!isCoreFile(file)) throw new Error(`非法核心文档: ${file}`);
  return (await readFileIfExists(path.join(identityDir(), file))) ?? '';
}

export async function readAll() {
  const out = {};
  for (const f of CORE_FILES) out[f] = await readDoc(f);
  return out;
}

export async function writeDoc(file, content, mode = 'replace') {
  if (!isCoreFile(file)) throw new Error(`非法核心文档: ${file}`);
  const full = path.join(identityDir(), file);
  let next = content ?? '';
  if (mode === 'append') {
    const prev = (await readFileIfExists(full)) ?? '';
    next = `${prev.replace(/\s+$/, '')}\n\n${next}`;
  }
  await atomicWrite(full, next);
  if (file !== 'DREAMS.md' && file !== 'tools.md' && changeListener) changeListener(file);
  return next;
}

/** 从 SOUL.md 的“身份名片”里取智能体名字（`- **名字：** 小墨`）；取不到返回空串。 */
export function extractAgentName(soulText) {
  const text = String(soulText ?? '');
  if (!text.trim() || isPlaceholderDoc(text)) return '';
  const m = /^\s*[-*]?\s*(?:\*\*\s*)?(?:名字|姓名)\s*[：:]\s*(?:\*\*\s*)?(.+?)\s*$/m.exec(text);
  if (!m) return '';
  const name = m[1].replace(/[*`]/g, '').trim().slice(0, 60);
  return name;
}

export async function agentName() {
  const soul = await readDoc('SOUL.md').catch(() => '');
  return extractAgentName(soul) || '秘书阁';
}

export async function stats() {
  const out = [];
  for (const f of CORE_FILES) {
    const content = await readDoc(f);
    out.push({
      file: f,
      chars: content.length,
      tokens: estimateTokens(content),
      hash: sha256(content).slice(0, 12),
    });
  }
  return out;
}

const PLACEHOLDER_VALUES = new Set(Object.values(PLACEHOLDERS).map((s) => s.trim()));

export function isPlaceholderDoc(text) {
  return PLACEHOLDER_VALUES.has(String(text ?? '').trim());
}

/** 把身份文档正文并入 SOUL：占位/空值不覆盖；已有内容不重复；原文保留。 */
export function mergeSoulIdentity(soulText, identityText) {
  const soul = String(soulText ?? '').trim();
  const ident = String(identityText ?? '').trim();
  if (!ident || isPlaceholderDoc(ident)) return soul ? `${soul}\n` : '';
  if (!soul || isPlaceholderDoc(soul)) return `${ident}\n`;
  if (soul.includes(ident)) return `${soul}\n`;
  return `${soul}\n\n---\n\n${ident}\n`;
}

export async function inputSnapshot() {
  // 注入统一提示词的核心文档（不含整理日志）；占位文档视为空
  const files = ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md'];
  const docs = {};
  for (const f of files) {
    const text = await readDoc(f);
    docs[f] = isPlaceholderDoc(text) ? '' : text;
  }
  return docs;
}

/**
 * 消费端 B：每轮无条件注入的固定顺序核心文档（带每文件字符上限）。
 * 顺序：SOUL → AGENTS → USER → MEMORY（清单 2）。
 */
export async function composeInjection(ctx = null) {
  const limits = getConfig().consciousness?.injectionLimits || {};
  const order = ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md'];
  const parts = [];
  const dropped = [];
  const { filterTextForHand } = await import('./handOwnership.js');
  for (const file of order) {
    const raw = await readDoc(file);
    let custom = raw && raw.trim() && !isPlaceholderDoc(raw) ? raw.trim() : '';
    // 传入了当前这只手的上下文时：按归属筛选（路径/别家软件专属行略过，规则子句保留），不改原文件
    if (ctx?.endId && custom) {
      const filtered = filterTextForHand(custom, ctx);
      custom = filtered.text.trim();
      for (const d of filtered.dropped) dropped.push({ file, ...d });
    }
    if (file !== 'AGENTS.md' && !custom) continue;
    const limit = Number(limits[file]) || 0;
    let body = custom;
    let truncated = false;
    if (limit > 0 && estimateTokens(body) > limit) {
      body = truncateToTokens(body, limit);
      truncated = true;
    }
    if (file === 'AGENTS.md') {
      const combined = body ? `${BASELINE_PROMPT}\n\n---\n\n${body}` : BASELINE_PROMPT;
      parts.push({
        file,
        text: combined,
        chars: combined.length,
        tokens: estimateTokens(combined),
        limit,
        truncated,
        baseline: true,
        customChars: body.length,
        customTokens: estimateTokens(body),
      });
      continue;
    }
    parts.push({ file, text: body, chars: body.length, tokens: estimateTokens(body), limit, truncated });
  }
  // 未配置每文件上限时保持 opt-in 不截断，但超出总量预算必须可观测
  const budget = Number(getConfig().consciousness?.coreTokenBudget) || 0;
  if (budget > 0 && !Object.keys(limits).length) {
    const total = parts.reduce((n, p) => n + p.tokens, 0);
    if (total > budget) {
      log.warn(`核心文档未配置 injectionLimits，本轮注入 ${total} token 超 coreTokenBudget=${budget}（全量不截断）`);
    }
  }
  const text = parts.map((p) => `# ${p.file}\n${p.text}`).join('\n\n');
  if (dropped.length && ctx?.endId) {
    const { recordDeferred } = await import('./handOwnership.js');
    recordDeferred(dropped, { endId: ctx.endId, software: ctx.software || '' }).catch(() => {});
  }
  return { text, parts, dropped };
}
