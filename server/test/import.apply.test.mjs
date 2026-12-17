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

test('applyPlan：全部导入写 core/daily/projects + skill 书架，不碰三骨架', async () => {
  const { planId } = await setup();
  const applyMod = await import('../src/consciousness/import/apply.js');
  const store = await import('../src/consciousness/store.js');
  const identity = await import('../src/identity.js');
  await fs.rm(store.consciousnessRoot(), { recursive: true, force: true });
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const out = await applyMod.applyPlan({ planId, ids: 'all' });
  assert.equal(out.ok, true);
  const core = new Set(['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md']);
  for (const a of out.applied) {
    if (a.kind === 'skill') {
      assert.ok(a.dst.startsWith('skills/'));
      continue;
    }
    if (a.kind === 'tools-section') {
      assert.equal(a.dst, 'tools.md');
      continue;
    }
    const rel = a.dst.replace(/\\/g, '/');
    assert.ok(core.has(rel) || rel.startsWith('memory/') || rel.startsWith('projects/'), `越界写入: ${rel}`);
  }
  const rootDir = store.consciousnessRoot();
  assert.equal(await fs.stat(path.join(rootDir, 'IDENTITY.md')).catch(() => null), null, '不再生成 IDENTITY.md');
  const soul = await identity.readDoc('SOUL.md');
  assert.match(soul, /name: 小墨/, '身份内容应并入 SOUL.md');
  assert.match(soul, /我是小墨/, 'SOUL 里的第一人称保持原样');
  assert.match(soul, /data\/consciousness/, '旧 workspace 路径应改成意识根');
  assert.ok(!/openclaw/i.test(soul), 'SOUL.md 不应残留旧路径');
  const agentsText = await fs.readFile(path.join(rootDir, 'AGENTS.md'), 'utf8');
  assert.match(agentsText, /你是助手/);
  assert.match(agentsText, /你的工作区在 data\/consciousness/);
  assert.match(agentsText, /你自己决定，但你要先问铭；你不擅自操作；你保持一致；你确认。/);
  assert.match(agentsText, /自我纠偏；自我介绍要简短；我行我素不可取。/);
  assert.match(agentsText, /`I am my own`/);
  assert.match(agentsText, /I\/O 不换算/);
  assert.match(agentsText, /You're ready\. Your duty is to help; you follow your rules\./);
  assert.ok(!/我是助手|我的工作区|我自己决定|I'm ready/.test(agentsText), 'AGENTS.md 不应残留第一人称');
  const tools = await identity.readDoc('tools.md');
  assert.match(tools, /工具路径与环境规则/);
  assert.match(tools, /设备/);
  assert.match(tools, /源目录/);
  assert.match(tools, /AGENTS\.md/);
  assert.match(tools, /你的技能目录：C:\\Users\\me\\.openclaw\\skills\\demo/, 'tools.md 保留原路径且清理第一人称');
  assert.ok(!tools.includes('我的技能目录'));
  assert.ok(!tools.includes('data/consciousness\\skills'), 'tools.md 不得混入被改写的路径');
  const memKeep = await fs.readFile(path.join(rootDir, 'memory', '2026-12-01.md'), 'utf8');
  assert.match(memKeep, /今天我学了向量检索/, '每日记忆第一人称不改');
  assert.match(memKeep, /C:\\Users\\me\\.openclaw\\skills\\demo/, '每日记忆里的非意识根路径保持原样');
  const memRewritten = await fs.readFile(path.join(rootDir, 'memory', '2026-12-02.md'), 'utf8');
  assert.match(memRewritten, /明天我整理项目/, '每日记忆第一人称不改');
  assert.match(memRewritten, /data\/consciousness\\memory/, '每日记忆里的旧 workspace 路径应改写');
  assert.ok(!memRewritten.includes('.openclaw\\workspace'));
  const jobs = await fs.readFile(path.join(rootDir, 'cron', 'jobs.json'), 'utf8');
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
