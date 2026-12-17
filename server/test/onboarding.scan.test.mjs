import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('onboarding：扫描 Hermes/编码客户端偏好 → 计划预览（含改写/脱敏）→ 导入 tools.md 分节与技能', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().upstream.baseUrl = '';
  getConfig().consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-onboard-'));
  // Hermes 默认 profile：SOUL + memories/USER.md（含改写字样与疑似密钥行）+ 技能
  const herm = path.join(home, '.hermes');
  await fs.mkdir(path.join(herm, 'memories'), { recursive: true });
  await fs.mkdir(path.join(herm, 'skills', 'demo-skill'), { recursive: true });
  await fs.writeFile(path.join(herm, 'SOUL.md'), '# 人格\n\n我喝乌龙茶。\n');
  await fs.writeFile(path.join(herm, 'memories', 'USER.md'), '# 用户\n\n喜欢简洁。\napi_key: sk-abcdefgh12345678\n');
  await fs.writeFile(
    path.join(herm, 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: 演示技能\ndescription: 把一段话变成大写\n---\n# demo\n',
  );
  await fs.writeFile(path.join(herm, 'skills', '.bundled_manifest'), 'bundled-one:abc\n');
  await fs.mkdir(path.join(herm, 'skills', 'bundled-one'), { recursive: true });
  await fs.writeFile(path.join(herm, 'skills', 'bundled-one', 'SKILL.md'), '---\nname: bundled-one\ndescription: 内置\n---\n');

  // Claude Code 个人偏好：含 OpenClaw 旧路径（应命中规则改写）
  const claude = path.join(home, '.claude');
  await fs.mkdir(path.join(claude, 'skills', 'helper'), { recursive: true });
  await fs.writeFile(
    path.join(claude, 'CLAUDE.md'),
    '# 偏好\n\n请直接给结论。\n我的旧目录是 C:\\Users\\alice\\.openclaw\\workspace ，请记住。\napi_key: sk-secret123456789\n',
  );
  await fs.writeFile(
    path.join(claude, 'skills', 'helper', 'SKILL.md'),
    '---\nname: 小助手\ndescription: Helps with formatting\n---\n# helper\n',
  );

  const sources = await import('../src/consciousness/import/sources/index.js');
  const all = await sources.detectOnboarding({ home, env: {} });
  const hermesSrc = all.find((s) => s.id === 'hermes:default');
  const claudeSrc = all.find((s) => s.id === 'claude-code');
  assert.ok(hermesSrc, '应扫到 Hermes 默认 profile');
  assert.ok(claudeSrc, '应扫到 Claude Code 个人偏好');
  assert.equal(claudeSrc.kind, 'preference');
  const foundHermes = await sources.resolveOnboardingSource('hermes:default', { home, env: {} });
  assert.equal(foundHermes.folder, herm);

  const planMod = await import('../src/consciousness/import/plan.js');
  const applyMod = await import('../src/consciousness/import/apply.js');
  const identity = await import('../src/identity.js');

  // 1) Hermes 计划：coreMap（memories/USER.md → USER.md）与 skills（排除 bundled）
  const hPlan = await planMod.buildPlan({ source: hermesSrc, includeSkills: true });
  assert.equal(planMod.validatePlan(hPlan).ok, true);
  const core = hPlan.items.find((i) => i.group === 'comes' && i.dst.includes('USER.md'));
  assert.ok(core, 'Hermes memories/USER.md 应映射到 USER.md');
  assert.ok(core.files.includes('memories/USER.md'));
  const hSkills = hPlan.items.filter((i) => i.group === 'skills');
  assert.equal(hSkills.length, 1);
  assert.equal(hSkills[0].skill.displayName, '演示技能');
  const hSave = await planMod.savePlan(hPlan);
  const hApply = await applyMod.applyPlan({ planId: hSave.planId, ids: 'all' });
  assert.equal(hApply.ok, true);
  const soul = await identity.readDoc('SOUL.md');
  assert.match(soul, /乌龙茶/);
  const userDoc = await identity.readDoc('USER.md');
  assert.match(userDoc, /喜欢简洁/);
  assert.ok(!userDoc.includes('sk-abcdefgh12345678'), '密钥行必须脱敏');
  const shelf = await (await import('../src/skills/shelf.js')).scanShelf();
  assert.ok(shelf.some((s) => s.name === '演示技能'));

  // 2) 偏好计划：预览含规则改写与脱敏计数，apply 写入 tools.md 分节
  const pPlan = await planMod.buildPlan({ source: claudeSrc, includeSkills: false });
  assert.equal(planMod.validatePlan(pPlan).ok, true);
  const pref = pPlan.items.find((i) => i.section?.key === 'claude-code');
  assert.ok(pref);
  assert.equal(pref.group, 'changed');
  assert.ok(pref.rules.includes('paths.openclaw'));
  assert.ok(pref.rules.includes('pronoun.zh.single'), '偏好写入 tools.md 时自动清理第一人称');
  assert.ok(pref.preview.redactedLines >= 1);
  assert.ok(pref.preview.changes.some((c) => c.ruleId === 'paths.openclaw'));
  assert.ok(pref.preview.changes.some((c) => c.ruleId === 'pronoun.zh.single' && c.action === 'rewrite'));
  assert.ok(!JSON.stringify(pref.preview).includes('sk-secret123456789'), '预览不得泄露密钥原文');
  assert.match(pref.preview.after, /data\/consciousness/);
  assert.match(pref.preview.after, /你的旧目录是 data\/consciousness/);
  assert.ok(!pref.preview.after.includes('我的旧目录'));
  const pSave = await planMod.savePlan(pPlan);
  const pApply = await applyMod.applyPlan({ planId: pSave.planId, ids: [pref.id] });
  assert.equal(pApply.ok, true);
  assert.equal(pApply.applied[0].kind, 'tools-section');
  const toolsText = await identity.readDoc('tools.md');
  assert.match(toolsText, /## Claude Code/);
  assert.match(toolsText, /data\/consciousness/);
  assert.match(toolsText, /你的旧目录是 data\/consciousness/);
  assert.ok(!toolsText.includes('我的旧目录'));
  assert.ok(!toolsText.includes('sk-secret123456789'));

  // 3) 单独技能扫描计划（书架选择用）
  const sPlan = await planMod.buildPlan({ source: claudeSrc, skillsOnly: true });
  const skillItems = sPlan.items.filter((i) => i.group === 'skills');
  assert.equal(skillItems.length, 1);
  assert.equal(skillItems[0].skill.displayName, '小助手');
});
