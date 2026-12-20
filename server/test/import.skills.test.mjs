import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';
import { makeOpenclawWorkspace } from './migrationFixtures.mjs';

const dataDir = useTempData();

test('describe：frontmatter 引号/块/description_zh 解析与中文兜底', async () => {
  const { parseSkillMd, resolveChineseDescriptions } = await import('../src/skills/describe.js');
  const folded = parseSkillMd('---\nname: "甲"\ndescription: >\n  第一行描述\n  第二行描述\ndescription_zh: 中文小标题\n---\n# body\n');
  assert.equal(folded.fields.name, '甲');
  assert.equal(folded.fields.description, '第一行描述 第二行描述');
  assert.equal(folded.fields.description_zh, '中文小标题');
  assert.match(folded.body, /# body/);

  const literal = parseSkillMd('---\nname: b\ndescription: |\n  line1\n  line2\n---\n');
  assert.equal(literal.fields.description, 'line1\nline2');

  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().upstream.baseUrl = '';
  const got = await resolveChineseDescriptions([
    { key: 'a', description: 'English only description.' },
    { key: 'b', description: '自带中文描述' },
    { key: 'c', description: 'ignored', descriptionZh: '字段里的中文' },
  ]);
  assert.equal(got.get('a').zh, 'English only description.');
  assert.equal(got.get('a').translated, false);
  assert.equal(got.get('b').zh, '自带中文描述');
  assert.equal(got.get('c').zh, '字段里的中文');
});

test('scanSourceSkills：按 OpenClaw 启用清单解析（目录名/frontmatter name 都能对上）', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-skill-scan-'));
  const state = path.join(home, '.openclaw');
  const ws = path.join(home, 'work');
  await fs.mkdir(path.join(ws, 'memory'), { recursive: true });
  await fs.writeFile(path.join(ws, 'SOUL.md'), '# 人格\n');
  await fs.mkdir(path.join(state, 'skills', 'folder-b'), { recursive: true });
  await fs.writeFile(
    path.join(state, 'skills', 'folder-b', 'SKILL.md'),
    '---\nname: 乙技能\ndescription: 乙技能的中文说明\n---\n',
  );
  await fs.mkdir(path.join(state, 'skills', 'nuwa-skill'), { recursive: true });
  await fs.writeFile(
    path.join(state, 'skills', 'nuwa-skill', 'SKILL.md'),
    '---\nname: 女娲\ndescription: |\n  造人技能\n  第二行\ndescription_zh: 蒸馏人物思维框架\n---\n',
  );
  await fs.mkdir(path.join(state, 'skills', 'not-enabled'), { recursive: true });
  await fs.writeFile(path.join(state, 'skills', 'not-enabled', 'SKILL.md'), '---\nname: 没启用\ndescription: 中文\n---\n');
  await fs.mkdir(path.join(state, 'plugin-skills', 'plug'), { recursive: true });
  await fs.writeFile(path.join(state, 'plugin-skills', 'plug', 'SKILL.md'), '---\nname: 插件技能\ndescription: 中文\n---\n');
  await fs.writeFile(
    path.join(state, 'openclaw.json'),
    JSON.stringify({
      agents: {
        entries: {
          main: { workspace: ws, skills: ['乙技能', '女娲', '不存在的技能'] },
        },
      },
    }),
  );

  const prev = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = state;
  try {
    await loadTempConfig(dataDir);
    const { getConfig } = await import('../src/config.js');
    getConfig().upstream.baseUrl = '';
    const { scanSourceSkills } = await import('../src/consciousness/import/skills.js');
    const out = await scanSourceSkills({ root: ws, agent: 'main' });
    const names = out.skills.map((s) => s.displayName).sort();
    assert.deepEqual(names, ['乙技能', '女娲'].sort());
    assert.deepEqual(out.unresolved, ['不存在的技能']);
    const nuwa = out.skills.find((s) => s.displayName === '女娲');
    assert.equal(nuwa.folder, '女娲');
    assert.equal(nuwa.descriptionZh, '蒸馏人物思维框架');
    assert.ok(!out.skills.some((s) => s.displayName === '没启用'));
    assert.ok(!out.skills.some((s) => s.displayName === '插件技能'));

    const planMod = await import('../src/consciousness/import/plan.js');
    const plan = await planMod.buildPlan({ app: 'openclaw', root: ws, agent: 'main' });
    const skillItems = plan.items.filter((i) => i.group === 'skills');
    assert.equal(skillItems.length, 2);
    assert.equal(plan.stats.skills, 2);
    assert.ok(plan.items.some((i) => i.group === 'stays' && i.what.includes('找不到文件夹的启用技能（1）')));
    assert.equal(planMod.validatePlan(plan).ok, true);
  } finally {
    if (prev === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = prev;
  }
});

test('scanSourceSkills：agent 专用技能识别（插件/宿主命令/配置/内置工具）与通用技能区分', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().upstream.baseUrl = '';
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-skill-agent-'));
  const state = path.join(home, '.openclaw');
  const ws = path.join(home, 'work');
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(path.join(ws, 'SOUL.md'), '# 人格\n');
  const writeSkill = async (dir, md) => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), md);
  };
  await writeSkill(
    path.join(state, 'skills', 'host-cli-skill'),
    '---\nname: 宿主命令技能\ndescription: 中文说明\n---\n用 openclaw gateway call 重启通道，改 openclaw.json。\n',
  );
  await writeSkill(
    path.join(state, 'skills', 'host-tool-skill'),
    '---\nname: 工具绑定技能\ndescription: 中文说明\n---\n先调 wiki_status 再 wiki_search 查询资料。\n',
  );
  await writeSkill(
    path.join(state, 'skills', 'generic-skill'),
    '---\nname: 通用技能\ndescription: 通用技能，可用于 OpenClaw、Trae 等各种宿主\n---\n把一段话变成大写。\n',
  );
  await writeSkill(
    path.join(state, 'plugin-skills', 'plug-skill'),
    '---\nname: 插件技能\ndescription: 中文说明\n---\n# 插件技能\n通用内容。\n',
  );
  await writeSkill(path.join(ws, 'skills', 'ws-skill'), '---\nname: 工作区技能\ndescription: 中文说明\n---\n写周报。\n');
  await fs.writeFile(
    path.join(state, 'openclaw.json'),
    JSON.stringify({ agents: { entries: { main: { workspace: ws } } } }),
  );

  const prev = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = state;
  try {
    const { scanSourceSkills } = await import('../src/consciousness/import/skills.js');
    const out = await scanSourceSkills({ root: ws, agent: 'main' });
    const byName = Object.fromEntries(out.skills.map((s) => [s.displayName, s]));
    assert.equal(byName['宿主命令技能'].agentOnly, true);
    assert.match(byName['宿主命令技能'].agentOnlyReason, /OpenClaw 命令|OpenClaw 配置/);
    assert.equal(byName['工具绑定技能'].agentOnly, true);
    assert.match(byName['工具绑定技能'].agentOnlyReason, /wiki_\*|OpenClaw 内置工具/);
    assert.equal(byName['插件技能'].agentOnly, true);
    assert.match(byName['插件技能'].agentOnlyReason, /OpenClaw 插件/);
    assert.equal(byName['通用技能'].agentOnly, false, '说明文字泛提 OpenClaw 不算专用');
    assert.equal(byName['工作区技能'].agentOnly, false);

    const planMod = await import('../src/consciousness/import/plan.js');
    const plan = await planMod.buildPlan({ app: 'openclaw', root: ws, agent: 'main' });
    const skillItems = plan.items.filter((i) => i.group === 'skills');
    const hostItem = skillItems.find((i) => i.skill.displayName === '宿主命令技能');
    assert.equal(hostItem.skill.agentOnly, true);
    assert.match(hostItem.why, /agent 专用（默认不勾选）/);
    const genericItem = skillItems.find((i) => i.skill.displayName === '通用技能');
    assert.equal(genericItem.skill.agentOnly, false);
    assert.ok(!genericItem.why.includes('agent 专用'));
    assert.equal(planMod.validatePlan(plan).ok, true);
  } finally {
    if (prev === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = prev;
  }
});

test('applyPlan：技能整份进书架（跳敏感与垃圾）、冲突检测、强制覆盖与回滚', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-skill-apply-'));
  const ws = await makeOpenclawWorkspace(home);
  const planMod = await import('../src/consciousness/import/plan.js');
  const applyMod = await import('../src/consciousness/import/apply.js');
  const store = await import('../src/consciousness/store.js');
  const { readShelfMeta, resolveShelfSkillZip, readShelfSkillFile, shelfSkillEntries } = await import('../src/skills/shelf.js');
  const { buildZip } = await import('../src/skills/zip.js');

  const plan = await planMod.buildPlan({ app: 'openclaw', root: ws, agent: 'main' });
  const { planId } = await planMod.savePlan(plan);
  const skillItem = plan.items.find((i) => i.group === 'skills');
  assert.ok(skillItem);
  const skillName = skillItem.skill.name;
  const shelfZip = resolveShelfSkillZip(skillName);
  assert.ok(shelfZip && shelfZip.endsWith('.zip'));

  // 1) 只勾技能导入：书架里应是一个 zip 包
  const out = await applyMod.applyPlan({ planId, ids: [skillItem.id] });
  assert.equal(out.ok, true);
  assert.equal(out.applied.length, 1);
  assert.equal(out.applied[0].kind, 'skill');
  assert.equal(out.applied[0].files, 3);
  assert.equal(out.applied[0].skipped, 2, '跳过 .env 与 node_modules');
  assert.ok(await fs.stat(shelfZip).then((st) => st.isFile()));
  assert.ok((await readShelfSkillFile(skillName, 'SKILL.md')).length > 0);
  const asset = await readShelfSkillFile(skillName, 'asset.bin');
  assert.deepEqual([...asset], [0, 1, 2, 255, 254], '二进制素材原样保留');
  const entries = await shelfSkillEntries(skillName);
  assert.deepEqual(entries.map((e) => e.path).sort(), ['SKILL.md', 'asset.bin', 'scripts/run.js']);

  const meta = await readShelfMeta();
  assert.equal(meta.skills['演示技能'].descriptionZh, '演示用技能：把一段话变成大写，并演示技能迁移');
  const ledger = JSON.parse(await fs.readFile(path.join(dataDir, 'migrate', 'applied.json'), 'utf8'));
  assert.ok(ledger.entries.some((e) => e.kind === 'skill' && e.path.endsWith('10-素材/技能书架/演示技能.zip')));

  // 2) 回滚：新写入的技能 zip 应被移除，书架元数据一并清掉
  const rb = await applyMod.rollback(planId);
  assert.equal(rb.removed, 1);
  assert.equal(await fs.stat(shelfZip).catch(() => null), null, '回滚后技能 zip 应移除');
  const metaAfter = await readShelfMeta();
  assert.equal(metaAfter.skills['演示技能'], undefined);

  // 3) 再导入一次（正常），然后手改书架 zip 内容 → 重跑应为冲突
  const again = await applyMod.applyPlan({ planId, ids: [skillItem.id] });
  assert.equal(again.applied.length, 1);
  await fs.writeFile(shelfZip, buildZip([{ name: 'SKILL.md', data: '---\nname: 演示技能\ndescription: 我手改过的\n---\n' }]));
  const conflictRun = await applyMod.applyPlan({ planId, ids: [skillItem.id] });
  assert.equal(conflictRun.applied.length, 0);
  assert.ok(conflictRun.conflicts.some((c) => c.dst === 'skills/演示技能.zip'));
  const forced = await applyMod.applyPlan({ planId, ids: [skillItem.id], force: true });
  assert.equal(forced.applied.length, 1);
  const restoredContent = await readShelfSkillFile(skillName, 'SKILL.md');
  assert.match(restoredContent.toString('utf8'), /演示用技能/);

  const skills = await (await import('../src/skills/shelf.js')).scanShelf();
  assert.equal(skills.find((s) => s.name === '演示技能')?.files, 3);
  void store;
});
