import path from 'node:path';
import { promises as fs } from 'node:fs';
import { DATA_DIR } from '../config.js';
import { atomicWrite, genId, readFileIfExists } from '../util.js';
import { getRegistry } from '../store.js';
import { readShelfMeta, readShelfSkillInfo, shelfSkillEntries, readShelfSkillFile } from './shelf.js';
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
  const files = [];
  for (const f of delivery.files || []) {
    const rel = String(f.path || '').replace(/\\/g, '/');
    const segs = rel.split('/');
    if (!rel || rel.startsWith('/') || segs.some((s) => !s || s === '.' || s === '..')) throw new Error(`非法文件路径: ${f.path}`);
    const buf = await readShelfSkillFile(delivery.skill, rel);
    if (!buf) throw new Error(`技能包里缺少文件: ${rel}`);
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

let drainInFlight = null;

/** 已连接的 MCP 手上如果还压着 pending 技能传送，自动补发一次（并发触发合并为同一轮）。 */
export async function drainPendingDeliveries() {
  if (drainInFlight) return drainInFlight;
  drainInFlight = (async () => {
    const store = await loadStore();
    const pending = store.deliveries.filter((d) => d.status === 'pending' && isMcpConfigured(d.end) && isMcpHand(d.end));
    const out = [];
    for (const d of pending) {
      const r = await tryMcpDelivery(d, true);
      out.push({ id: d.id, skill: d.skill, end: d.end, status: r.delivery?.status, error: r.delivery?.error || '' });
    }
    return out;
  })();
  try {
    return await drainInFlight;
  } finally {
    drainInFlight = null;
  }
}

/** 管理端排一条传送：把书架上的某个技能交给某个已接入的端（agent 软件）来领。 */
export async function createDelivery({ skill, end } = {}) {
  const out = await withStoreLock(async () => {
    const skillName = String(skill || '');
    const endId = String(end || '').toLowerCase();
    if (!skillName || !endId) throw new Error('缺少 skill 或 end');
    const info = await readShelfSkillInfo(skillName);
    if (!info) throw new Error(`书架上没有这个技能: ${skillName}`);
    const registry = getRegistry();
    const endRec = registry.ends?.[endId];
    if (!endRec) throw new Error(`这个端还没接入: ${endId}`);

    const store = await loadStore();
    const existing = store.deliveries.find((d) => d.skill === skillName && d.end === endId && ACTIVE.has(d.status));
    if (existing) return { delivery: existing, existing: true };

    const entries = await shelfSkillEntries(skillName);
    const files = entries.map((f) => ({ path: f.path, size: f.size }));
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

/** 删除某个端的全部技能传送记录（移除 agent 时清理；返回删除条数）。 */
export async function removeDeliveriesForEnd(endId) {
  const id = String(endId || '').toLowerCase();
  if (!id) return 0;
  return withStoreLock(async () => {
    const store = await loadStore();
    const before = store.deliveries.length;
    store.deliveries = store.deliveries.filter((d) => String(d.end || '').toLowerCase() !== id);
    const removed = before - store.deliveries.length;
    if (removed) await saveStore(store);
    return removed;
  });
}

/** 清掉某个技能还没送达的传送记录（书架删除技能时用；已送达历史保留）。 */
export async function removePendingDeliveriesForSkill(skill) {
  const name = String(skill || '');
  if (!name) return 0;
  return withStoreLock(async () => {
    const store = await loadStore();
    const before = store.deliveries.length;
    store.deliveries = store.deliveries.filter((d) => !(String(d.skill || '') === name && ACTIVE.has(d.status)));
    const removed = before - store.deliveries.length;
    if (removed) await saveStore(store);
    return removed;
  });
}

export async function listPendingForEnd(endId) {
  const id = String(endId || '').toLowerCase();
  const store = await loadStore();
  return store.deliveries.filter((d) => d.end === id && ACTIVE.has(d.status));
}

/** 某只手已成功收到的技能（status=done）；同名技能取最新一条。 */
export async function listInstalledForEnd(endId) {
  const id = String(endId || '').toLowerCase();
  if (!id) return [];
  const store = await loadStore();
  const bySkill = new Map();
  for (const d of store.deliveries) {
    if (String(d.end || '').toLowerCase() !== id) continue;
    if (d.status !== 'done' || !d.skill) continue;
    bySkill.set(d.skill, {
      skill: d.skill,
      description: String(d.descriptionZh || ''),
      installedDir: String(d.installedDir || ''),
    });
  }
  return Array.from(bySkill.values());
}

/** 桥接连上后默认随桥接一起装的技能（书架上存在才会装，已装过就跳过）。 */
export const DEFAULT_BRIDGE_SKILLS = ['讲解HTML'];

/** 给刚连上的手自动补装默认技能：走正常传送/install_skill 通道，已收到或正在传送的跳过。 */
export async function autoInstallDefaultSkills(endId) {
  const id = String(endId || '').toLowerCase();
  if (!id) return [];
  const out = [];
  for (const skill of DEFAULT_BRIDGE_SKILLS) {
    const info = await readShelfSkillInfo(skill).catch(() => null);
    if (!info) continue;
    const store = await loadStore();
    const mine = store.deliveries.filter((d) => d.skill === skill && String(d.end || '').toLowerCase() === id);
    if (mine.some((d) => d.status === 'done' || ACTIVE.has(d.status))) continue;
    if (!getRegistry().ends?.[id]) continue;
    try {
      const r = await createDelivery({ skill, end: id });
      out.push({ skill, status: r.delivery?.status || 'pending', error: r.delivery?.error || '' });
    } catch (e) {
      out.push({ skill, status: 'failed', error: String(e?.message || e) });
    }
  }
  return out;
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
  const buffer = await readShelfSkillFile(d.skill, rel);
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
