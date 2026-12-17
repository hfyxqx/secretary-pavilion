import path from 'node:path';
import { promises as fs } from 'node:fs';
import { DATA_DIR } from '../config.js';
import { atomicWrite, genId, readFileIfExists } from '../util.js';
import { getRegistry } from '../store.js';
import { readShelfMeta, readSkillInfo, resolveShelfSkillDir, shelfSkillFiles } from './shelf.js';
import { hasCjk } from './describe.js';
import { installSkillViaMcp, isMcpConfigured, isMcpHand } from '../mcpHands.js';

const DELIVERIES_FILE = () => path.join(DATA_DIR, 'skill-deliveries.json');
const MAX_DELIVERIES = 200;
const ACTIVE = new Set(['pending', 'pulling']);

// 传送记录的「读-改-写」串行化：端拉取确认与管理端排新传送可能并发，避免后写覆盖前写丢状态
let storeChain = Promise.resolve();
function withStoreLock(fn) {
  const run = storeChain.then(fn, fn);
  storeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function loadStore() {
  const text = await readFileIfExists(DELIVERIES_FILE());
  if (!text) return { version: 1, deliveries: [] };
  try {
    const parsed = JSON.parse(text);
    return { version: 1, deliveries: Array.isArray(parsed?.deliveries) ? parsed.deliveries : [] };
  } catch {
    return { version: 1, deliveries: [] };
  }
}

async function saveStore(store) {
  if (store.deliveries.length > MAX_DELIVERIES) {
    store.deliveries = store.deliveries.slice(-MAX_DELIVERIES);
  }
  await atomicWrite(DELIVERIES_FILE(), `${JSON.stringify(store, null, 2)}\n`);
}

export async function listDeliveries(limit = 50) {
  const store = await loadStore();
  return store.deliveries.slice(-limit).reverse();
}

async function skillFilesPayload(delivery) {
  const dir = resolveShelfSkillDir(delivery.skill);
  if (!dir) throw new Error(`书架上没有这个技能: ${delivery.skill}`);
  const base = path.resolve(dir);
  const files = [];
  for (const f of delivery.files || []) {
    const rel = String(f.path || '').replace(/\\/g, '/');
    const segs = rel.split('/');
    if (!rel || rel.startsWith('/') || segs.some((s) => !s || s === '.' || s === '..')) throw new Error(`非法文件路径: ${f.path}`);
    const abs = path.resolve(base, ...segs);
    if (!abs.startsWith(base + path.sep)) throw new Error(`非法文件路径: ${f.path}`);
    const buf = await fs.readFile(abs);
    files.push({ path: rel, dataBase64: buf.toString('base64') });
  }
  return files;
}

/** MCP 通道：直接让秘书阁调目标手上的 install_skill，把技能推过去（不靠对方来领）。 */
async function tryMcpDelivery(delivery, existing) {
  if (!delivery || delivery.status === 'done') return { delivery, existing };
  if (!isMcpConfigured(delivery.end) || !isMcpHand(delivery.end)) return { delivery, existing };
  let res;
  try {
    const files = await skillFilesPayload(delivery);
    res = await installSkillViaMcp(delivery.end, { skill: delivery.skill, files });
    if (res.ok && res.result && res.result.ok === false) res = { ok: false, error: res.result.error || '安装失败' };
  } catch (e) {
    res = { ok: false, error: e.message };
  }
  const updated = await withStoreLock(async () => {
    const store = await loadStore();
    const d = store.deliveries.find((x) => x.id === delivery.id);
    if (!d) return delivery;
    d.via = 'mcp';
    if (res.ok) {
      d.status = 'done';
      d.ackedAt = new Date().toISOString();
      d.installedDir = res.result?.dir || '';
      delete d.error;
    } else {
      d.status = 'failed';
      d.ackedAt = new Date().toISOString();
      d.error = String(res.error || 'MCP 安装失败').slice(0, 200);
    }
    await saveStore(store);
    return d;
  });
  return { delivery: updated, existing };
}

/** 已连接的 MCP 手上如果还压着 pending 技能传送，自动补发一次。 */
export async function drainPendingDeliveries() {
  const store = await loadStore();
  const pending = store.deliveries.filter((d) => d.status === 'pending' && isMcpConfigured(d.end) && isMcpHand(d.end));
  const out = [];
  for (const d of pending) {
    const r = await tryMcpDelivery(d, true);
    out.push({ id: d.id, skill: d.skill, end: d.end, status: r.delivery?.status, error: r.delivery?.error || '' });
  }
  return out;
}

/** 管理端排一条传送：把书架上的某个技能交给某个已接入的端（agent 软件）来领。 */
export async function createDelivery({ skill, end } = {}) {
  const out = await withStoreLock(async () => {
    const skillName = String(skill || '');
    const endId = String(end || '').toLowerCase();
    if (!skillName || !endId) throw new Error('缺少 skill 或 end');
    const shelfDir = resolveShelfSkillDir(skillName);
    const info = shelfDir ? await readSkillInfo(shelfDir) : null;
    if (!info) throw new Error(`书架上没有这个技能: ${skillName}`);
    const registry = getRegistry();
    const endRec = registry.ends?.[endId];
    if (!endRec) throw new Error(`这个端还没接入: ${endId}`);

    const store = await loadStore();
    const existing = store.deliveries.find((d) => d.skill === skillName && d.end === endId && ACTIVE.has(d.status));
    if (existing) return { delivery: existing, existing: true };

    const tree = await shelfSkillFiles(shelfDir);
    const files = tree.files.map((f) => ({ path: f.rel, size: f.size }));
    const shelfMeta = await readShelfMeta();
    const saved = shelfMeta.skills?.[skillName] || {};
    const original = info.description || saved.descriptionOriginal || '';
    let descriptionZh = '';
    if (saved.descriptionZh && hasCjk(saved.descriptionZh)) descriptionZh = saved.descriptionZh;
    if (!descriptionZh && info.descriptionZhField) descriptionZh = info.descriptionZhField;
    if (!descriptionZh && hasCjk(original)) descriptionZh = original;
    if (!descriptionZh) descriptionZh = original;
    const delivery = {
      id: genId('sd'),
      skill: skillName,
      displayName: info.displayName || skillName,
      descriptionZh,
      end: endId,
      endName: endRec.name || endId,
      files,
      bytes: files.reduce((sum, f) => sum + f.size, 0),
      createdAt: new Date().toISOString(),
      status: 'pending',
    };
    store.deliveries.push(delivery);
    await saveStore(store);
    return { delivery, existing: false };
  });
  return tryMcpDelivery(out.delivery, out.existing);
}

export async function listPendingForEnd(endId) {
  const id = String(endId || '').toLowerCase();
  const store = await loadStore();
  return store.deliveries.filter((d) => d.end === id && ACTIVE.has(d.status));
}

export async function openManifest(id, endId) {
  return withStoreLock(async () => {
    const store = await loadStore();
    const d = store.deliveries.find((x) => x.id === id && x.end === String(endId || '').toLowerCase());
    if (!d) return null;
    if (d.status === 'pending') {
      d.status = 'pulling';
      d.pulledAt = new Date().toISOString();
      await saveStore(store);
    }
    return d;
  });
}

export async function readDeliveryFile(id, endId, relPath) {
  const store = await loadStore();
  const d = store.deliveries.find((x) => x.id === id && x.end === String(endId || '').toLowerCase());
  if (!d) return null;
  const rel = String(relPath || '');
  const entry = d.files.find((f) => f.path === rel);
  if (!entry) return null;
  const dir = resolveShelfSkillDir(d.skill);
  if (!dir) return null;
  const base = path.resolve(dir);
  const abs = path.resolve(base, ...rel.split('/'));
  if (!abs.startsWith(base + path.sep)) return null;
  // 再按真实路径校验一次：防止技能目录里的符号链接把外部文件带进传送
  const realBase = await fs.realpath(base).catch(() => base);
  const realAbs = await fs.realpath(abs).catch(() => null);
  if (!realAbs) return null;
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (!norm(realAbs).startsWith(norm(realBase) + path.sep)) return null;
  const buffer = await fs.readFile(abs).catch(() => null);
  if (!buffer) return null;
  return { buffer, size: buffer.length, path: rel };
}

export async function ackDelivery(id, endId, { ok = true, error = '' } = {}) {
  return withStoreLock(async () => {
    const store = await loadStore();
    const d = store.deliveries.find((x) => x.id === id && x.end === String(endId || '').toLowerCase());
    if (!d) return null;
    if (ok) {
      d.status = 'done';
      d.ackedAt = new Date().toISOString();
      delete d.error;
    } else {
      d.status = 'failed';
      d.ackedAt = new Date().toISOString();
      d.error = String(error || '未说明原因').slice(0, 200);
    }
    await saveStore(store);
    return d;
  });
}
