// 内置小模型本地推理客户端：worker 子进程按需加载、空闲卸载；以及模型下载任务管理
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../util.js';
import {
  EMBED_DIR,
  REPO_ROOT,
  defaultEmbedModel,
  embedModelList,
  isEmbedModelInstalled,
  isEmbedRuntimeInstalled,
  modelDirOf,
  resolveEmbedModel,
} from './embedModels.js';

const log = createLogger('consciousness:embed');
const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'embedWorker.mjs');

let child = null;
let childModel = '';
let reqSeq = 1;
let idleTimer = null;
let stderrTail = '';
const pending = new Map();
let queue = Promise.resolve();

function killWorker(reason = '') {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.reject(new Error(`内置嵌入进程已退出${reason ? `（${reason}）` : ''}`));
  }
  pending.clear();
  const c = child;
  child = null;
  childModel = '';
  if (c) {
    try {
      c.kill();
    } catch {
      // ignore
    }
  }
}

function spawnWorker(def) {
  if (child) return;
  if (!isEmbedRuntimeInstalled()) {
    throw new Error('内置嵌入运行时未安装：请在设置里安装模型，或运行 node scripts/fetch-embed.js --model zh');
  }
  if (!isEmbedModelInstalled(def)) {
    throw new Error(`内置嵌入模型未安装：${def.label}（${def.id}）`);
  }
  const dir = modelDirOf(def);
  const proc = spawn(process.execPath, [WORKER, '--runtime', EMBED_DIR, '--model-dir', dir], {
    cwd: EMBED_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, NO_COLOR: '1' },
  });
  child = proc;
  childModel = def.id;
  stderrTail = '';
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const p = pending.get(msg?.id);
      if (!p) continue;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) {
        p.resolve({
          vectors: (Array.isArray(msg.vectors) ? msg.vectors : []).map((v) => Float32Array.from(v)),
          dims: Number(msg.dims) || 0,
        });
      } else {
        p.reject(new Error(msg.error || '内置嵌入推理失败'));
      }
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => {
    stderrTail = `${stderrTail}${String(d)}`.slice(-1000);
  });
  proc.on('error', (e) => {
    if (child === proc) killWorker(`spawn: ${e.message}`);
  });
  proc.on('exit', (code, signal) => {
    if (child === proc) {
      const tail = stderrTail.trim();
      killWorker(tail ? `exit ${code ?? signal}: ${tail.slice(-200)}` : `exit ${code ?? signal}`);
    }
  });
}

function scheduleIdle(sec) {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (!child || !(sec > 0)) return;
  idleTimer = setTimeout(() => {
    if (child) {
      log.info(`内置嵌入空闲 ${sec}s，卸载 worker 释放内存`);
      killWorker('idle');
    }
  }, sec * 1000);
  idleTimer.unref?.();
}

function requestWorker(def, texts) {
  if (child && childModel !== def.id) killWorker('切换模型');
  if (!child) spawnWorker(def);
  return new Promise((resolve, reject) => {
    const id = reqSeq++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('内置嵌入推理超时'));
    }, 120000);
    pending.set(id, { resolve, reject, timer });
    try {
      child.stdin.write(`${JSON.stringify({ id, texts })}\n`);
    } catch (e) {
      pending.delete(id);
      clearTimeout(timer);
      reject(e);
    }
  });
}

async function runEmbed(model, texts, idleUnloadSec) {
  const def = resolveEmbedModel(model) || defaultEmbedModel();
  const res = await requestWorker(def, texts);
  if (res.dims && def.dims && res.dims !== def.dims) {
    throw new Error(`内置模型维度不匹配: ${res.dims} != ${def.dims}`);
  }
  scheduleIdle(idleUnloadSec);
  return res.vectors;
}

/** 队列串行调用内置小模型；返回值与 OpenAI/Ollama 通道一致（Float32Array[]）。 */
export function embedLocalBatch({ model, texts, idleUnloadSec = 120 } = {}) {
  const list = Array.isArray(texts) ? texts : [];
  if (!list.length) return Promise.resolve([]);
  const run = () => runEmbed(model, list, idleUnloadSec);
  const next = queue.then(run, run);
  queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export function stopEmbedWorker() {
  killWorker('stop');
}

export function embedWorkerStatus() {
  return { running: Boolean(child), model: childModel, stderr: stderrTail.slice(-400) };
}

// ---------- 模型安装任务 ----------
let installJob = null;

export function getEmbedInstallJob() {
  if (!installJob) return null;
  return { ...installJob, tail: installJob.tail.slice(-15) };
}

export function embeddingRuntimeStatus() {
  return {
    runtimeInstalled: isEmbedRuntimeInstalled(),
    embedDir: EMBED_DIR,
    models: embedModelList().map((def) => ({
      key: def.key,
      id: def.id,
      label: def.label,
      hint: def.hint,
      dims: def.dims,
      approxMB: def.approxMB,
      installed: isEmbedModelInstalled(def),
    })),
    worker: embedWorkerStatus(),
    install: getEmbedInstallJob(),
  };
}

export function startEmbedInstall(modelKey) {
  const def = resolveEmbedModel(modelKey);
  if (!def) throw new Error(`未知的内置模型: ${modelKey}`);
  if (installJob?.running) return getEmbedInstallJob();
  const job = {
    running: true,
    model: def.key,
    modelId: def.id,
    startedAt: Date.now(),
    finishedAt: null,
    ok: false,
    error: '',
    tail: [],
  };
  installJob = job;
  const script = path.join(REPO_ROOT, 'scripts', 'fetch-embed.js');
  const proc = spawn(process.execPath, [script, '--model', def.key], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const onData = (d) => {
    for (const line of String(d).split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      job.tail.push(t);
      if (job.tail.length > 40) job.tail.shift();
    }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('error', (e) => {
    job.running = false;
    job.ok = false;
    job.error = e.message;
    job.finishedAt = Date.now();
  });
  proc.on('exit', (code) => {
    job.running = false;
    job.finishedAt = Date.now();
    job.ok = code === 0;
    if (!job.ok && !job.error) job.error = `下载脚本退出码 ${code}`;
    if (job.ok) {
      log.info(`内置嵌入模型安装完成：${def.id}`);
      void rebuildAfterInstall(def.id).catch(() => {});
    }
  });
  return getEmbedInstallJob();
}

async function rebuildAfterInstall(installedId) {
  try {
    const { getConfig } = await import('../config.js');
    const emb = getConfig().consciousness?.embedding || {};
    if (String(emb.provider || 'embedded') !== 'embedded') return;
    const active = resolveEmbedModel(emb.model) || defaultEmbedModel();
    if (active.id !== installedId) return;
    const idx = await import('./indexRebuild.js');
    await idx.rebuildIndex({ force: true, reason: 'embedding-install' });
  } catch (e) {
    log.warn('模型安装后重建索引失败:', e.message);
  }
}
