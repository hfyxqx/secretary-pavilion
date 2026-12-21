import { getConfig } from '../config.js';
import { currentProvider, getEngine } from '../engines/index.js';
import * as schedule from '../consciousness/schedule.js';
import { createLogger } from '../util.js';

const log = createLogger('memory');

export async function flushTurn(args) {
  return getEngine().afterTurn(args);
}

export async function flushArchivedSession(args) {
  const engine = getEngine();
  if (typeof engine.archiveSession !== 'function') return { ok: true, notes: 0, skipped: 'unsupported' };
  return engine.archiveSession(args);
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

export function startConsolidateSchedule() {
  if (currentProvider() === 'builtin') {
    schedule.start();
    return;
  }
  // mem0 模式没有本地整理回路，夜间任务不启动
  log.info('当前为 mem0 记忆服务模式，不启动本地整理调度');
}
