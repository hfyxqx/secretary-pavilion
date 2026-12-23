import path from 'node:path';
import { promises as fs } from 'node:fs';
import crypto from 'node:crypto';
import { atomicWrite, createLogger, readFileIfExists, sha256 } from '../util.js';
import * as store from './store.js';
import * as vault from './vault.js';

const log = createLogger('consciousness:registry');

export function registryFile() {
  return path.join(store.vaultRoot(), '70-系统', 'Registry', 'objects.jsonl');
}

export function newUid() {
  return `obj_${crypto.randomBytes(6).toString('hex')}`;
}

/** 解析 md frontmatter（简单 key: value；只读第一段）。 */
function unquoteYaml(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

export function parseFrontmatter(text) {
  const src = String(text || '');
  if (!src.startsWith('---')) return {};
  const end = src.indexOf('\n---', 3);
  if (end < 0) return {};
  const body = src.slice(3, end);
  const out = {};
  for (const line of body.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (m) out[m[1]] = unquoteYaml(m[2]);
  }
  return out;
}

export async function appendObject(obj) {
  await fs.mkdir(path.dirname(registryFile()), { recursive: true });
  await fs.appendFile(registryFile(), JSON.stringify(obj) + '\n', 'utf8');
}

/** 读取注册表（同一 uid 以最后一条为准）。 */
export async function loadRegistry() {
  const text = await readFileIfExists(registryFile());
  const map = new Map();
  if (!text) return map;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.uid) map.set(obj.uid, obj);
    } catch {
      // skip broken line
    }
  }
  return map;
}

async function writeRegistrySnapshot(map) {
  const lines = [...map.values()].map((o) => JSON.stringify(o)).join('\n') + (map.size ? '\n' : '');
  await atomicWrite(registryFile(), lines);
}

async function scanVaultObjects() {
  const root = store.vaultRoot();
  const map = new Map();
  for (const layer of store.KB_LAYERS) {
    // 00-规则（人维护的规则）与 70-系统（可重建的自动区）不是网关对象
    if (layer === '00-规则' || layer === '70-系统') continue;
    const files = await vault.listMd(path.join(root, layer));
    for (const full of files) {
      if (path.basename(full).toLowerCase() === 'readme.md') continue;
      const text = await readFileIfExists(full);
      if (text === null) continue;
      const fm = parseFrontmatter(text);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (!fm.uid) {
        map.set(`path:${rel}`, { uid: null, path: rel, missingUid: true, source: 'vault', state: 'active' });
        continue;
      }
      map.set(fm.uid, {
        uid: fm.uid,
        type: fm.type || 'note',
        path: rel,
        source: fm.source || 'vault',
        hash: sha256(text).slice(0, 16),
        state: 'active',
        updatedAt: Date.now(),
      });
    }
  }
  return map;
}

/**
 * 注册表自愈：以文件内 uid 为准修正 objects.jsonl。
 * write=false 时只计算差异（健康巡检用，只读）。
 */
export async function reconcileFromFiles({ write = true } = {}) {
  const files = await scanVaultObjects();
  const registry = await loadRegistry();

  const result = { inserted: 0, updated: 0, removed: 0, missingUid: [], uidMismatch: [], extra: [], missingOnDisk: [] };
  const next = new Map(registry);

  for (const [key, obj] of files) {
    if (obj.missingUid) {
      result.missingUid.push(obj.path);
      continue;
    }
    const prev = registry.get(obj.uid);
    if (!prev) {
      result.inserted += 1;
      next.set(obj.uid, obj);
    } else if (prev.path !== obj.path || prev.hash !== obj.hash) {
      result.updated += 1;
      next.set(obj.uid, { ...prev, ...obj });
    }
  }
  for (const [uid, obj] of registry) {
    const found = files.get(uid);
    if (!found) {
      result.removed += 1;
      next.delete(uid);
    }
  }
  if (write) await writeRegistrySnapshot(next);
  if (result.inserted || result.updated || result.removed) {
    log.info(`注册表${write ? '自愈' : '检查'} inserted=${result.inserted} updated=${result.updated} removed=${result.removed}`);
  }
  return result;
}

function applyToMap(registry, evt) {
  if (!evt?.uid) return;
  if (evt.action === 'delete' || evt.action === 'prune') {
    registry.delete(evt.uid);
    return;
  }
  const prev = registry.get(evt.uid) || {};
  registry.set(evt.uid, {
    ...prev,
    uid: evt.uid,
    type: evt.type || prev.type || 'note',
    path: evt.path || prev.path,
    source: evt.source || prev.source || 'vault',
    hash: evt.hash || prev.hash || '',
    state: 'active',
    updatedAt: evt.ts || Date.now(),
    ...(evt.session_id ? { session_id: String(evt.session_id) } : {}),
  });
}

/** 根据事件更新注册表（单条：全量读 + 全量写）。批量消费请用 createEventHandler。 */
export async function applyEvent(evt) {
  if (!evt?.uid) return;
  const registry = await loadRegistry();
  applyToMap(registry, evt);
  await writeRegistrySnapshot(registry);
}

/**
 * 批量事件处理器：首次 apply 时载入注册表，之后只在内存累积，flush 时一次落盘。
 * 消费者（maintenance/schedule）应在消费结束后（finally）调用 flush。
 */
export function createEventHandler() {
  let map = null;
  let dirty = false;
  return {
    async apply(evt) {
      if (!evt?.uid) return;
      map ||= await loadRegistry();
      applyToMap(map, evt);
      dirty = true;
    },
    async flush() {
      if (map && dirty) await writeRegistrySnapshot(map);
      map = null;
      dirty = false;
    },
  };
}
