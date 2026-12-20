import * as identity from './identity.js';
import { guessSoftware, endIdForSoftware } from './software.js';

const DEFAULT_TITLE = '# 工具软件提示词';
const MAX_SECTION_CHARS = 64 * 1024;
const HEADER_RE = /^## ([^\n]*)\n<!-- key: ([^\n]+) -->[ \t]*$/gm;

function cleanKey(key) {
  return String(key ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_.:-]/g, '_')
    .slice(0, 80);
}

function cleanTitle(title, fallback) {
  return String(title ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 120) || fallback;
}

export function parseToolsDoc(text) {
  const src = String(text ?? '');
  if (!src.trim() || identity.isPlaceholderDoc(src)) {
    return { preamble: DEFAULT_TITLE, sections: [] };
  }
  const matches = [...src.matchAll(HEADER_RE)];
  if (!matches.length) {
    return { preamble: src.trim(), sections: [] };
  }
  const preamble = src.slice(0, matches[0].index).trim() || DEFAULT_TITLE;
  const sections = matches.map((m, i) => {
    const start = m.index + m[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : src.length;
    return {
      title: cleanTitle(m[1], m[2].trim()),
      key: m[2].trim(),
      content: src.slice(start, end).trim(),
    };
  });
  return { preamble, sections };
}

function renderToolsDoc(preamble, sections) {
  const parts = [preamble || DEFAULT_TITLE];
  for (const s of sections) {
    parts.push(`## ${s.title}\n<!-- key: ${s.key} -->\n${s.content}`);
  }
  return `${parts.join('\n\n').trim()}\n`;
}

export async function listSections() {
  const text = await identity.readDoc('tools.md').catch(() => '');
  return parseToolsDoc(text).sections;
}

export async function toolsDocManaged() {
  const text = await identity.readDoc('tools.md').catch(() => '');
  return Boolean(text && text.trim() && !identity.isPlaceholderDoc(text));
}

/**
 * 旧数据修正：早期没带端标识的客户端把系统提示词存成 end:desktop；若内容能识别出
 * 具体软件（如 Operit）且还没有对应端分节，就把 key/标题迁到 end:<软件id>。
 */
export async function migrateLegacyEndSection(oldEnd = 'desktop') {
  const text = await identity.readDoc('tools.md').catch(() => '');
  if (!text || identity.isPlaceholderDoc(text)) return { moved: false };
  const { preamble, sections } = parseToolsDoc(text);
  const idx = sections.findIndex((s) => s.key === `end:${oldEnd}`);
  if (idx < 0) return { moved: false };
  const software = guessSoftware('', [sections[idx].content || '']);
  const id = endIdForSoftware(software);
  if (!id || id === oldEnd) return { moved: false };
  if (sections.some((s) => s.key === `end:${id}`)) return { moved: false };
  sections[idx] = { ...sections[idx], key: `end:${id}`, title: `${software}（${id}）` };
  await identity.writeDoc('tools.md', renderToolsDoc(preamble, sections));
  return { moved: true, from: oldEnd, to: id, software };
}

export async function removeSection(key) {
  const k = cleanKey(key);
  if (!k) return { removed: false };
  const current = await identity.readDoc('tools.md').catch(() => '');
  if (!current || identity.isPlaceholderDoc(current)) return { removed: false };
  const { preamble, sections } = parseToolsDoc(current);
  const idx = sections.findIndex((s) => s.key === k);
  if (idx < 0) return { removed: false };
  const [gone] = sections.splice(idx, 1);
  await identity.writeDoc('tools.md', renderToolsDoc(preamble, sections));
  return { removed: true, title: gone.title };
}

export async function upsertSection({ key, title, content }) {
  const k = cleanKey(key);
  if (!k) throw new Error('tools.md 分节缺少 key');
  const t = cleanTitle(title, k);
  let body = String(content ?? '').trim();
  if (body.length > MAX_SECTION_CHARS) body = body.slice(0, MAX_SECTION_CHARS);
  if (!body) throw new Error('tools.md 分节内容为空');
  const current = await identity.readDoc('tools.md').catch(() => '');
  const { preamble, sections } = parseToolsDoc(current);
  const idx = sections.findIndex((s) => s.key === k);
  if (idx >= 0) sections[idx] = { key: k, title: t, content: body };
  else sections.push({ key: k, title: t, content: body });
  const next = renderToolsDoc(preamble, sections);
  await identity.writeDoc('tools.md', next);
  return { file: 'tools.md', key: k, title: t, chars: next.length };
}
