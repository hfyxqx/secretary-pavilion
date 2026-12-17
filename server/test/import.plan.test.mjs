import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { useTempData } from './helpers.mjs';
import { makeOpenclawWorkspace } from './migrationFixtures.mjs';

const dataDir = useTempData();

test('buildPlan：分组、dst 映射、stays 带原因、技能进 skill 书架组', async () => {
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

  assert.ok(!plan.items.some((i) => i.dst.includes('IDENTITY.md')), 'IDENTITY.md 不再是独立核心文档');
  const soulMerge = plan.items.find((i) => i.merge?.kind === 'soul-identity');
  assert.ok(soulMerge, 'SOUL 与 IDENTITY 应合并为一个条目');
  assert.deepEqual(soulMerge.files, ['SOUL.md', 'IDENTITY.md']);
  assert.deepEqual(soulMerge.dst, ['SOUL.md']);
  assert.equal(soulMerge.group, 'changed');
  assert.ok(soulMerge.preview?.after.includes('name: 小墨'));
  assert.ok(soulMerge.preview?.after.includes('data/consciousness'), 'workspace 路径应原地换成意识根');
  assert.ok(soulMerge.preview?.after.includes('我是小墨'), 'SOUL 里的第一人称不改（只在 AGENTS/tools 清理）');
  assert.ok(soulMerge.preview.changes.some((c) => c.ruleId === 'paths.openclaw' && c.action === 'rewrite'));
  assert.ok(!soulMerge.rules.some((r) => r.startsWith('pronoun.')));
  const agentsPreview = agentsChanged.preview;
  assert.ok(agentsPreview?.after.includes('你是助手'), 'AGENTS 的第一人称应改成第二人称');
  assert.ok(agentsPreview.after.includes('你的工作区在 data/consciousness'));
  assert.ok(agentsPreview.after.includes("You're ready. Your duty is to help; you follow your rules."));
  assert.ok(agentsPreview.after.includes('你自己决定，但你要先问铭；你不擅自操作；你保持一致；你确认。'));
  assert.ok(agentsPreview.after.includes('自我纠偏；自我介绍要简短；我行我素不可取。'));
  assert.ok(agentsPreview.after.includes('`I am my own`') && agentsPreview.after.includes('I/O 不换算'));
  assert.ok(!/我是助手|我的工作区|我自己决定|I'm ready/.test(agentsPreview.after));
  assert.ok(agentsChanged.rules.some((r) => r.startsWith('pronoun.')));
  const notesItem = plan.items.find((i) => i.to === 'tools.md');
  assert.ok(notesItem, '核心文档命中的路径/环境规则应生成 tools.md 条目');
  assert.equal(notesItem.group, 'changed');
  assert.equal(notesItem.section?.mode, 'notes');
  assert.ok(notesItem.section.title.includes('设备'));
  assert.deepEqual(notesItem.files, ['AGENTS.md'], '只有 AGENTS.md 的非意识根路径行进 tools.md');
  assert.ok(notesItem.preview.changes.some((c) => c.action === 'note' && c.ruleId === 'paths.host'));
  assert.ok(notesItem.preview.changes.some((c) => c.action === 'note' && c.ruleId === 'cmd.host'));
  assert.ok(notesItem.preview.changes.some((c) => c.action === 'rewrite' && c.ruleId === 'pronoun.zh.single'));
  assert.ok(notesItem.preview.after.includes('你的技能目录：C:\\Users\\me\\.openclaw\\skills\\demo'), 'tools.md 保留原路径且清理第一人称');
  assert.ok(!notesItem.preview.after.includes('我的技能目录'));
  assert.ok(!notesItem.preview.after.includes('data/consciousness'), 'tools.md 不混入改写后的路径');
  assert.ok(notesItem.preview.after.includes('设备'));

  const daily = plan.items.find((i) => i.files.some((f) => f.includes('memory/2026-12-01.md')));
  assert.ok(daily && daily.dst.includes('memory/2026-12-01.md'));
  assert.equal(daily.group, 'comes', '每日记忆里的非意识根 .openclaw 路径不改写、第一人称不改写');
  const memChanged = plan.items.find((i) => i.group === 'changed' && i.files.includes('memory/2026-12-02.md'));
  assert.ok(memChanged && memChanged.rules.includes('paths.openclaw'), '每日记忆里的旧 workspace 路径应改写');
  assert.ok(memChanged.preview?.after.includes('明天我整理项目'), '每日记忆第一人称不改');
  assert.ok(memChanged.preview?.after.includes('data/consciousness\\memory'));

  assert.ok(plan.items.every((i) => i.why && i.why.length > 0), '每条必须有 why');
  assert.ok(plan.items.every((i) => ['comes', 'changed', 'stays', 'skills'].includes(i.group)));

  const skillItem = plan.items.find((i) => i.group === 'skills');
  assert.ok(skillItem, '工作区里的技能应进 skills 组');
  assert.equal(skillItem.what, '技能：演示技能');
  assert.equal(skillItem.to, 'skill 书架');
  assert.equal(skillItem.skill.name, '演示技能');
  assert.match(skillItem.why, /演示用技能/);
  assert.deepEqual(skillItem.files, []);
  assert.equal(skillItem.skill.files, 3, 'SKILL.md + scripts/run.js + asset.bin（不含 .env 与 node_modules）');

  const staysText = plan.items.filter((i) => i.group === 'stays').map((i) => i.what).join('|');
  assert.ok(/拒读|密钥|凭据/.test(staysText), '拒读文件应留在 stays');
  for (const item of plan.items) {
    if (item.group === 'skills') continue;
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

test('buildPlan：只有 IDENTITY.md 的工作区把身份内容写入 SOUL.md', async () => {
  const { loadConfig } = await import('../src/config.js');
  await loadConfig();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-plan-id-'));
  await fs.writeFile(path.join(dir, 'IDENTITY.md'), '# 身份\n\n- Name: 小墨\n');
  const planMod = await import('../src/consciousness/import/plan.js');
  const plan = await planMod.buildPlan({ app: 'openclaw', root: dir, agent: 'main' });
  const item = plan.items.find((i) => i.merge?.kind === 'soul-identity');
  assert.ok(item);
  assert.deepEqual(item.dst, ['SOUL.md']);
  assert.deepEqual(item.files, ['IDENTITY.md']);
  assert.equal(item.group, 'comes');
  assert.ok(!plan.items.some((i) => i.dst.includes('IDENTITY.md')));
  assert.equal(planMod.validatePlan(plan).ok, true);
});

test('buildPlan：AGENTS 命中大量第一人称规则时 why 仍不超 240 字', async () => {
  const { loadConfig } = await import('../src/config.js');
  await loadConfig();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-plan-pron-'));
  await fs.writeFile(
    path.join(dir, 'AGENTS.md'),
    [
      '# 准则',
      '- 我是助手，我们保持一致，本人确认。',
      "- I'm sure. I've checked. I'll go. I'd agree. I am here.",
      '- Me, My, Mine, Myself, We, Us, Our, Ours, Ourselves.',
      '- me, my, mine, myself, we, us, our, ours, ourselves.',
    ].join('\n'),
  );
  const planMod = await import('../src/consciousness/import/plan.js');
  const plan = await planMod.buildPlan({ app: 'openclaw', root: dir, agent: 'main', includeSkills: false });
  const item = plan.items.find((i) => i.files?.includes('AGENTS.md') && !i.section);
  assert.ok(item);
  assert.ok(item.rules.some((r) => r.startsWith('pronoun.')));
  assert.ok(item.why.length <= 240, `why 超长: ${item.why.length}`);
  assert.ok(item.why.includes('第一人称代词改写'));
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

  const withSkill = structuredClone(good);
  withSkill.items.push({
    id: 'K-1',
    group: 'skills',
    what: '技能：演示',
    why: '中文描述',
    files: [],
    dst: [],
    skill: { name: '演示', srcDir: 'C:/x/skills/demo' },
  });
  assert.equal(validatePlan(withSkill).ok, true);

  const noSkillObj = structuredClone(withSkill);
  delete noSkillObj.items[1].skill;
  assert.equal(validatePlan(noSkillObj).ok, false);

  const badSkillName = structuredClone(withSkill);
  badSkillName.items[1].skill.name = '../逃逸';
  assert.equal(validatePlan(badSkillName).ok, false);

  // 技能条目不受普通 40 条上限约束
  const manySkills = {
    source: good.source,
    items: Array.from({ length: 45 }, (_, n) => ({
      id: `K-${n}`,
      group: 'skills',
      what: '技能：批量',
      why: '中文描述',
      files: [],
      dst: [],
      skill: { name: `技能${n}`, srcDir: `C:/x/skills/s${n}` },
    })),
  };
  assert.equal(validatePlan(manySkills).ok, true);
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
