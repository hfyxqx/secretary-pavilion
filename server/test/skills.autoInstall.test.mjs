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

test('桥接连上后自动安装默认技能 讲解HTML（走 install_skill），已装过不重复', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const { shelfRoot } = await import('../src/skills/shelf.js');
  const { buildZip } = await import('../src/skills/zip.js');
  fs.mkdirSync(shelfRoot(), { recursive: true });
  fs.writeFileSync(
    path.join(shelfRoot(), '讲解HTML.zip'),
    buildZip([{ name: 'SKILL.md', data: Buffer.from('---\nname: 讲解HTML\ndescription: 讲解可视化 HTML\n---\n# 讲解HTML\n') }]),
  );

  const storeMod = await import('../src/store.js');
  storeMod.registerEnd('phone', 'Phone');

  const { startBridge } = await import('../../bridge/bridge.mjs');
  const phoneSkills = path.join(dataDir, 'phone-skills');
  const phoneRoot = path.join(dataDir, 'phone-root');
  fs.mkdirSync(phoneRoot, { recursive: true });
  const bridge = await startBridge({
    id: 'phone',
    name: 'Phone',
    agent: 'operit',
    host: '127.0.0.1',
    port: await freePort(),
    token: 'tok',
    skillsDir: phoneSkills,
    roots: [phoneRoot],
  });
  const mcpMod = await import('../src/mcpHands.js');
  const deliverMod = await import('../src/skills/deliver.js');
  try {
    mcpMod.stopMcpHs();
    cfg.mcpHands = [{ id: 'phone', name: 'Phone', url: `http://127.0.0.1:${bridge.port}/mcp`, token: 'tok' }];
    await mcpMod.initMcpHs();

    let installed = false;
    for (let i = 0; i < 50; i += 1) {
      const list = await deliverMod.listDeliveries(50);
      const rec = list.find((d) => d.skill === '讲解HTML' && d.end === 'phone' && d.status === 'done');
      if (rec && fs.existsSync(path.join(phoneSkills, '讲解HTML', 'SKILL.md'))) {
        installed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(installed, true, '桥接连上后应自动把讲解HTML装进这只手');
    assert.ok(fs.readFileSync(path.join(phoneSkills, '讲解HTML', 'SKILL.md'), 'utf8').includes('讲解HTML'));

    // 重连不应重复安装
    mcpMod.stopMcpHs();
    cfg.mcpHands = [{ id: 'phone', name: 'Phone', url: `http://127.0.0.1:${bridge.port}/mcp`, token: 'tok' }];
    await mcpMod.initMcpHs();
    await new Promise((r) => setTimeout(r, 800));
    const recs = (await deliverMod.listDeliveries(100)).filter((d) => d.skill === '讲解HTML' && d.end === 'phone');
    assert.equal(recs.length, 1, '已装过的默认技能重连时不应再建传送记录');
  } finally {
    mcpMod.stopMcpHs();
    bridge.tsnetMobile?.stop?.();
    await new Promise((r) => bridge.server.close(r));
  }
});
