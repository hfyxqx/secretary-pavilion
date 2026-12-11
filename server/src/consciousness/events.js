import path from 'node:path';
import { promises as fs } from 'node:fs';
import { atomicWrite, createLogger, ensureDir, todayStr } from '../util.js';
import * as db from './db.js';
import * as store from './store.js';

const log = createLogger('consciousness:events');

export function eventsDir() {
  return path.join(store.vaultRoot(), '90-系统', 'Events');
}

export function failedDir() {
  return path.join(store.vaultRoot(), '90-系统', 'Logs', 'failed');
}

export function componentsDir() {
  return path.join(store.vaultRoot(), '90-系统', 'Logs', 'components');
}

/** 追加一条事件（Events/YYYY-MM-DD.jsonl）。 */
export async function appendEvent(evt) {
  const dir = eventsDir();
  await ensureDir(dir);
  const file = path.join(dir, `${todayStr()}.jsonl`);
  const line = JSON.stringify({ ts: Date.now(), ...evt }) + '\n';
  await fs.appendFile(file, line, 'utf8');
}

async function listEventFiles() {
  try {
    const files = await fs.readdir(eventsDir());
    return files.filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  } catch {
    return [];
  }
}

async function deadLetter(entry) {
  await ensureDir(failedDir());
  const file = path.join(failedDir(), `${Date.now()}-${Math.random().toString(16).slice(2, 8)}.json`);
  await atomicWrite(file, JSON.stringify(entry, null, 2));
}

/**
 * 事件消费：按 cursor（最后已处理 ts）增量处理；失败进死信，不静默丢。
 * handler(evt) 由调用方提供（registry 更新等）。
 */
export async function consumeEvents({ handler, limit = 500 } = {}) {
  if (!db.isReady()) return { skipped: 'db-unavailable' };
  const cursorRaw = db.kvGet('events.cursor');
  let cursor = Number(cursorRaw) || 0;
  let processed = 0;
  let failed = 0;
  let maxTs = cursor;
  for (const file of await listEventFiles()) {
    const text = await fs.readFile(path.join(eventsDir(), file), 'utf8').catch(() => '');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim() || processed >= limit) continue;
      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        continue;
      }
      if (Number(evt.ts) <= cursor) continue;
      try {
        if (handler) await handler(evt);
        processed += 1;
      } catch (e) {
        failed += 1;
        await deadLetter({ event: evt, error: e.message, at: new Date().toISOString() });
      }
      maxTs = Math.max(maxTs, Number(evt.ts) || 0);
    }
  }
  if (maxTs > cursor) db.kvSet('events.cursor', String(maxTs));
  if (processed || failed) log.info(`事件消费 processed=${processed} failed=${failed} cursor=${maxTs}`);
  return { processed, failed, cursor: maxTs };
}

/** 日志滚动：components 目录按 mtime 删除超过 N 天的文件。 */
export async function rollComponents(days = 90) {
  let removed = 0;
  const dir = componentsDir();
  let files = [];
  try {
    files = await fs.readdir(dir);
  } catch {
    return 0;
  }
  const cutoff = Date.now() - days * 86400000;
  for (const file of files) {
    const full = path.join(dir, file);
    const st = await fs.stat(full).catch(() => null);
    if (st && st.mtimeMs < cutoff) {
      await fs.rm(full, { force: true });
      removed += 1;
    }
  }
  return removed;
}
