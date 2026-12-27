import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();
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

test('安装引导预先挂接：桥接稍后启动会自动连上，无需再点完成', async () => {
  const cfg = await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const store = await import('../src/store.js');
  const tokens = await import('../src/agentTokens.js');
  await store.registerEnd('newphone', 'NewPhone');
  const rec = await tokens.ensureAgentToken({ id: 'newphone', name: 'NewPhone' });
  const port = await freePort();
  const mcpMod = await import('../src/mcpHands.js');
  const { startBridge } = await import('../../bridge/bridge.mjs');
  let bridge = null;
  try {
    mcpMod.stopMcpHs();
    const arm = await mcpMod.armHandConnection('newphone', `http://127.0.0.1:${port}/mcp`);
    assert.equal(arm.ok, true);
    let st = mcpMod.getMcpHandsStatus().find((x) => x.id === 'newphone');
    assert.equal(st?.status === 'connected', false, '桥接还没启动时不应假装已连上');

    // 模拟 agent 装好桥接并启动
    const root = path.join(dataDir, 'newphone-root');
    fs.mkdirSync(root, { recursive: true });
    bridge = await startBridge({
      id: 'newphone',
      name: 'NewPhone',
      agent: 'generic',
      host: '127.0.0.1',
      port,
      token: rec.token,
      skillsDir: path.join(root, 'skills'),
      roots: [root],
      tsnetMobile: { enabled: false },
    });
    for (let i = 0; i < 80; i += 1) {
      st = mcpMod.getMcpHandsStatus().find((x) => x.id === 'newphone');
      if (st?.status === 'connected') break;
      await wait(120);
    }
    assert.equal(st?.status, 'connected', '桥接启动后应被后台轮询自动连上');
    assert.equal(st?.bridgeVersion, '1.3.4');
  } finally {
    mcpMod.stopMcpHs();
    if (bridge) {
      bridge.tsnetMobile?.stop?.();
      await new Promise((resolve) => bridge.server.close(resolve));
    }
    (await import('../src/config.js')).getConfig().mcpHands = [];
  }
});
