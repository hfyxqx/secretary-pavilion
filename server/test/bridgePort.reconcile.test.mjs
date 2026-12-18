import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('桥接引导：已配置的手沿用现有桥接地址里的端口，不改写旧端口', async () => {
  const cfg = await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const store = await import('../src/store.js');
  await store.registerEnd('hermes', 'Hermes');
  await store.registerEnd('operit', 'Operit');

  // 模拟历史漂移：agentTokens 给 hermes 分了 8765，但它的运行地址早已固定在 8770
  // 只改内存里的配置，不落盘（CONFIG_FILE 指向真实 server/config.json）
  cfg.mcpHands = [{ id: 'hermes', name: 'Hermes', url: 'http://127.0.0.1:8770/mcp', token: 'x', enabled: true }];
  const setup = await import('../src/mcpSetup.js');
  const guide = await setup.buildGuide('hermes');
  assert.equal(guide.config.port, 8770);
  assert.ok(guide.suggestedUrl.endsWith(':8770/mcp'));
  assert.ok(guide.publicBundleUrl.includes('/v1/mcp-bridge/bundle?end=hermes&token='));
  // 第二波引导同样沿用实际端口
  const helper = await setup.buildGuide('hermes', { wave: 'helper', platform: 'linux-arm64' });
  assert.equal(helper.config.port, 8770);

  // 没有已配置地址的手仍按 agentTokens 独立分配
  const fresh = await setup.buildGuide('operit');
  assert.notEqual(fresh.config.port, 8770);
});
