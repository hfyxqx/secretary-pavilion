import { DATA_DIR, REPO_ROOT, getConfig } from '../config.js';
import * as store from '../consciousness/store.js';
import * as obsidianIsolated from './obsidianIsolated.js';

const REGISTRY = new Map();
function register(adapter) {
  REGISTRY.set(adapter.id, adapter);
}
register(obsidianIsolated);

export const DEFAULT_ADAPTER_ID = 'obsidian-isolated';

export function listAdapters() {
  return [...REGISTRY.values()].map((a) => ({
    id: a.id,
    label: a.label,
    description: a.description,
    capabilities: [...(a.capabilities || [])],
  }));
}

export function activeAdapterId(cfg = getConfig()) {
  return String(cfg?.consciousness?.vaultEditor?.adapter || DEFAULT_ADAPTER_ID);
}

export function getAdapter(id = activeAdapterId()) {
  const found = REGISTRY.get(String(id || ''));
  if (!found) throw new Error(`未知知识库适配器: ${id}`);
  return found;
}

export function adapterContext(overrides = {}) {
  const vaultDir = overrides.vaultDir || store.vaultRoot();
  return {
    vaultDir,
    repoRoot: overrides.repoRoot || REPO_ROOT,
    dataDir: overrides.dataDir || DATA_DIR,
    config: overrides.config || getConfig(),
    ...(overrides.spawnImpl ? { spawnImpl: overrides.spawnImpl } : {}),
  };
}

/** 启动期由 bootstrap 调用：只有当前适配器提供 initVault 时才写入编辑器预设。 */
export async function initActiveVault(ctx = adapterContext()) {
  let adapter;
  try {
    adapter = getAdapter(activeAdapterId());
  } catch (e) {
    return { ok: false, skipped: true, error: e.message };
  }
  if (typeof adapter.initVault !== 'function') return { ok: true, skipped: true };
  return await adapter.initVault(ctx);
}

export async function describeAll(ctx = adapterContext()) {
  const activeId = activeAdapterId();
  const adapters = [];
  for (const info of listAdapters()) {
    const adapter = REGISTRY.get(info.id);
    let status;
    try {
      status = await adapter.status(ctx);
    } catch (e) {
      status = { ready: false, missing: [], hints: [], error: e instanceof Error ? e.message : String(e) };
    }
    adapters.push({ ...info, active: info.id === activeId, status });
  }
  const active = adapters.find((a) => a.active) || null;
  return { ok: true, activeId, active, adapters };
}
