import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('当前手技能注入：只列该手已收到（done）的技能，同名取最新；未送达/别家不列', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().upstream.baseUrl = '';
  const identity = await import('../src/identity.js');
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  await identity.writeDoc('AGENTS.md', '# AGENTS\n规则', 'replace');
  await fs.writeFile(
    path.join(dataDir, 'skill-deliveries.json'),
    JSON.stringify({
      version: 1,
      deliveries: [
        { id: 'd2', skill: '讲解HTML', descriptionZh: '旧版', end: 'operit', status: 'done', installedDir: '/data/operit/skills/old/讲解HTML' },
        { id: 'd1', skill: '讲解HTML', descriptionZh: '双档 HTML 讲解', end: 'operit', status: 'done', installedDir: '/data/operit/skills/讲解HTML' },
        { id: 'd3', skill: '未送达技能', end: 'operit', status: 'failed', installedDir: '/x' },
        { id: 'd4', skill: '别家技能', end: 'hermes', status: 'done', installedDir: 'C:/hermes/skills/x' },
      ],
    }),
  );

  const { buildSystemParts } = await import('../src/context.js');
  const joined = async (endId) =>
    (await buildSystemParts({ latestUserContent: '你好', endId }))
      .map((p) => p.content)
      .join('\n');

  const operit = await joined('operit');
  assert.ok(operit.includes('已收到 Skill 书架传送的技能'));
  assert.ok(operit.includes('讲解HTML'));
  assert.ok(operit.includes('/data/operit/skills/讲解HTML'), '同名技能取最新安装目录');
  assert.ok(!operit.includes('/data/operit/skills/old/讲解HTML'));
  assert.ok(!operit.includes('未送达技能'));
  assert.ok(!operit.includes('别家技能'));

  const hermes = await joined('hermes');
  assert.ok(hermes.includes('别家技能'));
  assert.ok(!hermes.includes('讲解HTML'));

  const dsh = await joined('dsh-go');
  assert.ok(dsh.includes('还没有收到任何 Skill 书架传送的技能'));
});
