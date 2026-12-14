import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';
import { makeOpenclawWorkspace } from './migrationFixtures.mjs';

const dataDir = useTempData();

async function setup() {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-apply-'));
  const ws = await makeOpenclawWorkspace(home);
  const planMod = await import('../src/consciousness/import/plan.js');
  const plan = await planMod.buildPlan({ app: 'openclaw', root: ws, agent: 'main' });
  const { planId } = await planMod.savePlan(plan);
  return { ws, plan, planId };
}

test('applyPlan：按勾选落盘、改写生效、备份、重跑冲突跳过', async () => {
  const { plan, planId } = await setup();
  const applyMod = await import('../src/consciousness/import/apply.js');
  const identity = await import('../src/identity.js');
  const { DATA_DIR } = await import('../src/config.js');

  const soulItem = plan.items.find((i) => i.files.includes('SOUL.md'));
  const out = await applyMod.applyPlan({ planId, ids: [soulItem.id] });
  assert.equal(out.ok, true);
  assert.ok(out.applied.some((a) => a.dst.endsWith('SOUL.md')));

  const soul = await identity.readDoc('SOUL.md');
  assert.ok(soul.includes('我是小墨'));
  assert.ok(!/openclaw/i.test(soul), '改写后不得残留 openclaw 路径');

  // 目标被用户手改后重跑应跳过（hash 不在账上）
  await identity.writeDoc('SOUL.md', '这是我手改过的内容\n', 'replace');
  const again = await applyMod.applyPlan({ planId, ids: [soulItem.id] });
  assert.ok(again.conflicts.some((c) => c.dst.endsWith('SOUL.md')));

  const ledger = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'migrate', 'applied.json'), 'utf8'));
  assert.ok(ledger.entries.length >= 1);
  assert.ok(ledger.entries.every((e) => e.path && e.sha256 && e.at && e.migrateId === planId));
});

test('applyPlan：全部导入只写 core/daily/projects，不碰三骨架', async () => {
  const { planId } = await setup();
  const applyMod = await import('../src/consciousness/import/apply.js');
  const store = await import('../src/consciousness/store.js');
  const out = await applyMod.applyPlan({ planId, ids: 'all' });
  assert.equal(out.ok, true);
  const core = new Set(['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md']);
  for (const a of out.applied) {
    const rel = a.dst.replace(/\\/g, '/');
    assert.ok(core.has(rel) || rel.startsWith('memory/') || rel.startsWith('projects/'), `越界写入: ${rel}`);
  }
  const jobs = await fs.readFile(path.join(store.consciousnessRoot(), 'cron', 'jobs.json'), 'utf8');
  assert.equal(JSON.parse(jobs).jobs.length, 0, 'cron/jobs.json 不得被写入');
});

test('rollback：还原被覆盖文件、重放后与迁移前一致', async () => {
  const { planId } = await setup();
  const applyMod = await import('../src/consciousness/import/apply.js');
  const identity = await import('../src/identity.js');
  const store = await import('../src/consciousness/store.js');

  // 重置为全新占位状态，保证本用例与前面用例互不影响
  await fs.rm(store.consciousnessRoot(), { recursive: true, force: true });
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const before = await identity.readDoc('SOUL.md');

  const applied = await applyMod.applyPlan({ planId, ids: 'all' });
  assert.equal(applied.ok, true);
  const after = await identity.readDoc('SOUL.md');
  assert.notEqual(before, after);

  const res = await applyMod.rollback(planId);
  assert.ok(res.restored >= 1);
  assert.equal(await identity.readDoc('SOUL.md'), before, 'SOUL.md 应回到迁移前');
});
