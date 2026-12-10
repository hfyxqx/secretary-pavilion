import { getConfig } from '../config.js';
import { getEngine } from '../engines/index.js';
import { createLogger } from '../util.js';

const log = createLogger('memory');

export async function flushTurn(args) {
  return getEngine().afterTurn(args);
}

export async function consolidate() {
  const engine = getEngine();
  if (!engine.consolidate) return { skipped: '当前引擎不支持整理' };
  return engine.consolidate();
}

export async function search(query, limit = 5) {
  return getEngine().recall(query, limit);
}

export async function notesDates() {
  return getEngine().notesList();
}

export async function noteText(date) {
  return getEngine().notesRead(date);
}

let consolidateTimer = null;

export function startConsolidateSchedule() {
  stopConsolidateSchedule();
  const interval = getConfig().consolidateIntervalMs || 0;
  const engine = getEngine();
  if (interval > 0 && engine.consolidate) {
    consolidateTimer = setInterval(() => {
      consolidate().catch((e) => log.warn('定时整理失败:', e.message));
    }, interval);
    if (consolidateTimer.unref) consolidateTimer.unref();
  }
}

export function stopConsolidateSchedule() {
  if (consolidateTimer) clearInterval(consolidateTimer);
  consolidateTimer = null;
}
