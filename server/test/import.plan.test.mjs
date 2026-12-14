import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { useTempData } from './helpers.mjs';
import { makeOpenclawWorkspace } from './migrationFixtures.mjs';

const dataDir = useTempData();

test('buildPlan：三组分类、dst 映射、stays 带原因、技能/骨架不写入', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-plan-'));
  const ws = await makeOpenclawWorkspace(home);
  const { loadConfig } = await import('../src/config.js');
  await loadConfig();
  const planMod = await import('../src/consciousness/import/plan.js');
  const plan = await planMod.buildPlan({ app: 'openclaw', root: ws, agent: 'main' });

  assert.equal(plan.source.app, 'openclaw');
  const groups = new Set(plan.items.map((i) => i.group));
  assert.ok(groups.has('comes') && groups.has('stays'));

  const core = plan.items.find((i) => i.group === 'comes' && i.files.some((f) => f.endsWith('USER.md')));
  assert.ok(core, '未命中规则的核心文档应留在 comes');
  assert.ok(core.dst.includes('USER.md'));

  const soulChanged = plan.items.find((i) => i.group === 'changed' && i.files.includes('SOUL.md'));
  assert.ok(soulChanged, '含旧路径的 SOUL.md 应拆进 changed');
  assert.ok(soulChanged.rules.includes('paths.openclaw'));
  const agentsChanged = plan.items.find((i) => i.group === 'changed' && i.files.includes('AGENTS.md'));
  assert.ok(agentsChanged, '含宿主命令的 AGENTS.md 应拆进 changed');
  assert.ok(agentsChanged.rules.includes('cmd.host'));

  const daily = plan.items.find((i) => i.files.some((f) => f.includes('memory/2026-12-01.md')));
  assert.ok(daily && daily.dst.includes('memory/2026-12-01.md'));

  assert.ok(plan.items.every((i) => i.why && i.why.length > 0), '每条必须有 why');
  assert.ok(plan.items.every((i) => ['comes', 'changed', 'stays'].includes(i.group)));

  const staysText = plan.items.filter((i) => i.group === 'stays').map((i) => i.what).join('|');
  assert.ok(/技能|skills/.test(staysText), '技能应留在 stays（无运行时消费者）');
  assert.ok(/拒读|密钥|凭据/.test(staysText), '拒读文件应留在 stays');
  for (const item of plan.items) {
    for (const d of item.dst) {
      assert.ok(!d.startsWith('skills/') && !['mcp.json', 'channels.json', 'cron/jobs.json'].includes(d));
    }
  }
  assert.equal(planMod.validatePlan(plan).ok, true);
});

test('buildPlan：空目录（无核心文档）时明示"不是人格工作区"', async () => {
  const { loadConfig } = await import('../src/config.js');
  await loadConfig();
  const bare = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-plan-bare-'));
  const planMod = await import('../src/consciousness/import/plan.js');
  const plan = await planMod.buildPlan({ app: 'openclaw', root: bare, agent: 'main' });
  assert.ok(plan.items.some((i) => i.group === 'stays' && /不是人格工作区/.test(i.what)));
  assert.equal(planMod.validatePlan(plan).ok, true);
});

test('validatePlan：why 缺失/超 40 条/坏 group/越界 dst 全部拒绝', async () => {
  const { validatePlan } = await import('../src/consciousness/import/plan.js');
  const good = { source: { app: 'openclaw', root: 'C:/x' }, items: [{ id: 'C-1', group: 'comes', what: 'a', why: 'b', files: ['SOUL.md'], dst: ['SOUL.md'] }] };
  assert.equal(validatePlan(good).ok, true);

  const noWhy = structuredClone(good);
  noWhy.items[0].why = '  ';
  assert.equal(validatePlan(noWhy).ok, false);

  const badGroup = structuredClone(good);
  badGroup.items[0].group = 'keep';
  assert.equal(validatePlan(badGroup).ok, false);

  const many = structuredClone(good);
  many.items = Array.from({ length: 41 }, (_, n) => ({ ...good.items[0], id: `C-${n}` }));
  assert.equal(validatePlan(many).ok, false);

  const badDst = structuredClone(good);
  badDst.items[0].dst = ['../escape.md'];
  assert.equal(validatePlan(badDst).ok, false);
});

test('savePlan/loadPlan：落盘可回读，planId 防伪', async () => {
  const { savePlan, loadPlan, validatePlan } = await import('../src/consciousness/import/plan.js');
  const plan = {
    source: { app: 'packed', root: 'C:/x', agent: 'a' },
    generatedAt: new Date().toISOString(),
    items: [{ id: 'C-1', group: 'comes', what: 'w', why: 'y', files: [], dst: [] }],
    budget: [],
    truncated: [],
    stats: { comes: 1, changed: 0, stays: 0 },
  };
  const { planId, file } = await savePlan(plan);
  assert.match(planId, /^[0-9A-Za-z-]+$/);
  const back = await loadPlan(planId);
  assert.equal(back.items.length, 1);
  await assert.rejects(loadPlan('../../etc/passwd'));
  assert.ok(file.includes('plan.json'));
  assert.equal(validatePlan(back).ok, true);
});
