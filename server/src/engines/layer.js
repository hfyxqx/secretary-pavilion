import path from 'node:path';
import { promises as fs } from 'node:fs';
import { getConfig } from '../config.js';
import { readFileIfExists } from '../util.js';
import * as notes from '../memory/notes.js';
import { createLogger } from '../util.js';
import { extractMemories } from './extract.js';

const log = createLogger('engine:layer');

export const PERSONA_FILES = ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md'];
const KB_LAYERS = ['20-对话', '30-背景', '40-知识', '45-派生', '50-文献'];
const MAX_FILE_BYTES = 300_000;

function layerRoot() {
  return getConfig().consciousness?.layer?.root || '';
}

async function readCapped(file) {
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) return '';
    const fh = await fs.open(file, 'r');
    try {
      const len = Math.min(st.size, MAX_FILE_BYTES);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, 0);
      return buf.toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return '';
  }
}

const cache = new Map();

async function cachedText(file) {
  try {
    const st = await fs.stat(file);
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.text;
    const text = await readCapped(file);
    cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, text });
    return text;
  } catch {
    return '';
  }
}

function tokenize(q) {
  return String(q || '')
    .toLowerCase()
    .split(/[\s,，。;；:：!！?？、]+/)
    .filter((w) => w.length > 0);
}

function snippetOf(text, term) {
  const idx = text.toLowerCase().indexOf(term);
  const start = Math.max(0, idx - 120);
  return text.slice(start, start + 300).replace(/\r?\n/g, ' ').trim();
}

async function listMd(dir) {
  const out = [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...(await listMd(full)));
    else if (ent.name.endsWith('.md')) out.push(full);
  }
  return out;
}

async function scanFile(file, terms, label) {
  const text = await cachedText(file);
  if (!text) return null;
  const low = text.toLowerCase();
  let score = 0;
  for (const t of terms) {
    let idx = 0;
    while ((idx = low.indexOf(t, idx)) !== -1) {
      score += 1;
      idx += t.length;
    }
  }
  if (!score) return null;
  return { date: label, line: snippetOf(text, terms[0]), score };
}

export async function info(rootOverride) {
  const root = rootOverride || layerRoot();
  const details = { root, persona: 0, daily: 0, projects: 0, kb: 0 };
  if (!root) return { id: 'layer', label: '小墨意识层', ready: false, error: '未配置意识层目录', details };
  try {
    const st = await fs.stat(root);
    if (!st.isDirectory()) return { id: 'layer', label: '小墨意识层', ready: false, error: '目录不存在', details };
  } catch {
    return { id: 'layer', label: '小墨意识层', ready: false, error: '目录不存在', details };
  }
  details.persona = (await listMd(path.join(root, '人格'))).length;
  details.daily = (await listMd(path.join(root, '记忆', '每日'))).length;
  details.projects = (await listMd(path.join(root, '记忆', '项目'))).length;
  let kb = 0;
  for (const l of KB_LAYERS) kb += (await listMd(path.join(root, '知识库', l))).length;
  details.kb = kb;
  return { id: 'layer', label: '小墨意识层', ready: details.persona > 0, details };
}

export async function probe(rootOverride) {
  const out = await info(rootOverride);
  if (out.ready) {
    const root = rootOverride || layerRoot();
    const soul = await readFileIfExists(path.join(root, '人格', 'SOUL.md'));
    const iden = await readFileIfExists(path.join(root, '人格', 'IDENTITY.md'));
    const preview = [soul, iden].filter(Boolean).join('\n\n').slice(0, 1200);
    out.personaPreview = preview;
  }
  return out;
}

export async function persona() {
  const root = layerRoot();
  const out = {};
  for (const file of PERSONA_FILES) {
    out[file] = (await readFileIfExists(path.join(root, '人格', file))) ?? '';
  }
  return out;
}

export async function personaDocs(rootOverride) {
  const root = rootOverride || layerRoot();
  const out = [];
  for (const file of PERSONA_FILES) {
    const text = await readFileIfExists(path.join(root, '人格', file));
    out.push({ file, chars: (text ?? '').length, present: text !== null, content: text ?? '' });
  }
  return out;
}

export async function recall(query, limit = 5) {
  const terms = tokenize(query);
  if (!terms.length) return [];
  const root = layerRoot();
  const hits = [];
  if (root) {
    for (const f of await listMd(path.join(root, '记忆', '每日'))) {
      const h = await scanFile(f, terms, path.basename(f, '.md'));
      if (h) hits.push(h);
    }
    for (const f of await listMd(path.join(root, '记忆', '项目'))) {
      const h = await scanFile(f, terms, `项目/${path.basename(f, '.md')}`);
      if (h) hits.push(h);
    }
    for (const layerName of KB_LAYERS) {
      for (const f of await listMd(path.join(root, '知识库', layerName))) {
        const rel = path.relative(path.join(root, '知识库'), f).replace(/\\/g, '/');
        const h = await scanFile(f, terms, rel);
        if (h) hits.push(h);
      }
    }
  }
  const local = await notes.searchNotes(query, limit);
  for (const h of local) hits.push({ date: h.date, line: h.line, score: h.score });
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

export async function afterTurn({ userMsg, assistantMsg, endId }) {
  try {
    const items = await extractMemories(userMsg, assistantMsg);
    let count = 0;
    for (const item of items.slice(0, 5)) {
      if (await notes.appendNote(item, { source: endId })) count += 1;
    }
    return { ok: true, notes: count, provider: 'layer' };
  } catch (e) {
    log.warn('记忆 flush 失败:', e.message);
    return { ok: false, error: e.message };
  }
}

export async function notesList() {
  const root = layerRoot();
  return (await listMd(path.join(root, '记忆', '每日')))
    .map((f) => path.basename(f, '.md'))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort()
    .reverse();
}

export async function notesRead(date) {
  const root = layerRoot();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return '';
  return (await readFileIfExists(path.join(root, '记忆', '每日', `${date}.md`))) ?? '';
}

export async function listProjects() {
  const dir = path.join(layerRoot(), '记忆', '项目');
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
    const st = await fs.stat(path.join(dir, ent.name)).catch(() => null);
    out.push({ name: ent.name.replace(/\.md$/, ''), size: st?.size || 0 });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
}

export async function readProject(name) {
  const clean = String(name || '').replace(/[\\/:*?"<>|]/g, '').trim();
  if (!clean) return null;
  const content = await readFileIfExists(path.join(layerRoot(), '记忆', '项目', `${clean}.md`));
  return content === null ? null : { name: clean, content };
}

export async function kbTree() {
  const root = layerRoot();
  const out = [];
  for (const layerName of KB_LAYERS) {
    out.push({ name: layerName, count: (await listMd(path.join(root, '知识库', layerName))).length });
  }
  return out;
}

export async function kbList(layerName) {
  if (!KB_LAYERS.includes(layerName)) return null;
  const base = path.join(layerRoot(), '知识库');
  const files = await listMd(path.join(base, layerName));
  const out = [];
  for (const f of files) {
    const st = await fs.stat(f).catch(() => null);
    out.push({ path: path.relative(base, f).replace(/\\/g, '/'), size: st?.size || 0 });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path, 'zh'));
}

export async function kbRead(relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/');
  if (!clean || clean.includes('..')) return null;
  const layerName = clean.split('/')[0];
  if (!KB_LAYERS.includes(layerName)) return null;
  const base = path.resolve(layerRoot(), '知识库');
  const full = path.resolve(base, clean);
  if (!full.startsWith(base + path.sep)) return null;
  const content = await readCapped(full);
  return content ? { path: clean, content } : null;
}
