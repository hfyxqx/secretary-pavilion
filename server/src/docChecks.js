import path from 'node:path';
import { promises as fs } from 'node:fs';
import { atomicWrite, createLogger, readFileIfExists, todayStr } from './util.js';
import * as identity from './identity.js';
import * as toolsDoc from './toolsDoc.js';
import * as prompt from './prompt.js';
import { getRegistry } from './store.js';
import { consciousnessRoot } from './consciousness/store.js';

const log = createLogger('docChecks');

const CORE_DOCS = ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md'];
const SECRET_RE = /(?:\b(?:api[_-]?key|secret|token|password|passwd|authorization)\b|bearer\s+[A-Za-z0-9._-]{8,}|\bsk-[A-Za-z0-9_-]{10,})/i;
const TOOL_TOKEN_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
const DOTTED_TOOL_RE = /^(?:session|memory|openclaw)\.[a-z][a-z0-9.-]+$/;
const HEADING_TOOL_RE = /^###\s+([A-Za-z0-9_.:-]{1,64})\s*$/gm;

export function looksSecret(line) {
  return SECRET_RE.test(String(line ?? ''));
}

/** 从一行提取可校验的 Windows 绝对路径；含占位符（<任务名>/…/{x}）的尾段截掉，只查真实父目录。 */
export function extractWindowsPaths(line) {
  const text = String(line ?? '');
  const out = [];
  const push = (raw) => {
    let p = String(raw ?? '').trim().replace(/^[`"'(（]+/, '').replace(/[`"')）】，。；;、]+$/g, '');
    if (!/^[A-Za-z]:[\\/]/.test(p)) return;
    const segs = p.split(/[\\/]+/).filter(Boolean);
    const kept = [];
    let template = false;
    for (const seg of segs) {
      if (/[<>{}*]|\.\.\./.test(seg)) {
        template = true;
        break;
      }
      kept.push(seg);
    }
    if (!kept.length) return;
    let normalized = kept.join('\\');
    if (/^[A-Za-z]:$/.test(normalized)) normalized += '\\';
    const key = normalized.toLowerCase();
    if (out.some((x) => x.key === key && x.template === template)) return;
    out.push({ key, path: normalized, template });
  };
  let rest = text;
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const inner = m[1].trim();
    rest = rest.replace(m[0], ' ');
    if (!/[A-Za-z]:[\\/]/.test(inner)) continue;
    if (/^[A-Za-z]:[\\/]/.test(inner)) {
      push(inner);
    } else {
      for (const pm of inner.matchAll(/[A-Za-z]:[\\/][^\s`"'<>|?*]*/g)) push(pm[0]);
    }
  }
  for (const pm of rest.matchAll(/[A-Za-z]:[\\/][^\s`"'<>|?*，。；;、）)]*/g)) push(pm[0]);
  return out.map(({ path: p, template }) => ({ path: p, template }));
}

/** 从反引号片段里提取疑似工具名（snake_case 或 session./memory./openclaw. 点号命令）。 */
export function extractToolRefs(line) {
  const out = [];
  for (const m of String(line ?? '').matchAll(/`([^`\n]+)`/g)) {
    const tok = m[1].trim();
    if (!(TOOL_TOKEN_RE.test(tok) || DOTTED_TOOL_RE.test(tok))) continue;
    if (!out.includes(tok)) out.push(tok);
  }
  return out;
}

const FILE_LIKE_RE = /\.(?:md|markdown|json|jsonl|txt|py|js|mjs|cjs|ts|tsx|ps1|bat|cmd|vbs|exe|dll|yaml|yml|toml|ini|log|sqlite|db|html|css)$/i;

function headingTools(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(HEADING_TOOL_RE)) {
    const name = m[1];
    if (FILE_LIKE_RE.test(name)) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function ownerOfSectionKey(key) {
  const k = String(key || '').trim();
  if (!k) return '';
  if (k.startsWith('end:')) return k.slice(4).toLowerCase();
  if (k.includes(':')) return k.split(':')[0].toLowerCase();
  return k.toLowerCase();
}

function collectAvailableTools({ registry, captures }) {
  const byOwner = new Map();
  const add = (owner, name) => {
    if (!name) return;
    const key = String(owner || '').toLowerCase();
    if (!byOwner.has(key)) byOwner.set(key, new Set());
    byOwner.get(key).add(name);
  };
  for (const [endId, list] of Object.entries(registry?.tools || {})) {
    for (const t of Array.isArray(list) ? list : []) add(endId, t?.function?.name || t?.name);
  }
  for (const [endId, cap] of Object.entries(captures || {})) {
    for (const name of headingTools(cap?.content || '')) add(endId, name);
  }
  const all = new Set();
  for (const set of byOwner.values()) for (const n of set) all.add(n);
  return { byOwner, all };
}

function ownerSetFor(available, owner) {
  const o = String(owner || '').toLowerCase();
  if (!o || o === 'general' || o === 'common') return available.all;
  const direct = available.byOwner.get(o);
  if (direct && direct.size) return direct;
  const alias = o === 'openclaw' ? 'desktop' : o === 'desktop' ? 'openclaw' : '';
  const alt = alias ? available.byOwner.get(alias) : null;
  return alt && alt.size ? alt : available.all;
}

export function checksReportFile() {
  return path.join(consciousnessRoot(), 'notes', 'doc-checks.json');
}

export async function readChecks() {
  const text = await readFileIfExists(checksReportFile()).catch(() => null);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function countByKind(findings) {
  const counts = {};
  for (const f of findings) counts[f.kind] = (counts[f.kind] || 0) + 1;
  return counts;
}

/**
 * 文档事实校验（只记录不改文档）：
 * - Windows 路径在不在本机磁盘上；
 * - 反引号里的工具名在不在可用清单（端注册工具 / 截取提示词工具清单 / tools.md 分节标题）。
 */
export async function runDocChecks({ write = true } = {}) {
  const registry = getRegistry();
  let captures = {};
  try {
    captures = await prompt.latestCaptures();
  } catch {
    captures = {};
  }
  const toolsText = await identity.readDoc('tools.md').catch(() => '');
  const parsed = toolsDoc.parseToolsDoc(toolsText);
  const sections = parsed.sections || [];
  const available = collectAvailableTools({ registry, captures });

  const findings = [];
  const existing = new Map();
  let pathsChecked = 0;
  let toolsChecked = 0;
  const canCheckPaths = process.platform === 'win32';

  const pathExists = async (p) => {
    if (existing.has(p)) return existing.get(p);
    let ok = false;
    try {
      await fs.access(p);
      ok = true;
    } catch {
      ok = false;
    }
    existing.set(p, ok);
    return ok;
  };

  const scanPaths = async ({ file, text, seenPath }) => {
    const lines = String(text ?? '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.trim() || looksSecret(line)) continue;
      for (const info of extractWindowsPaths(line)) {
        const key = `${info.path.toLowerCase()}|${info.template}`;
        if (seenPath.has(key)) continue;
        seenPath.add(key);
        pathsChecked += 1;
        if (!canCheckPaths) continue;
        const ok = await pathExists(info.path);
        if (!ok) findings.push({ kind: 'path-missing', file, line: i + 1, value: info.path, template: info.template });
      }
    }
  };

  for (const file of CORE_DOCS) {
    const text = await identity.readDoc(file).catch(() => '');
    if (!text || !text.trim() || identity.isPlaceholderDoc(text)) continue;
    const seenPath = new Set();
    const seenTool = new Set();
    await scanPaths({ file, text, seenPath });
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.trim() || looksSecret(line)) continue;
      for (const ref of extractToolRefs(line)) {
        const key = ref.toLowerCase();
        if (seenTool.has(key)) continue;
        seenTool.add(key);
        toolsChecked += 1;
        if (!available.all.has(ref)) findings.push({ kind: 'tool-unknown', file, line: i + 1, value: ref, owner: '' });
      }
    }
  }

  for (const s of sections) {
    if (!s.content) continue;
    const seenPath = new Set();
    await scanPaths({ file: 'tools.md', text: s.content, seenPath });
    // tools.md：只比对「### 工具名」标题，不扫正文反引号（提示词里的参数名不是工具）
    const owner = ownerOfSectionKey(s.key);
    const owned = ownerSetFor(available, owner);
    for (const name of headingTools(s.content)) {
      toolsChecked += 1;
      if (!owned.has(name)) findings.push({ kind: 'tool-unknown', file: 'tools.md', line: 0, value: name, owner });
    }
  }

  const report = {
    generatedAt: Date.now(),
    date: todayStr(),
    platform: process.platform,
    pathsChecked,
    toolsChecked,
    findings,
    counts: countByKind(findings),
  };
  if (write) await atomicWrite(checksReportFile(), JSON.stringify(report, null, 2));
  log.info(`文档事实校验：路径 ${pathsChecked} 个、工具名 ${toolsChecked} 个，发现 ${findings.length} 条待核实（只记录不改文档）`);
  return { ok: true, ...report };
}
