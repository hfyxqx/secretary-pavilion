import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('通用扫描：未知软件名/未知目录也能靠结构与提示词特征识别', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().upstream.baseUrl = '';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-generic-'));
  const touch = (p) => fs.writeFile(p, '');
  // 未知的智能体软件：没有写进任何适配器；靠 agents/*/SOUL.md 结构识别，并带本地可执行文件作为安装证据
  await fs.mkdir(path.join(home, '.nova-agent'), { recursive: true });
  await touch(path.join(home, '.nova-agent', 'NovaAgent.exe'));
  const novaAgent = path.join(home, '.nova-agent', 'agents', 'prime');
  await fs.mkdir(path.join(novaAgent, 'skills', 'hello'), { recursive: true });
  await fs.writeFile(path.join(novaAgent, 'SOUL.md'), '# Nova Prime\n\n冷静、直接。\n');
  await fs.writeFile(path.join(novaAgent, 'IDENTITY.md'), '# 身份\n\nNova Prime\n');
  await fs.writeFile(path.join(novaAgent, 'AGENTS.md'), '# 准则\n\n先求证再动手。\n');
  await fs.writeFile(path.join(novaAgent, 'MEMORY.md'), '# 记忆\n\n- 用户喜欢简洁。\n');
  await fs.writeFile(
    path.join(novaAgent, 'skills', 'hello', 'SKILL.md'),
    '---\nname: 打招呼\ndescription: Say hello\n---\n# hello\n',
  );

  // 未知软件使用小写/非标准核心文档名，也应识别并映射到 SOUL/AGENTS/MEMORY
  const lowerAgent = path.join(home, '.lower-agent', 'agents', 'one');
  await fs.mkdir(path.join(home, '.lower-agent'), { recursive: true });
  await touch(path.join(home, '.lower-agent', 'lower-agent.exe'));
  await fs.mkdir(lowerAgent, { recursive: true });
  await fs.writeFile(path.join(lowerAgent, 'soul.md'), '# Lower One\n\n低调、准确。\n');
  await fs.writeFile(path.join(lowerAgent, 'agents.md'), '# 准则\n\n先确认再执行。\n');
  await fs.writeFile(path.join(lowerAgent, 'memory.md'), '# 记忆\n\n- 用户偏好中文。\n');

  // agents/<id>/ 下只有 AGENTS.md，名字写在 config.yaml 的未知软件
  const briefAgent = path.join(home, '.brief-agent', 'agents', 'one');
  await fs.mkdir(path.join(home, '.brief-agent'), { recursive: true });
  await touch(path.join(home, '.brief-agent', 'brief-agent.exe'));
  await fs.mkdir(briefAgent, { recursive: true });
  await fs.writeFile(path.join(briefAgent, 'AGENTS.md'), '# Brief Agent\n\n简短回答。\n');
  await fs.writeFile(path.join(briefAgent, 'config.yaml'), 'name: Brief Runner\nmodel: whatever\n');

  // 根目录本身就是智能体工作区、且用 persona.md 这种非标准名字
  const solo = path.join(home, '.solo');
  await fs.mkdir(solo, { recursive: true });
  await touch(path.join(solo, 'solo.exe'));
  await fs.writeFile(path.join(solo, 'persona.md'), '# Solo Mind\n\n独立、克制。\n');
  await fs.writeFile(path.join(solo, 'memory.md'), '# 记忆\n\n- 用户偏好中文。\n');

  // 未知的编码客户端：没有智能体定义，只有个人偏好文件
  const notesApp = path.join(home, '.weird-notes');
  await fs.mkdir(notesApp, { recursive: true });
  await touch(path.join(notesApp, 'weird-notes.exe'));
  await fs.writeFile(path.join(notesApp, 'preferences.md'), '# Preferences\n\n- 回答尽量短。\n');

  // 只有 skills/ 目录、没有提示词文件的目录不应被误当成软件（应用资源里大量这种目录）
  const skillOnly = path.join(home, '.skill-only');
  await fs.mkdir(path.join(skillOnly, 'skills', 'demo'), { recursive: true });
  await fs.writeFile(
    path.join(skillOnly, 'skills', 'demo', 'SKILL.md'),
    '---\nname: 技能盒\ndescription: A skill\n---\n# demo\n',
  );

  // 只有配置、没有任何提示词/核心文档的目录不应被识别成 agent
  const junk = path.join(home, '.not-an-agent');
  await fs.mkdir(junk, { recursive: true });
  await fs.writeFile(path.join(junk, 'config.json'), '{"theme":"dark"}\n');

  // 有提示词但完全没有安装证据：只能进残列表，不能进可导入软件
  const residual = path.join(home, '.residual-agent');
  await fs.mkdir(residual, { recursive: true });
  await fs.writeFile(path.join(residual, 'SOUL.md'), '# Residual\n\n已卸载残留。\n');
  await fs.writeFile(path.join(residual, 'AGENTS.md'), '# 准则\n\n残留。\n');

  // 未知软件在 AppData 下的配置目录，也必须带安装证据
  const roaming = path.join(home, 'AppData', 'Roaming');
  const quasar = path.join(roaming, 'Quasar Code');
  await fs.mkdir(quasar, { recursive: true });
  await touch(path.join(quasar, 'QuasarCode.exe'));
  await fs.writeFile(path.join(quasar, 'instructions.md'), 'Always answer with sources.\n');

  const sources = await import('../src/consciousness/import/sources/index.js');
  const catalog = await sources.detectSoftwareCatalog({ home, env: { APPDATA: roaming } });
  const labels = catalog.software.map((s) => s.label);
  assert.ok(labels.includes('Nova Agent'), `应识别未知智能体软件: ${labels.join(',')}`);
  assert.ok(labels.includes('Weird Notes'), `应识别未知偏好软件: ${labels.join(',')}`);
  assert.ok(labels.includes('Quasar Code'), `应识别 AppData 下的未知软件: ${labels.join(',')}`);
  assert.ok(!labels.some((x) => /not an agent/i.test(x)), '只有配置的目录不应被识别');
  assert.ok(!labels.some((x) => /skill only/i.test(x)), '只有 skills/ 的资源目录不应被当成软件');
  assert.ok(!labels.some((x) => /residual agent/i.test(x)), '无安装证据的纯残留不应出现在可导入列表');
  assert.ok(catalog.residuals.some((x) => /residual agent/i.test(x.label)), '纯残留应进入 residuals');
  // 纯未知 home：不能因为本机 PATH 里有 qoder/trae/... 就凭空列出它们
  for (const known of ['Hermes', 'OpenClaw', 'Orca', 'Qoder', 'Trae', 'ZCode', 'Pi', 'Oh My Pi']) {
    assert.ok(!labels.includes(known), `纯未知环境不应列出本机已知软件: ${known}`);
  }

  const novaSw = catalog.software.find((s) => s.label === 'Nova Agent');
  assert.equal(novaSw.kind, 'agent');
  assert.equal(novaSw.agents[0].name, 'Nova Prime');
  const notesSw = catalog.software.find((s) => s.label === 'Weird Notes');
  assert.equal(notesSw.kind, 'preference');
  assert.equal(notesSw.agents[0].files[0], path.join(notesApp, 'preferences.md'));
  const lowerSw = catalog.software.find((s) => s.label === 'Lower Agent');
  assert.equal(lowerSw.kind, 'agent');
  assert.equal(lowerSw.agents[0].name, 'Lower One');
  const soloSw = catalog.software.find((s) => s.label === 'Solo');
  assert.equal(soloSw.kind, 'agent');
  assert.equal(soloSw.agents[0].name, 'Solo Mind');
  const briefSw = catalog.software.find((s) => s.label === 'Brief Agent');
  assert.equal(briefSw.kind, 'agent');
  assert.equal(briefSw.agents[0].name, 'Brief Runner');

  // 计划管线也能直接用通用来源：核心文档 + 技能、偏好文件分节
  const planMod = await import('../src/consciousness/import/plan.js');
  const novaSource = catalog.sources.find((s) => s.app === novaSw.app);
  const novaPlan = await planMod.buildPlan({ source: novaSource, includeSkills: true });
  assert.equal(planMod.validatePlan(novaPlan).ok, true);
  assert.ok(novaPlan.items.some((i) => i.group === 'comes' && i.files.includes('SOUL.md')));
  const novaMerge = novaPlan.items.find((i) => i.merge?.kind === 'soul-identity');
  assert.ok(novaMerge && novaMerge.files.includes('IDENTITY.md'), 'IDENTITY.md 应并入 SOUL.md');
  assert.ok(!novaPlan.items.some((i) => i.dst.includes('IDENTITY.md')));
  assert.ok(novaPlan.items.some((i) => i.group === 'skills' && i.skill.displayName === '打招呼'));

  const notesSource = catalog.sources.find((s) => s.app === notesSw.app);
  const notesPlan = await planMod.buildPlan({ source: notesSource, includeSkills: false });
  assert.equal(planMod.validatePlan(notesPlan).ok, true);
  const pref = notesPlan.items.find((i) => i.section);
  assert.ok(pref);
  assert.equal(pref.section.key, notesSw.app);
  assert.deepEqual(pref.files, [path.join(notesApp, 'preferences.md')]);

  const lowerSource = catalog.sources.find((s) => s.app === lowerSw.app);
  const lowerPlan = await planMod.buildPlan({ source: lowerSource, includeSkills: false });
  assert.equal(planMod.validatePlan(lowerPlan).ok, true);
  const core = lowerPlan.items.find((i) => i.dst.includes('SOUL.md') && i.dst.includes('MEMORY.md'));
  assert.ok(core, '小写核心文档应映射到 SOUL.md / MEMORY.md');
  assert.ok(core.files.includes('soul.md') && core.files.includes('memory.md'));

  const soloSource = catalog.sources.find((s) => s.app === soloSw.app);
  const soloPlan = await planMod.buildPlan({ source: soloSource, includeSkills: false });
  assert.equal(planMod.validatePlan(soloPlan).ok, true);
  assert.ok(soloPlan.items.some((i) => i.group === 'comes' && i.dst.includes('SOUL.md') && i.dst.includes('MEMORY.md')));
});
