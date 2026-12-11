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

export async function kbList(layerName) {
  if (!store.KB_LAYERS.includes(layerName)) return null;
  const base = store.vaultRoot();
  if (!base) return null;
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

function renderEvent(event) {
  const type = event.type || event.role || 'user';
  const text = String(event.content ?? event.text ?? '').trim();
  if (!text) return '';
  const who = type === 'user' ? '你' : '智能体';
  const when = event.createdAt ? new Date(event.createdAt) : null;
  const stamp = when
    ? `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
    : '';
  return `**${who}**${stamp ? `（${stamp}）` : ''}\n\n${text}\n`;
}

export async function exportSession({ sessionId, endId, events, createdAt }) {
  if (!events || !events.length) return null;
  const base = store.vaultRoot();
  const dir = path.join(base, '20-对话');
  const date = todayStr(createdAt ? new Date(createdAt) : new Date());
  const shortId = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 8) || 'session';
  let file = path.join(dir, `${date}-${shortId}.md`);
  let n = 1;
  while ((await readFileIfExists(file)) !== null) {
    n += 1;
    file = path.join(dir, `${date}-${shortId}-${n}.md`);
  }
  const head = [
    '---',
    `session_id: ${sessionId}`,
    `end_id: ${endId || ''}`,
    `created_at: ${createdAt ? new Date(createdAt).toISOString() : ''}`,
    `exported_at: ${new Date().toISOString()}`,
    `messages: ${events.length}`,
    '---',
    '',
    `# 会话 ${date} ${shortId}`,
    '',
  ].join('\n');
  const body = events.map(renderEvent).filter(Boolean).join('\n');
  await atomicWrite(file, `${head}${body}\n`);
  return path.relative(base, file).replace(/\\/g, '/');
}
