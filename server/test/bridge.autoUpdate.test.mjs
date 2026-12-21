import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const REPO_BRIDGE_PATH = path.resolve(import.meta.dirname, '../../bridge/bridge.mjs');
const REPO_BRIDGE = fs.readFileSync(REPO_BRIDGE_PATH, 'utf8');
const REPO_VERSION = /const VERSION = '([^']+)'/.exec(REPO_BRIDGE)?.[1] || '';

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
      signal: AbortSignal.timeout(1200),
    });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

test('连上后自动检测最新版本并热更新端侧桥接部件', async () => {
  const cfg = await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const dir = path.join(dataDir, 'auto-update-old');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'bridge.mjs'),
    REPO_BRIDGE.replace(`const VERSION = '${REPO_VERSION}'`, "const VERSION = '1.0.0'"),
  );
  fs.copyFileSync(
    path.resolve(import.meta.dirname, '../../bridge/bridge-supervisor.mjs'),
    path.join(dir, 'bridge-supervisor.mjs'),
  );
  const port = await freePort();
  const token = 'tok-auto-update';
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      id: 'oldphone',
      name: 'OldPhone',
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
  const mcpMod = await import('../src/mcpHands.js');
  try {
    let h = null;
    for (let i = 0; i < 80; i += 1) {
      h = await getHealth(port, token);
      if (h?.ok) break;
      await wait(100);
    }
    assert.equal(h?.version, '1.0.0', '旧版本内层应先启动');

    cfg.mcpHands = [
      {
        id: 'oldphone',
        name: 'OldPhone',
        url: `http://127.0.0.1:${port}/mcp`,
        token,
        enabled: true,
        autoRemote: false,
      },
    ];
    mcpMod.stopMcpHs();
    await mcpMod.refreshMcpHs();
    let st = null;
    for (let i = 0; i < 100; i += 1) {
      st = mcpMod.getMcpHandsStatus().find((x) => x.id === 'oldphone');
      if (st?.bridgeVersion === REPO_VERSION && st?.autoUpdateState === 'updated') break;
      await wait(120);
    }
    assert.equal(st?.bridgeVersion, REPO_VERSION, '连上后应自动更新到仓库最新版本');
    assert.equal(st?.autoUpdateState, 'updated');
    assert.equal(sup.exitCode, null, '自动热更新不应让外壳退出');
  } finally {
    mcpMod.stopMcpHs();
    try {
      sup.kill();
    } catch {
      // ignore
    }
    await wait(500);
    (await import('../src/config.js')).getConfig().mcpHands = [];
  }
});
