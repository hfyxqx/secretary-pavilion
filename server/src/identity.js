import path from 'node:path';
import { getConfig } from './config.js';
import { consciousnessRoot } from './consciousness/store.js';
import { atomicWrite, createLogger, ensureDir, estimateTokens, readFileIfExists, sha256, truncateToTokens } from './util.js';

const log = createLogger('identity');

/** 核心文档目录跟随 consciousness.root（避免与 store 解析出的根分裂）。 */
export function identityDir() {
  return consciousnessRoot();
}

export const CORE_FILES = ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md'];

const PLACEHOLDERS = {
  'SOUL.md': '# 人格\n\n（空。由秘书阁在运行时整理。）\n',
  'IDENTITY.md': '# 身份\n\n（空。由秘书阁在运行时整理。）\n',
  'AGENTS.md': '# 运行准则\n\n（空。由秘书阁在运行时整理。）\n',
  'USER.md': '# 用户画像\n\n（空。由整理流程维护。）\n',
  'MEMORY.md': '# 长期记忆\n\n（空。由整理流程维护。）\n',
  'DREAMS.md': '# 整理日志\n\n（空。整理日志记录于此。）\n',
};

let changeListener = null;
export function setCoreChangeListener(fn) {
  changeListener = fn;
}

export function isCoreFile(file) {
  return CORE_FILES.includes(file);
}

export async function ensureIdentity() {
  await ensureDir(identityDir());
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
  if (file !== 'DREAMS.md' && changeListener) changeListener(file);
  return next;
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

export async function inputSnapshot() {
  // 注入统一提示词的核心文档（不含整理日志）；占位文档视为空
  const files = ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md'];
  const docs = {};
  for (const f of files) {
    const text = await readDoc(f);
    docs[f] = isPlaceholderDoc(text) ? '' : text;
  }
  return docs;
}

/**
 * 消费端 B：每轮无条件注入的固定顺序核心文档（带每文件字符上限）。
 * 顺序：SOUL → AGENTS → USER → MEMORY → IDENTITY（清单 2）。
 */
export async function composeInjection() {
  const limits = getConfig().consciousness?.injectionLimits || {};
  const order = ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'IDENTITY.md'];
  const parts = [];
  for (const file of order) {
    const text = await readDoc(file);
    if (!text || !text.trim() || isPlaceholderDoc(text)) continue;
    const limit = Number(limits[file]) || 0;
    let body = text.trim();
    let truncated = false;
    if (limit > 0 && estimateTokens(body) > limit) {
      body = truncateToTokens(body, limit);
      truncated = true;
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
  return { text, parts };
}
