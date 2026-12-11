import path from 'node:path';
import { DATA_DIR, REPO_ROOT, getConfig } from '../config.js';
import * as identity from '../identity.js';
import { createLogger, estimateTokens, readFileIfExists } from '../util.js';
import * as store from './store.js';

const log = createLogger('consciousness:memory');

const TARGET_FILES = new Set(['MEMORY.md', 'USER.md']);
const EXPLAIN_RE = /^(因为|由于|所以|因此|thus|because|therefore|考虑到)/i;

function normalizeLine(line) {
  return String(line)
    .replace(/^[-*]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripDate(text) {
  return String(text)
    .replace(/^\d{4}-\d{2}-\d{2}[ T]?/, '')
    .replace(/^\d{1,2}[/-]\d{1,2}[ T]?/, '')
    .trim();
}

/** 证据解析：{file,line} 中文件存在且该行非空。 */
export async function resolveEvidence(evidence) {
  const file = String(evidence?.file || '');
  const line = Number(evidence?.line);
  if (!file || !Number.isFinite(line) || line < 1) return false;
  const candidates = path.isAbsolute(file)
    ? [file]
    : [path.resolve(REPO_ROOT, file), path.resolve(store.consciousnessRoot(), file), path.resolve(DATA_DIR, file)];
  for (const candidate of candidates) {
    const text = await readFileIfExists(candidate);
    if (text === null) continue;
    const lines = text.split(/\r?\n/);
    if (line <= lines.length && lines[line - 1].trim()) return true;
  }
  return false;
}

function splitSections(text) {
  const lines = String(text || '').replace(/\r?\n$/, '').split(/\r?\n/);
  return lines;
}

/**
 * 核心文档唯一写入口（三入口共用）：
 *  entry='deep'（派梦晋级，必须有可解析证据）/ 'user-explicit'（用户明说记住）/ 'manual'
 * 规则：一条一事（单行）、不写推导、写入前查重、不加日期、超上限淘汰最旧条目并回报。
 */
export async function appendMemory({ file, text, entry = 'manual', evidence = [], confidence = null }) {
  if (!TARGET_FILES.has(file)) return { ok: false, error: `不支持的文档: ${file}` };
  if (entry === 'deep' && (!Array.isArray(evidence) || !evidence.length)) {
    return { ok: false, error: 'deep 晋级必须有证据（文件:行号）' };
  }
  const raw = stripDate(String(text ?? '').trim());
  if (!raw) return { ok: false, error: '空内容' };
  if (raw.includes('\n') || raw.includes('\r')) return { ok: false, error: '一条只记一件事（只接受单行）' };
  if (EXPLAIN_RE.test(raw)) return { ok: false, error: '核心文件只留结论，不写推导/原因' };
  for (const ev of evidence) {
    if (!(await resolveEvidence(ev))) return { ok: false, error: `证据不可解析: ${ev?.file}:${ev?.line}` };
  }

  const current = await identity.readDoc(file);
  const lines = splitSections(current);
  const norm = normalizeLine(raw);
  const existing = lines.findIndex((l) => {
    const n = normalizeLine(l);
    return n && (n === norm || n.includes(norm) || norm.includes(n));
  });
  if (existing >= 0) {
    return { ok: true, deduped: true, confidence, entry, evicted: [] };
  }

  lines.push(`- ${raw}`);
  const limit = Number(getConfig().consciousness?.injectionLimits?.[file]) || 0;
  const evicted = [];
  if (limit > 0) {
    const indexOfBullets = () => lines.map((l, i) => (l.startsWith('- ') && i !== lines.length - 1 ? i : -1)).filter((i) => i >= 0);
    while (estimateTokens(lines.join('\n')) > limit) {
      const bullets = indexOfBullets();
      if (!bullets.length) break;
      const [drop] = bullets;
      evicted.push(normalizeLine(lines[drop]));
      lines.splice(drop, 1);
    }
  }
  const next = `${lines.join('\n').replace(/\s+$/, '')}\n`;
  await identity.writeDoc(file, next, 'replace');
  log.info(`${file} 写入（${entry}）${evicted.length ? `淘汰 ${evicted.length} 条` : ''}`);
  return { ok: true, deduped: false, evicted, confidence, entry };
}

export async function rememberFromChat(text) {
  return appendMemory({ file: 'MEMORY.md', text, entry: 'user-explicit' });
}
