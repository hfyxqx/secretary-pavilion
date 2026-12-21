import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { useTempData } from './helpers.mjs';

const dataDir = useTempData();
const REPO_BRIDGE = fs.readFileSync(path.resolve(import.meta.dirname, '../../bridge/bridge.mjs'), 'utf8');
const REPO_VERSION = /const VERSION = '([^']+)'/.exec(REPO_BRIDGE)?.[1] || '';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

async function getHealth(port, token) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

function makeInstallDir(name) {
  const dir = path.join(dataDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.resolve(import.meta.dirname, '../../bridge/bridge.mjs'), path.join(dir, 'bridge.mjs'));
  fs.copyFileSync(
    path.resolve(import.meta.dirname, '../../bridge/bridge-supervisor.mjs'),
    path.join(dir, 'bridge-supervisor.mjs'),
  );
  return dir;
}

test('桥接外壳：更新部件只换内层热重启，外壳进程不断且新版本生效', async () => {
  const dir = makeInstallDir('sup-hot');
  const port = await freePort();
  const token = 'tok-sup-hot';
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      id: 'sup',
      name: 'Sup',
      agent: 'generic',
      host: '127.0.0.1',
      port,
      token,
      skillsDir: path.join(dir, 'skills'),
      roots: [dir],
      cwd: dir,
      allowExec: false,
      tsnetMobile: { enabled: false },
    }),
  );
  const sup = spawn(process.execPath, [path.join(dir, 'bridge-supervisor.mjs'), '--config', 'config.json'], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    let h = null;
    for (let i = 0; i < 80; i += 1) {
      h = await getHealth(port, token);
      if (h?.ok) break;
      await wait(100);
    }
    assert.equal(h?.ok, true, '外壳应拉起内层桥接并监听端口');
    assert.equal(h?.version, REPO_VERSION);

    const nextContent = fs
      .readFileSync(path.join(dir, 'bridge.mjs'), 'utf8')
      .replace(`const VERSION = '${REPO_VERSION}'`, "const VERSION = '9.9.9'");
    const up = await fetch(`http://127.0.0.1:${port}/bridge-component/update`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: nextContent }),
    }).then((r) => r.json());
    assert.equal(up?.restartRequested, true, '外壳托管时应请求自动热重启');
    assert.equal(up?.restartRequired, false);

    let h2 = null;
    for (let i = 0; i < 100; i += 1) {
      h2 = await getHealth(port, token);
      if (h2?.version === '9.9.9') break;
      await wait(100);
    }
    assert.equal(h2?.version, '9.9.9', '内层应已换成新版本并重新监听');
    assert.equal(sup.exitCode, null, '更新期间外壳进程不应退出');

    // 外壳退出后内层应随 IPC 断开一起退出
    sup.kill();
    await wait(600);
    const afterKill = await getHealth(port, token);
    assert.equal(afterKill, null, '外壳退出后内层不应残留监听');
  } finally {
    try {
      sup.kill();
    } catch {
      // ignore
    }
  }
});

test('桥接外壳 --stdio：客户端 MCP 走 stdin/stdout 透传，关闭 stdin 后一起退出', async () => {
  const dir = makeInstallDir('sup-stdio');
  const port = await freePort();
  const token = 'tok-sup-stdio';
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      id: 'sup2',
      name: 'Sup2',
      agent: 'generic',
      host: '127.0.0.1',
      port,
      token,
      skillsDir: path.join(dir, 'skills'),
      roots: [dir],
      cwd: dir,
      allowExec: false,
      tsnetMobile: { enabled: false },
    }),
  );
  const sup = spawn(
    process.execPath,
    [path.join(dir, 'bridge-supervisor.mjs'), '--config', 'config.json', '--stdio'],
    { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  try {
    const line = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`stdio 无响应: ${buf.slice(0, 300)}`)), 6000);
      sup.stdout.on('data', (d) => {
        buf += String(d);
        const lines = buf.split('\n').filter(Boolean);
        for (const l of lines) {
          try {
            const obj = JSON.parse(l);
            if (obj.id === 1) {
              clearTimeout(timer);
              resolve(obj);
              return;
            }
          } catch {
            // 继续等完整行
          }
        }
      });
      sup.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`外壳提前退出 code=${code}`));
      });
      sup.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`,
      );
    });
    assert.match(line.result?.serverInfo?.name || '', /bridge/);
    assert.equal(line.result?.serverInfo?.version, REPO_VERSION);

    const exited = new Promise((resolve) => sup.once('exit', (code) => resolve(code)));
    sup.stdin.end();
    const code = await Promise.race([exited, wait(4000).then(() => 'timeout')]);
    assert.equal(code, 0, '关闭客户端 stdin 后外壳应正常退出');
  } finally {
    try {
      sup.kill();
    } catch {
      // ignore
    }
  }
});
