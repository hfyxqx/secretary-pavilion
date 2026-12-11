import path from 'node:path';
import { DATA_DIR, REPO_ROOT, getConfig } from '../config.js';

function resolvePath(value, fallback) {
  const v = String(value || fallback);
  return path.isAbsolute(v) ? v : path.resolve(REPO_ROOT, v);
}

export function consciousnessRoot() {
  return resolvePath(getConfig().consciousness?.root, 'data/consciousness');
}

export function vaultRoot() {
  return resolvePath(getConfig().consciousness?.vault, 'data/wiki');
}

export function dbFile() {
  return resolvePath(getConfig().consciousness?.db, 'data/state/consciousness.sqlite');
}

export function stateDir() {
  return path.join(DATA_DIR, 'state');
}

export function snapshotDir() {
  return path.join(stateDir(), 'snapshots');
}

export function coreDocFiles() {
  return ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md'];
}

export const KB_LAYERS = ['00-规则', '10-素材', '20-对话', '30-背景', '40-知识', '45-派生', '50-文献', '90-系统'];
