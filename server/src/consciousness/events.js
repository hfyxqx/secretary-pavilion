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
  if (!raw) return { file: '', offset: 0, ts: 0, n: 0 };
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object') {
      return {
        file: typeof obj.file === 'string' ? obj.file : '',
        offset: Number(obj.offset) || 0,
        ts: Number(obj.ts) || 0,
        n: Number(obj.n) || 0,
      };
    }
  } catch {
    // 兼容旧格式（纯时间戳）
  }
  const num = Number(raw);
  return { file: '', offset: 0, ts: Number.isFinite(num) ? num : 0, n: 0 };
}

/**
 * 事件消费：游标 = {file, offset}（文件级续读）；旧格式 {ts, n} 自动兼容一轮后升级。
 * 失败进死信；达到 limit 立即停（不再扫剩余行），下次从行首继续。handler(evt) 由调用方提供。
 */
export async function consumeEvents({ handler, limit = 500 } = {}) {
  if (!db.isReady()) return { skipped: 'db-unavailable' };
  const cursor = parseCursor(db.kvGet('events.cursor'));
  const legacy = !cursor.file; // 旧游标没有文件/偏移：本次按 ts 回放跳过，结束后即升级
  let sameTsSeen = 0;
  let processed = 0;
  let failed = 0;
  let maxTs = cursor.ts;
  let maxTsCount = cursor.n;
  let posFile = cursor.file;
  let posOffset = cursor.offset;

  outer: for (const file of await listEventFiles()) {
    if (file < cursor.file) continue; // 老文件已整体消费过
    const text = await fs.readFile(path.join(eventsDir(), file), 'utf8').catch(() => '');
    let offset = file === cursor.file ? Math.min(cursor.offset, text.length) : 0;
    while (offset < text.length) {
      const nl = text.indexOf('\n', offset);
      if (nl === -1) break; // 半行：等下次追加完整后再读
      const rawLine = text.slice(offset, nl);
      const lineEnd = nl + 1;
      let evt;
      try {
        evt = JSON.parse(rawLine);
      } catch {
        offset = lineEnd;
        continue;
      }
      const ts = Number(evt.ts) || 0;
      if (legacy) {
        if (ts < cursor.ts) {
          offset = lineEnd;
          continue;
        }
        if (ts === cursor.ts) {
          sameTsSeen += 1;
          if (sameTsSeen <= cursor.n) {
            offset = lineEnd;
            continue;
          }
        }
      }
      if (processed >= limit) break outer; // 偏移停留在未消费行首
      try {
        if (handler) await handler(evt);
        processed += 1;
        posFile = file;
        posOffset = lineEnd;
        if (ts > maxTs) {
          maxTs = ts;
          maxTsCount = 1;
        } else if (ts === maxTs) {
          maxTsCount += 1;
        }
      } catch (e) {
        failed += 1;
        await deadLetter({ event: evt, error: e.message, at: new Date().toISOString() });
        posFile = file;
        posOffset = lineEnd;
        if (ts > maxTs) {
          maxTs = ts;
          maxTsCount = 1;
        } else if (ts === maxTs) {
          maxTsCount += 1;
        }
      }
      offset = lineEnd;
    }
    if (processed >= limit) break;
    if (offset >= text.length) {
      posFile = file;
      posOffset = offset;
    }
  }

  const moved =
    posFile !== cursor.file || posOffset !== cursor.offset || maxTs !== cursor.ts || maxTsCount !== cursor.n;
  if (moved) {
    db.kvSet('events.cursor', JSON.stringify({ file: posFile, offset: posOffset, ts: maxTs, n: maxTsCount }));
  }
  if (processed || failed) log.info(`事件消费 processed=${processed} failed=${failed} cursor=${posFile}:${posOffset}`);
  return { processed, failed, cursor: { file: posFile, offset: posOffset, ts: maxTs, n: maxTsCount } };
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
