#!/usr/bin/env node
// 桥接外壳：客户端 MCP(--stdio) 与常驻自启都启动它；它拉起真正的 bridge.mjs 内层。
// 「更新桥接部件」只替换内层进程，外壳与客户端之间的 stdio 管道不断，实现跨平台无感热更。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridgePath = path.join(here, 'bridge.mjs');
const args = process.argv.slice(2);
const stdioMcp = args.includes('--stdio');

let child = null;
let stopping = false;
let pendingRestart = false;
let restartTimer = null;
let backoff = 300;
let forceKillTimer = null;

function log(...parts) {
  try {
    console.error('[sp-bridge-supervisor]', ...parts);
  } catch {
    // ignore
  }
}

function scheduleRestart() {
  if (stopping || restartTimer) return;
  const delay = backoff;
  backoff = Math.min(backoff * 2, 10000);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    spawnInner();
  }, delay);
}

function spawnInner() {
  if (stopping) return;
  pendingRestart = false;
  let proc;
  try {
    proc = spawn(process.execPath, [bridgePath, ...args], {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      windowsHide: true,
    });
  } catch (e) {
    log('inner spawn failed:', e?.message || String(e));
    scheduleRestart();
    return;
  }
  child = proc;
  proc.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'bridge-restart') {
      pendingRestart = true;
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      if (forceKillTimer) clearTimeout(forceKillTimer);
      forceKillTimer = setTimeout(() => {
        if (child === proc) {
          try {
            proc.kill();
          } catch {
            // ignore
          }
        }
      }, 1500);
      if (forceKillTimer.unref) forceKillTimer.unref();
    }
  });
  proc.once('error', (e) => {
    log('inner error:', e?.message || String(e));
  });
  proc.once('exit', (code, signal) => {
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
    if (child === proc) child = null;
    if (stopping) return;
    if (pendingRestart) {
      pendingRestart = false;
      backoff = 300;
      restartTimer = setTimeout(() => {
        restartTimer = null;
        spawnInner();
      }, 120);
      return;
    }
    if (stdioMcp && code === 0 && !signal) {
      // 客户端关闭了 stdio：内层正常退出，外壳跟着退出，不要重拉
      stopping = true;
      process.exit(0);
      return;
    }
    log(`inner exited code=${code} signal=${signal || ''}，准备重启`);
    scheduleRestart();
  });
}

function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  const c = child;
  child = null;
  if (c) {
    try {
      c.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  setTimeout(() => process.exit(code), 400).unref?.();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
// 外壳作为 stdio 子进程时，父客户端退出会关闭 stdin；内层退出后外壳在上面按 code 0 退出。
spawnInner();
