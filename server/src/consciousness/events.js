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

export function llmDir() {
  return path.join(store.vaultRoot(), '90-系统', 'Logs', 'llm');
}

/** 模型调用日志（清单：Logs/llm，含 task/stage/model/耗时/结果）。 */
export async function appendLlmLog(entry) {
  const dir = llmDir();
  await ensureDir(dir);
  const file = path.join(dir, `${todayStr()}.jsonl`);
  await fs.appendFile(file, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, 'utf8');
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

function parseCursor(raw) {
  if (!raw) return { ts: 0, n: 0 };
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj.ts === 'number') return { ts: obj.ts, n: Number(obj.n) || 0 };
  } catch {
    // 兼容旧格式（纯时间戳）
  }
  const num = Number(raw);
  return { ts: Number.isFinite(num) ? num : 0, n: 0 };
}

/**
 * 事件消费：游标 = {ts, n}（同一毫秒已消费 n 条），避免同毫秒事件被永久跳过；失败进死信。
 * handler(evt) 由调用方提供（registry 更新等）。
 */
export async function consumeEvents({ handler, limit = 500 } = {}) {
  if (!db.isReady()) return { skipped: 'db-unavailable' };
  const cursor = parseCursor(db.kvGet('events.cursor'));
  const cursorTs = cursor.ts;
  const cursorN = cursor.n;
  let sameTsSeen = 0;
  let processed = 0;
  let failed = 0;
  let maxTs = cursorTs;
  let maxTsCount = cursorTs === maxTs ? cursorN : 0;

  for (const file of await listEventFiles()) {
    const text = await fs.readFile(path.join(eventsDir(), file), 'utf8').catch(() => '');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = Number(evt.ts) || 0;
      if (ts < cursorTs) continue;
      if (ts === cursorTs) {
        sameTsSeen += 1;
        if (sameTsSeen <= cursorN) continue;
      }
      if (processed >= limit) continue;
      try {
        if (handler) await handler(evt);
        processed += 1;
        if (ts > maxTs) {
          maxTs = ts;
          maxTsCount = 1;
        } else if (ts === maxTs) {
          maxTsCount += 1;
        }
      } catch (e) {
        failed += 1;
        await deadLetter({ event: evt, error: e.message, at: new Date().toISOString() });
        if (ts > maxTs) {
          maxTs = ts;
          maxTsCount = 1;
        } else if (ts === maxTs) {
          maxTsCount += 1;
        }
      }
    }
  }
  if (maxTs > cursorTs || maxTsCount > cursorN) {
    db.kvSet('events.cursor', JSON.stringify({ ts: maxTs, n: maxTsCount }));
  }
  if (processed || failed) log.info(`事件消费 processed=${processed} failed=${failed} cursor=${maxTs}:${maxTsCount}`);
  return { processed, failed, cursor: { ts: maxTs, n: maxTsCount } };
}

/** 日志滚动：components/llm 目录按 mtime 删除超过 N 天的文件。 */
export async function rollComponents(days = 90) {
  let removed = 0;
  for (const dir of [componentsDir(), llmDir()]) {
    let files = [];
    try {
      files = await fs.readdir(dir);
    } catch {
      continue;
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
  }
  return removed;
}

/** 健康报告滚动（清单 retention：Health 滚动 180 天）。 */
export async function rollHealth(days = 180) {
  const dir = path.join(store.vaultRoot(), '90-系统', 'Health');
  let files = [];
  try {
    files = await fs.readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  const cutoff = Date.now() - Math.max(1, Number(days) || 180) * 86400000;
  for (const file of files) {
    if (!/^\d{4}-\d{2}-\d{2}\.md$/.test(file)) continue;
    const full = path.join(dir, file);
    const st = await fs.stat(full).catch(() => null);
    if (st && st.mtimeMs < cutoff) {
      await fs.rm(full, { force: true });
      removed += 1;
    }
  }
  return removed;
}
