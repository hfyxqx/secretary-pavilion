import { getConfig } from '../config.js';
import { createLogger, todayStr, timeStr } from '../util.js';
import * as backup from './backup.js';
import * as db from './db.js';
import * as dreaming from './dreaming.js';
import * as events from './events.js';
import * as health from './health.js';
import * as index from './index.js';
import * as maintenance from './maintenance.js';
import * as profile from './profile.js';
import * as registry from './registry.js';
import * as tidyEngine from './tidy.js';

const log = createLogger('consciousness:schedule');

const TASKS = ['events', 'tidy', 'knowledge', 'dream', 'health', 'profile', 'backup'];
const TICK_MS = 60_000;
const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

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

function parseWeekly(expr) {
  const m = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+(\d{1,2}):(\d{2})$/.exec(String(expr || '').trim());
  if (!m) return null;
  return { dow: WEEKDAYS[m[1]], hm: `${String(Number(m[2])).padStart(2, '0')}:${m[3]}` };
}

function due(task, now) {
  const c = cfg();
  if (task === 'events') {
    const interval = Math.max(1, Number(c.eventsMinutes) || 15);
    const rec = lastRun('events');
    return now.getTime() - Number(rec?.at || 0) >= interval * 60000;
  }
  if (task === 'backup') {
    const everyDays = Math.max(1, Number(getConfig().consciousness?.backup?.everyDays) || 3);
    const rec = lastRun('backup');
    return now.getTime() - Number(rec?.at || 0) >= everyDays * 86400000;
  }
  if (task === 'profile') {
    const weekly = parseWeekly(c.profile || 'Sun 22:00');
    if (!weekly || now.getDay() !== weekly.dow) return false;
    const hm = timeStr(now);
    return c.catchUp !== false ? hm >= weekly.hm : hm === weekly.hm;
  }
  const at = String(c[task] || '');
  if (!/^\d{2}:\d{2}$/.test(at)) return false;
  const hm = timeStr(now);
  return c.catchUp !== false ? hm >= at : hm === at;
}

function alreadyDone(task, now) {
  const rec = lastRun(task);
  if (!rec || rec.date !== todayStr(now)) return false;
  if (task === 'events' || task === 'backup') return false;
  if (task === 'profile') return true;
  const c = cfg();
  return String(rec.startedHM || '') >= String(c[task] || '00:00');
}

export async function runTask(task) {
  const mapped = task === 'index' ? 'knowledge' : task;
  if (!TASKS.includes(mapped)) throw new Error(`未知任务: ${task}`);
  if (!db.isReady()) throw new Error('状态库不可用（需要 Node >= 24 的 node:sqlite）');
  if (running) throw new Error(`已有任务在运行: ${running}`);
  running = mapped;
  try {
    let result;
    if (mapped === 'events') {
      const batch = registry.createEventHandler();
      try {
        result = await events.consumeEvents({ handler: (e) => batch.apply(e) });
      } finally {
        await batch.flush();
      }
    } else if (mapped === 'tidy') result = await tidyEngine.tidy();
    else if (mapped === 'knowledge') result = await maintenance.runDailyMaintenance();
    else if (mapped === 'dream') result = await dreaming.runDreamPipeline();
    else if (mapped === 'health') result = await health.healthReport();
    else if (mapped === 'backup') result = await backup.backupNow();
    else result = await profile.runProfileReview();
    const summary = JSON.stringify(result);
    db.kvSet(
      `last_run.${mapped}`,
      JSON.stringify({ date: todayStr(), startedHM: timeStr(new Date()), at: Date.now(), result: summary.length > 4000 ? `${summary.slice(0, 4000)}…` : result }),
    );
    log.info(`任务 ${mapped} 完成`, summary.slice(0, 240));
    return result;
  } finally {
    running = null;
  }
}

async function tick() {
  if (!db.isReady() || running) return;
  if (cfg().enabled === false) return;
  const now = new Date();
  for (const task of TASKS) {
    if (!due(task, now) || alreadyDone(task, now)) continue;
    try {
      await runTask(task);
    } catch (e) {
      log.warn(`任务 ${task} 失败:`, e.message);
    }
    if (task !== 'events') break; // 非事件任务每轮只跑一个
  }
}

export function start() {
  stop();
  const c = cfg();
  if (c.enabled === false) {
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
  log.info(
    `调度已启动 events=${c.eventsMinutes || 15}min tidy=${c.tidy} knowledge=${c.knowledge} dream=${c.dream} health=${c.health} profile=${c.profile}`,
  );
}

export function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

export function status() {
  const c = cfg();
  return {
    enabled: c.enabled !== false,
    times: {
      tidy: c.tidy || '',
      index: c.knowledge || '',
      knowledge: c.knowledge || '',
      dream: c.dream || '',
      health: c.health || '',
      profile: c.profile || '',
    },
    eventsMinutes: Number(c.eventsMinutes) || 15,
    catchUp: c.catchUp !== false,
    running,
    db: db.status(),
    index: index.indexStats(),
    lastRuns: Object.fromEntries(TASKS.map((t) => [t, lastRun(t)])),
  };
}
