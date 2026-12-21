import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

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

test('桥接连上/刷新时立即探测环境：不等 60 秒定时器就有 platformKey 与 custom 适配器', async () => {
  const cfg = await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  const { startBridge } = await import('../../bridge/bridge.mjs');
  const phoneRoot = path.join(dataDir, 'phone-root');
  fs.mkdirSync(phoneRoot, { recursive: true });
  const bridge = await startBridge({
    id: 'phone',
    name: 'Phone',
    agent: 'operit',
    host: '127.0.0.1',
    port: await freePort(),
    token: 'bridge-probe',
    skillsDir: path.join(dataDir, 'phone-skills'),
    roots: [phoneRoot],
    connection: { adapter: 'custom', command: 'node rewrite-model-config.mjs' },
  });
  const mcpUrl = `http://127.0.0.1:${bridge.port}/mcp`;
  const mcpMod = await import('../src/mcpHands.js');
  try {
    cfg.mcpHands = [{ id: 'phone', name: 'Phone', url: mcpUrl, token: 'bridge-probe' }];

    mcpMod.stopMcpHs();
    const refreshed = await mcpMod.refreshMcpHs();
    assert.equal(refreshed[0].status, 'connected', JSON.stringify(refreshed));
    assert.ok(refreshed[0].probe?.platformKey, `刷新后应立即有平台探测结果: ${JSON.stringify(refreshed[0].probe)}`);
    assert.equal(refreshed[0].probe?.recommendedAdapter, 'custom', '应识别 agent 自适配的 custom 适配器');

    mcpMod.stopMcpHs();
    const inited = await mcpMod.initMcpHs();
    assert.equal(inited[0].status, 'connected', JSON.stringify(inited));
    assert.ok(inited[0].probe?.platformKey, `连上后应立即有平台探测结果: ${JSON.stringify(inited[0].probe)}`);
    assert.equal(inited[0].probe?.recommendedAdapter, 'custom');
  } finally {
    mcpMod.stopMcpHs();
    await new Promise((resolve) => bridge.server.close(resolve));
    cfg.mcpHands = [];
  }
});
