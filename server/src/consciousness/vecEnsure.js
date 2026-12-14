import path from 'node:path';
import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getConfig, REPO_ROOT } from '../config.js';
import { createLogger } from '../util.js';
import * as db from './db.js';

const log = createLogger('consciousness:vecEnsure');
const run = promisify(execFile);
export const VEC_DLL = process.env.SECRETARY_VEC_DLL || path.join(REPO_ROOT, 'tools', 'sqlite-vec', 'vec0.dll');
const FETCH_SCRIPT = path.join(REPO_ROOT, 'scripts', 'fetch-sqlite-vec.js');
const RETRY_MS = 24 * 3600 * 1000;

/** 仅「auto + 缺 dll + Windows + 开关打开」才自动下载；其余情况交给既有回退。 */
export function shouldAutoFetch({
  backend = 'auto',
  hasDll = false,
  platform = process.platform,
  autofetch = true,
  env = process.env,
} = {}) {
  if (String(env.SECRETARY_VEC_AUTOFETCH || '') === '0') return false;
  if (!autofetch) return false;
  if (String(backend) !== 'auto') return false;
  if (platform !== 'win32') return false; // 当前下载源只提供 win-x64 扩展
  return !hasDll;
}

async function dllExists() {
  return fs.access(VEC_DLL).then(
    () => true,
    () => false,
  );
}

let inflight = null;

/**
 * 后台自动准备向量扩展（不阻塞启动）：本次进程继续内置余弦回退，文件就绪后下次启动生效。
 * 失败记录到 state_kv，24 小时内不重试；测试通过注入 execImpl/kv 隔离。
 */
export async function ensureVectorExtension({ execImpl = run, hasDllImpl = dllExists, kv, now = Date.now() } = {}) {
  const vecCfg = getConfig().consciousness?.vector || {};
  const hasDll = await hasDllImpl();
  if (!shouldAutoFetch({ backend: vecCfg.backend || 'auto', hasDll, autofetch: vecCfg.autofetch !== false })) {
    return { ok: true, skipped: true, reason: hasDll ? 'present' : 'disabled' };
  }
  const store = kv || (db.isReady() ? { get: (k) => db.kvGet(k), set: (k, v) => db.kvSet(k, v) } : null);
  if (store && now - Number(store.get('vec.autofetch.lastAt') || 0) < RETRY_MS) {
    return { ok: false, skipped: true, reason: 'throttled' };
  }
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      log.info('未找到 vec0.dll：后台自动准备向量扩展（失败不影响使用，会继续内置余弦回退）');
      await execImpl(process.execPath, [FETCH_SCRIPT], { timeout: 180000, windowsHide: true });
      const ok = await hasDllImpl();
      store?.set('vec.autofetch.lastAt', String(Date.now()));
      log.info(ok ? '向量扩展就绪：下次启动自动生效（本进程继续内置回退）' : '向量扩展自动准备未产出文件（继续内置回退）');
      return { ok };
    } catch (e) {
      store?.set('vec.autofetch.lastAt', String(Date.now()));
      log.warn(`向量扩展自动准备失败（继续内置回退，24 小时内不再重试）：${e.message}`);
      return { ok: false, error: e.message };
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}
