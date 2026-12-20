import path from 'node:path';
import { promises as fs } from 'node:fs';
import { atomicWrite, readFileIfExists, todayStr } from '../util.js';
import * as store from './store.js';

const MAX_FILE_BYTES = 400_000;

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

export async function listMd(dir, skip = new Set()) {
  const out = [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    if (skip.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...(await listMd(full, skip)));
    else if (ent.name.endsWith('.md')) out.push(full);
  }
  return out;
}

export async function listKbLayers() {
  const base = store.vaultRoot();
  const out = [];
  for (const name of store.KB_LAYERS) {
    const files = await listMd(path.join(base, name));
    out.push({ name, count: files.length });
  }
  return out;
}

function cleanRelDir(raw) {
  const clean = String(raw || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!clean) return '';
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) return null;
  }
  return clean;
}

async function countFiles(dir) {
  let n = 0;
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    if (ent.isDirectory()) n += await countFiles(path.join(dir, ent.name));
    else if (ent.isFile()) n += 1;
  }
  return n;
}

/** 列某层（或其子目录）的一级内容：子文件夹 + 全部文件名（不仅 .md）。 */
export async function kbList(layerName, dir = '') {
  if (!store.KB_LAYERS.includes(layerName)) return null;
  const base = store.vaultRoot();
  if (!base) return null;
  const clean = cleanRelDir(dir);
  if (clean === null) return null;
  const dirRel = clean || layerName;
  if (dirRel !== layerName && !dirRel.startsWith(`${layerName}/`)) return null;
  const layerBase = path.resolve(base, layerName);
  const target = path.resolve(base, dirRel);
  if (target !== layerBase && !target.startsWith(`${layerBase}${path.sep}`)) return null;
  let entries = [];
  try {
    entries = await fs.readdir(target, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const dirs = [];
  const files = [];
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(target, ent.name);
    const rel = `${dirRel}/${ent.name}`;
    if (ent.isDirectory()) {
      dirs.push({ path: rel, name: ent.name, fileCount: await countFiles(full) });
      continue;
    }
    if (!ent.isFile()) continue;
    const st = await fs.stat(full).catch(() => null);
    const ext = path.extname(ent.name).toLowerCase().replace(/^\./, '');
    files.push({
      path: rel,
      name: ent.name,
      size: st?.size || 0,
      mtime: st?.mtimeMs ? Math.round(st.mtimeMs) : 0,
      ext,
      markdown: ext === 'md',
    });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  if (dirRel === '20-对话') {
    // 对话导出默认由新到旧（文件名含导出日期，优先按名倒序，避免重写文件后 mtime 全部相同）
    files.sort((a, b) => b.name.localeCompare(a.name, 'zh') || (b.mtime || 0) - (a.mtime || 0));
  } else {
    files.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  }
  return { layer: layerName, dir: dirRel, dirs, files };
}

export async function kbRead(relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/');
  if (!clean || clean.includes('..')) return null;
  const layerName = clean.split('/')[0];
  if (!store.KB_LAYERS.includes(layerName)) return null;
  const base = path.resolve(store.vaultRoot());
  const full = path.resolve(base, clean);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  const content = await readCapped(full);
  return content ? { path: clean, content } : null;
}

export async function listProjects() {
  const dir = path.join(store.consciousnessRoot(), 'projects');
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
  const content = await readFileIfExists(path.join(store.consciousnessRoot(), 'projects', `${clean}.md`));
  return content === null ? null : { name: clean, content };
}

export async function exportSession({ sessionId, endId, events: rows, createdAt }) {
  if (!rows || !rows.length) return null;
  const base = store.vaultRoot();
  // 命名规则：日期 = 导出日（不是会话开始日）
  const date = todayStr();
  const shortId = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 8) || 'session';
  let rel = `20-对话/${date}-${shortId}.md`;
  let n = 1;
  while ((await readFileIfExists(path.join(base, rel))) !== null) {
    n += 1;
    rel = `20-对话/${date}-${shortId}-${n}.md`;
  }
  const { exportSessionMarkdown } = await import('./kbGateway.js');
  const res = await exportSessionMarkdown({ sessionId, endId, events: rows, createdAt, rel });
  return res.path;
}
