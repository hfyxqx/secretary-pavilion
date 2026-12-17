import { getConfig } from './config.js';
import { genId, createLogger } from './util.js';
import { loadPending, savePending } from './store.js';

const log = createLogger('inbound');

// endId -> { res, timer } 当前挂起的 poll
const pollSlots = new Map();
// endId -> [task...] 等待投递的任务
const queues = new Map();
// callId -> { resolve, timer, task }
const waiters = new Map();
// 已完结 callId（用于识别重复回传）
const finished = new Set();
// 重启后需要补配对的 callId
export let abortedCalls = [];

export async function recoverPending() {
  const pending = await loadPending();
  abortedCalls = Object.keys(pending);
  if (abortedCalls.length) log.warn(`发现 ${abortedCalls.length} 个未完结调用（上次进程遗留），已标记为 aborted`);
  await savePending({});
  return abortedCalls;
}

export function isAbortedCall(callId) {
  return abortedCalls.includes(callId);
}

function deliver(endId) {
  const slot = pollSlots.get(endId);
  const queue = queues.get(endId) || [];
  if (!slot || cellEmpty(queue)) return;
  const tasks = queue.splice(0, 50);
  clearTimeout(slot.timer);
  pollSlots.delete(endId);
  try {
    slot.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    slot.res.end(JSON.stringify({ tasks }));
  } catch {
    // connection gone
  }
  log.info(`向 ${endId} 投递 ${tasks.length} 个调用`);
}

function cellEmpty(q) {
  return !q || q.length === 0;
}

export function handlePoll(endId, res, waitSec) {
  const prev = pollSlots.get(endId);
  if (prev) {
    clearTimeout(prev.timer);
    pollSlots.delete(endId);
    try {
      prev.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      prev.res.end(JSON.stringify({ tasks: [] }));
    } catch {
      // ignore
    }
  }
  const queue = queues.get(endId) || [];
  if (queue.length) {
    const tasks = queue.splice(0, 50);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ tasks }));
    return;
  }
  const timer = setTimeout(() => {
    if (pollSlots.get(endId)?.res === res) {
      pollSlots.delete(endId);
      try {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ tasks: [] }));
      } catch {
        // ignore
      }
    }
  }, Math.max(5, Math.min(waitSec || 55, 120)) * 1000);
  if (timer.unref) timer.unref();
  pollSlots.set(endId, { res, timer });
  res.on('close', () => {
    const slot = pollSlots.get(endId);
    if (slot?.res === res) {
      clearTimeout(slot.timer);
      pollSlots.delete(endId);
    }
  });
}

// 向某端派发一批调用，返回 [{ callId, result }]
export async function dispatchBatch(endId, tasks) {
  const cfg = getConfig();
  const timeoutMs = cfg.toolTimeoutMs || 60000;
  if (!Array.isArray(tasks) || !tasks.length) return [];
  const waiting = [];
  // 先把整批任务都放进队列，再投递一次：同一端多工具不会被拆成多次轮询
  let q = queues.get(endId);
  if (!q) queues.set(endId, (q = []));
  for (const t of tasks) {
    const callId = genId('c');
    const task = {
      callId,
      sessionId: t.sessionId,
      tool: t.tool,
      args: t.args,
      deadline: Date.now() + timeoutMs,
    };
    waiting.push(
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          waiters.delete(callId);
          finished.add(callId);
          resolve({ callId, result: { ok: false, error: 'timeout' } });
        }, timeoutMs);
        if (timer.unref) timer.unref();
        waiters.set(callId, { resolve, timer, task });
      }),
    );
    q.push(task);
    try {
      t.onCallId?.(callId, task);
    } catch {
      // 进度回调失败不影响派发
    }
  }
  deliver(endId);
  const results = await Promise.all(waiting);
  return results;
}

export function handleResult(body) {
  const callId = body?.callId;
  if (!callId) return { status: 400, body: { error: '缺少 callId' } };
  const w = waiters.get(callId);
  if (!w) {
    if (finished.has(callId)) return { status: 409, body: { error: '调用已完结，重复回传已忽略' } };
    return { status: 409, body: { error: '未知 callId' } };
  }
  waiters.delete(callId);
  finished.add(callId);
  clearTimeout(w.timer);
  w.resolve({
    callId,
    result: body.ok === false ? { ok: false, error: body.error || 'unhandled' } : { ok: true, result: body.result ?? null },
  });
  return { status: 200, body: { ok: true } };
}

//
const progressSinks = new Map(); // callId -> fn(text)

export function watchProgress(callId, fn) {
  progressSinks.set(callId, fn);
  return () => progressSinks.delete(callId);
}

export function handleProgress(body) {
  const { callId, text } = body || {};
  if (!callId) return { status: 400, body: { error: '缺少 callId' } };
  const sink = progressSinks.get(callId);
  if (sink) {
    try {
      sink(String(text ?? ''));
    } catch {
      // ignore
    }
  }
  return { status: 200, body: { ok: true } };
}
