import path from 'node:path';
import { promises as fs } from 'node:fs';
import { atomicWrite, createLogger, readFileIfExists, timeStr, todayStr } from '../util.js';
import * as identity from '../identity.js';
import * as toolsDoc from '../toolsDoc.js';
import { classifyLine } from '../handOwnership.js';
import { looksSecret } from '../docChecks.js';
import { consciousnessRoot } from './store.js';

const log = createLogger('consciousness:normalize');

export const NORMALIZE_FILES = ['AGENTS.md', 'MEMORY.md'];

const ENV_HEADING_RE = /(local\s*notes|环境事实|环境说明|本机环境|本机配置|路径速查|工具环境|开发环境|工具链|安装位置|产物存放|目录结构|心跳)/i;
const INDEX_HEADING_RE = /(项目档案|projects?\s*索引)/i;
const SOFTWARE_LABELS = {
  openclaw: 'OpenClaw',
  operit: 'Operit',
  hermes: 'Hermes',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  trae: 'Trae',
};
const POINTER = '（本机路径见 tools.md 对应分节）';

function notesDir() {
  return path.join(consciousnessRoot(), 'notes');
}

function projectsDir() {
  return path.join(consciousnessRoot(), 'projects');
}

function headingInfo(line) {
  const m = /^(#{1,6})\s+(.+)$/.exec(String(line || '').trim());
  return m ? { level: m[1].length, title: m[2].trim() } : null;
}

/** 按标题切段：每段包含它的子标题（level 更大的标题不截断本段）。 */
function listSections(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const h = headingInfo(lines[i]);
    if (!h) continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const hj = headingInfo(lines[j]);
      if (hj && hj.level <= h.level) {
        end = j;
        break;
      }
    }
    let trimEnd = end;
    while (trimEnd > i && lines[trimEnd - 1].trim() === '') trimEnd -= 1;
    out.push({ start: i, end: trimEnd, level: h.level, title: h.title });
  }
  return out;
}

function sectionStats(lines, sec) {
  let total = 0;
  let hand = 0;
  const owners = {};
  for (let i = sec.start + 1; i < sec.end; i += 1) {
    const t = lines[i].trim();
    if (!t || /^#{1,6}\s/.test(t) || /^\s*```/.test(t)) continue;
    if (/^\|?[\s:|-]+\|?$/.test(t)) continue;
    total += 1;
    const info = classifyLine(lines[i]);
    if (info.owner !== 'universal') {
      hand += 1;
      owners[info.owner] = (owners[info.owner] || 0) + 1;
    }
  }
  let owner = 'windows';
  const sw = Object.entries(owners)
    .filter(([k]) => k.startsWith('software:'))
    .sort((a, b) => b[1] - a[1]);
  if (sw.length) owner = sw[0][0].slice('software:'.length);
  return { total, hand, owner, ratio: total ? hand / total : 0 };
}

function ownerOfSectionKey(key) {
  const k = String(key || '').trim();
  if (!k) return '';
  if (k.startsWith('end:')) return k.slice(4).toLowerCase();
  if (k.includes(':')) return k.split(':')[0].toLowerCase();
  return k.toLowerCase();
}

function ownerMatches(owner, key) {
  const ok = ownerOfSectionKey(key);
  if (owner === 'windows') return ['desktop', 'openclaw', 'local', 'windows'].includes(ok);
  if (owner === 'openclaw' || owner === 'desktop') return ok === 'openclaw' || ok === 'desktop';
  return ok === owner;
}

function targetLabel(owner) {
  if (owner === 'windows') return '本机（Windows 桌面）· 环境事实';
  return `${SOFTWARE_LABELS[owner] || owner} · 环境事实`;
}

function maskLine(line, max = 180) {
  const s = String(line ?? '');
  if (looksSecret(s)) return '（含敏感内容，已省略）';
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function shiftHeadings(lines, delta = 2) {
  return lines.map((line) => {
    const h = headingInfo(line);
    if (!h) return line;
    const level = Math.min(6, h.level + delta);
    return `${'#'.repeat(level)} ${h.title}`;
  });
}

function referenceText(lines) {
  const text = lines.join('\n');
  return {
    text,
    crlf: text.includes('\r\n'),
  };
}

function parseToolsSections(text) {
  const src = String(text ?? '');
  if (!src.trim() || identity.isPlaceholderDoc(src)) {
    return { preamble: '# 工具软件提示词', sections: [] };
  }
  const HEADER_RE = /^## ([^\n]*)\n<!-- key: ([^\n]+) -->[ \t]*$/gm;
  const matches = [...src.matchAll(HEADER_RE)];
  if (!matches.length) {
    return {
      preamble: src.trim() || '# 工具软件提示词',
      sections: [],
    };
  }
  const preamble = src.slice(0, matches[0].index).trim() || '# 工具软件提示词';
  const sections = matches.map((m, i) => {
    const start = m.index + m[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : src.length;
    return { title: m[1].trim(), key: m[2].trim(), content: src.slice(start, end).trim() };
  });
  return { preamble, sections };
}

function renderToolsSections({ preamble, sections }) {
  const parts = [preamble || '# 工具软件提示词'];
  for (const s of sections) parts.push(`## ${s.title}\n<!-- key: ${s.key} -->\n${s.content}`);
  return `${parts.join('\n\n').trim()}\n`;
}

function fenceMask(lines) {
  const mask = new Array(lines.length).fill(false);
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*```/.test(lines[i])) {
      mask[i] = true;
      inFence = !inFence;
      continue;
    }
    mask[i] = inFence;
  }
  return mask;
}

const POINTER_RE_SRC = '（本机路径见 tools\\.md 对应分节）';

function indexEntryName(line) {
  const t = String(line || '').trim();
  if (t.startsWith('|')) {
    const parts = t.split('|');
    const first = parts.length >= 3 ? parts[1].trim() : '';
    const m = /^`([^`]+\.md)`$/.exec(first) || /^([^\s|`]+\.md)$/.exec(first);
    return m ? m[1].trim() : '';
  }
  const bm = /^[-*+]\s+`([^`]+\.md)`/.exec(t);
  return bm ? bm[1].trim() : '';
}

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** 核心文档里的反引号项目档案引用：目标不存在时改写为 `projects/`，存在则原样保留。 */
async function fixMissingProjectRefs(line) {
  const re = /`([^`\n]+)`/g;
  const hits = [];
  let m;
  while ((m = re.exec(String(line || '')))) {
    const pm = /^(?:memory\/)?projects\/([^/\s`]+\.md)$/.exec(m[1].trim());
    if (!pm) continue;
    if (await pathExists(path.join(projectsDir(), pm[1]))) continue;
    hits.push({ start: m.index, end: m.index + m[0].length });
  }
  if (!hits.length) return { line, refs: [] };
  let next = '';
  let idx = 0;
  for (const h of hits) {
    next += line.slice(idx, h.start) + '`projects/`';
    idx = h.end;
  }
  next += line.slice(idx);
  return { line: next, refs: hits.map((h) => line.slice(h.start, h.end)) };
}

function collapseBlankLines(lines) {
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence && line.trim() === '' && out.length && out[out.length - 1].trim() === '') continue;
    out.push(line);
  }
  while (out.length && out[0].trim() === '') out.shift();
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  return [...out, ''];
}

async function buildInternal() {
  const date = todayStr();
  const toolsRaw = await identity.readDoc('tools.md').catch(() => '');
  const parsedTools = parseToolsSections(toolsRaw);
  const sections = parsedTools.sections.map((s) => ({ ...s }));
  const addGroups = new Map();

  function ensureTarget(owner) {
    const existing = sections.find((s) => ownerMatches(owner, s.key));
    if (existing) return existing;
    const key = owner === 'windows' ? 'desktop:env' : `${owner}:env`;
    const created = { title: targetLabel(owner), key, content: '' };
    sections.push(created);
    return created;
  }

  function ensureGroup(target, groupKey, header) {
    const k = `${target.key}::${groupKey}`;
    if (!addGroups.has(k)) addGroups.set(k, { targetKey: target.key, groupKey, header, lines: [] });
    return addGroups.get(k);
  }

  const docs = {};
  const changes = [];

  for (const file of NORMALIZE_FILES) {
    const raw = await identity.readDoc(file).catch(() => '');
    if (!raw || !raw.trim() || identity.isPlaceholderDoc(raw)) continue;
    const crlf = raw.includes('\r\n');
    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    const removed = new Set();
    const rewrites = new Map();
    const selected = [];

    // 1) 整节搬运：环境/本机类标题，或绝大部分行都带归属信号（路径/软件名）
    for (const sec of listSections(lines)) {
      if (sec.level < 2) continue;
      if (INDEX_HEADING_RE.test(sec.title)) continue;
      if (selected.some((r) => sec.start >= r.start && sec.end <= r.end)) continue;
      const st = sectionStats(lines, sec);
      if (!st.total) continue;
      const isEnvHeading = ENV_HEADING_RE.test(sec.title);
      if (!(isEnvHeading || (st.total >= 2 && st.ratio >= 0.75))) continue;
      const blockLines = lines.slice(sec.start, sec.end);
      const owner = st.hand ? st.owner : 'windows';
      const target = ensureTarget(owner);
      const group = ensureGroup(target, `section:${file}:${sec.start}`, `### 从 ${file} 移出：${sec.title}（${date}）\n\n> 原文保留；仅本手注入。`);
      group.lines.push(...shiftHeadings(blockLines, 2));
      selected.push(sec);
      for (let i = sec.start; i < sec.end; i += 1) removed.add(i);
      changes.push({
        type: 'move-section',
        file,
        heading: sec.title,
        lines: sec.end - sec.start,
        target: { key: target.key, title: target.title },
        preview: blockLines.filter((l) => l.trim()).slice(0, 6).map((l) => maskLine(l)),
      });
    }

    // 2) 逐行处理：软件专属行搬走；含 Windows 路径的行改写成指针并搬走原文
    // 项目索引段整段交给第 3 步处理（索引行里的软件名/路径只是描述，不能当正文搬走）
    const indexSections = listSections(lines).filter((sec) => INDEX_HEADING_RE.test(sec.title));
    const indexLines = new Set();
    for (const sec of indexSections) for (let i = sec.start; i < sec.end; i += 1) indexLines.add(i);
    const fence = fenceMask(lines);
    const localNotesMoved = selected.some((r) => /local\s*notes/i.test(headingInfo(lines[r.start])?.title || ''));
    // 2a) 失效项目档案引用（非索引段）：`projects/不存在.md` → `projects/`
    for (let i = 0; i < lines.length; i += 1) {
      if (removed.has(i) || fence[i] || indexLines.has(i)) continue;
      const t = lines[i].trim();
      if (!t || /^#{1,6}\s/.test(t)) continue;
      const fixed = await fixMissingProjectRefs(lines[i]);
      if (!fixed.refs.length) continue;
      rewrites.set(i, fixed.line);
      changes.push({
        type: 'fix-missing-ref',
        file,
        lineNo: i + 1,
        value: fixed.refs.join(', '),
        preview: [maskLine(lines[i]), '→', maskLine(fixed.line)],
      });
    }
    for (let i = 0; i < lines.length; i += 1) {
      if (removed.has(i) || fence[i] || indexLines.has(i)) continue;
      const line = rewrites.has(i) ? rewrites.get(i) : lines[i];
      const t = line.trim();
      if (!t || /^#{1,6}\s/.test(t) || /^\|?[\s:|-]+\|?$/.test(t)) continue;
      if (localNotesMoved && /下方\s*Local\s*notes/i.test(line)) {
        const next = line.replace(/下方\s*Local\s*notes/gi, 'tools.md 对应分节');
        rewrites.set(i, next);
        changes.push({
          type: 'rewrite-line',
          file,
          lineNo: i + 1,
          reason: 'Local notes 已移到 tools.md',
          preview: [maskLine(line), '→', maskLine(next)],
        });
        continue;
      }
      const info = classifyLine(line);
      if (info.owner === 'universal') continue;

      if (info.owner.startsWith('software:')) {
        const sw = info.owner.slice('software:'.length);
        const target = ensureTarget(sw);
        const group = ensureGroup(target, `line:${file}`, `### 从 ${file} 移出的条目（${date}，仅本手注入）`);
        group.lines.push(line);
        removed.add(i);
        changes.push({
          type: 'move-line',
          file,
          lineNo: i + 1,
          target: { key: target.key, title: target.title },
          preview: [maskLine(line)],
        });
        continue;
      }

      const target = ensureTarget('windows');
      let rewritten = line.replace(/`([^`\n]+)`/g, (m, inner) => (/[A-Za-z]:[\\/]/.test(inner) ? POINTER : m));
      rewritten = rewritten.replace(/[A-Za-z]:[\\/][^\s`"'<>|?*，。；;、）)\]]*/g, POINTER);
      rewritten = rewritten.replace(new RegExp(`(?:${POINTER_RE_SRC}[ \\t]*){2,}`, 'g'), POINTER);
      const pathGroup = ensureGroup(target, `path:${file}`, `### 从 ${file} 移出的路径/环境原文（${date}，仅本手注入）`);
      pathGroup.lines.push(line);
      if (rewritten === line) {
        removed.add(i);
        changes.push({
          type: 'move-line',
          file,
          lineNo: i + 1,
          target: { key: target.key, title: target.title },
          preview: [maskLine(line)],
        });
        continue;
      }
      const meaningful = rewritten
        .replace(new RegExp(POINTER_RE_SRC, 'g'), '')
        .replace(/^\s*[-*+]\s*/, '')
        .replace(/[\s；;。.：:，,、|`*()（）-]/g, '').length;
      if (meaningful >= 6) {
        rewrites.set(i, rewritten);
        changes.push({
          type: 'rewrite-line',
          file,
          lineNo: i + 1,
          target: { key: target.key, title: target.title },
          preview: [maskLine(line), '→', maskLine(rewritten)],
        });
      } else {
        removed.add(i);
        changes.push({
          type: 'move-line',
          file,
          lineNo: i + 1,
          target: { key: target.key, title: target.title },
          preview: [maskLine(line)],
        });
      }
    }

    // 3) 项目档案索引：指向不存在项目文件的条目清理（原文在备份里可找回）
    for (const sec of indexSections) {
      for (let i = sec.start + 1; i < sec.end; i += 1) {
        if (removed.has(i)) continue;
        const name = indexEntryName(lines[i]);
        if (!name) continue;
        if (await pathExists(path.join(projectsDir(), name))) continue;
        removed.add(i);
        changes.push({
          type: 'remove-missing-index',
          file,
          lineNo: i + 1,
          value: name,
          preview: [maskLine(lines[i])],
        });
      }
    }

    const nextLines = lines.map((l, i) => (rewrites.has(i) ? rewrites.get(i) : l)).filter((_, i) => !removed.has(i));
    const beforeText = lines.join('\n');
    const afterText = removed.size || rewrites.size ? collapseBlankLines(nextLines).join('\n') : beforeText;
    docs[file] = {
      lines,
      nextLines: afterText.split('\n'),
      crlf,
      changed: removed.size > 0 || rewrites.size > 0,
      beforeChars: raw.length,
      afterChars: afterText.length,
      removed: removed.size,
      rewritten: rewrites.size,
    };
  }

  // 组装 tools.md 新内容
  for (const group of addGroups.values()) {
    const sec = sections.find((s) => s.key === group.targetKey);
    if (!sec) continue;
    const block = [group.header, ...group.lines].join('\n').trim();
    if (!block) continue;
    sec.content = sec.content ? `${sec.content}\n\n${block}` : block;
  }
  const toolsChanged = addGroups.size > 0;

  const summary = {
    moveSections: changes.filter((c) => c.type === 'move-section').length,
    moveLines: changes.filter((c) => c.type === 'move-line').length,
    rewriteLines: changes.filter((c) => c.type === 'rewrite-line').length,
    fixMissingRefs: changes.filter((c) => c.type === 'fix-missing-ref').length,
    removeMissingIndex: changes.filter((c) => c.type === 'remove-missing-index').length,
    total: changes.length,
  };
  const plan = {
    id: `norm_${Date.now().toString(36)}`,
    generatedAt: Date.now(),
    date,
    files: Object.fromEntries(
      Object.entries(docs).map(([f, d]) => [f, { beforeChars: d.beforeChars, afterChars: d.afterChars, removed: d.removed, rewritten: d.rewritten }]),
    ),
    summary,
    changes,
  };
  return {
    plan,
    ops: { docs, tools: { preamble: parsedTools.preamble, sections, changed: toolsChanged } },
  };
}

/** 只读预览：返回将被搬运/改写/清理的条目（敏感行已脱敏），不改任何文件。 */
export async function previewNormalization() {
  const { plan } = await buildInternal();
  return { ...plan, nothingToDo: plan.changes.length === 0 };
}

/**
 * 执行整理：先完整备份到 archive/normalize-*，再原子写入变更，并记一份 ledger。
 * 规则层只管结构性搬运（环境节/路径行/软件专属行 → tools.md 对应分节）和
 * 可证明不存在的项目索引条目，不替用户改语义。
 */
export async function applyNormalization() {
  const { plan, ops } = await buildInternal();
  if (!plan.changes.length) {
    return { ok: true, applied: false, nothingToDo: true, summary: plan.summary, changes: [] };
  }
  const stamp = `${plan.date.replace(/-/g, '')}-${timeStr().replace(':', '')}`;
  let backupDir = path.join(consciousnessRoot(), 'archive', `normalize-${stamp}`);
  if (await pathExists(backupDir)) backupDir = path.join(consciousnessRoot(), 'archive', `normalize-${stamp}-${Date.now().toString(36)}`);
  await fs.mkdir(backupDir, { recursive: true });
  for (const file of [...NORMALIZE_FILES, 'tools.md']) {
    const text = await identity.readDoc(file).catch(() => '');
    if (text) await fs.writeFile(path.join(backupDir, file), text, 'utf8');
  }

  for (const [file, d] of Object.entries(ops.docs)) {
    if (!d.changed) continue;
    const text = d.nextLines.join('\n').replace(/\n/g, d.crlf ? '\r\n' : '\n');
    await identity.writeDoc(file, text, 'replace');
  }
  if (ops.tools.changed) {
    await identity.writeDoc('tools.md', renderToolsSections(ops.tools), 'replace');
  }

  const ledger = {
    ts: Date.now(),
    date: plan.date,
    backupDir,
    summary: plan.summary,
    files: plan.files,
    changes: plan.changes,
  };
  const ledgerFile = path.join(notesDir(), `normalize-${stamp}.json`);
  await atomicWrite(ledgerFile, JSON.stringify(ledger, null, 2));
  log.info(`文档整理完成：${plan.changes.length} 处（备份 ${backupDir}）`);
  return {
    ok: true,
    applied: true,
    backupDir,
    ledger: path.relative(consciousnessRoot(), ledgerFile).replace(/\\/g, '/'),
    summary: plan.summary,
    files: plan.files,
    changes: plan.changes,
  };
}
