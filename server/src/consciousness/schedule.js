import { getConfig } from '../config.js';
import { createLogger, todayStr, timeStr } from '../util.js';
import * as db from './db.js';
import * as dreaming from './dreaming.js';
import * as index from './index.js';

const log = createLogger('consciousness:schedule');

const TASKS = ['tidy', 'index', 'dream'];
const TICK_MS = 60_000;

let timer = null;
let running = null;

function cfg() {
  return getConfig().consciousness?.schedule || {};
}

function lastRun(task) {
  const raw = db.kvGet(`last_run.${task}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function runTask(task) {
  if (!TASKS.includes(task)) throw new Error(`未知任务: ${task}`);
  if (!db.isReady()) throw new Error('状态库不可用（需要 Node >= 24 的 node:sqlite）');
  if (running) throw new Error(`已有任务在运行: ${running}`);
  running = task;
  try {
    let result;
    if (task === 'tidy') result = await dreaming.tidy();
    else if (task === 'index') result = await index.rebuildIndex();
    else result = await dreaming.dream({ days: getConfig().consciousness?.consolidateDays || 3 });
    db.kvSet(
      `last_run.${task}`,
      JSON.stringify({ date: todayStr(), startedHM: timeStr(new Date()), at: Date.now(), result }),
    );
    log.info(`任务 ${task} 完成`, JSON.stringify(result).slice(0, 240));
    return result;
  } finally {
    running = null;
  }
}

async function tick() {
  if (!db.isReady() || running) return;
  const c = cfg();
  if (!c.enabled) return;
  const now = new Date();
  const nowHM = timeStr(now);
  for (const task of TASKS) {
    const at = c[task];
    if (!at || !/^\d{2}:\d{2}$/.test(at)) continue;
    const due = c.catchUp ? nowHM >= at : nowHM === at;
    if (!due) continue;
    const rec = lastRun(task);
    if (rec?.date === todayStr(now) && rec?.startedHM >= at) continue;
    try {
      await runTask(task);
    } catch (e) {
      log.warn(`任务 ${task} 失败:`, e.message);
    }
    break;
  }
}

export function start() {
  stop();
  const c = cfg();
  if (!c.enabled) {
    log.info('夜间任务未启用（consciousness.schedule.enabled=false）');
    return;
  }
  if (!db.isReady()) {
    log.warn('状态库不可用，夜间任务不启动');
    return;
  }
  timer = setInterval(() => {
    tick().catch((e) => log.warn('调度检查失败:', e.message));
  }, TICK_MS);
  if (timer.unref) timer.unref();
  tick().catch(() => {});
  log.info(`夜间任务已启动 tidy=${c.tidy} index=${c.index} dream=${c.dream} catchUp=${c.catchUp !== false}`);
}

export function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

export function status() {
  const c = cfg();
  return {
    enabled: Boolean(c.enabled),
    times: { tidy: c.tidy || '', index: c.index || '', dream: c.dream || '' },
    catchUp: c.catchUp !== false,
    running,
    db: db.status(),
    index: index.indexStats(),
    lastRuns: Object.fromEntries(TASKS.map((t) => [t, lastRun(t)])),
  };
}
