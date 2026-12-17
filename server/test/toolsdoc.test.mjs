import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('tools.md：分节 upsert 幂等、环境描述注入、提示词优先级与 unify 让路', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().consciousness.embedding.provider = 'none';
  getConfig().upstream.baseUrl = '';
  const identity = await import('../src/identity.js');
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  // 新增核心文档与内置环境描述
  assert.ok(identity.CORE_FILES.includes('tools.md'));
  assert.ok(identity.ENV_DESCRIPTION.includes('API 代理 / 中继'));
  assert.ok(identity.ENV_DESCRIPTION.includes('像当前 agent 软件内置的智能体一样行动'));
  assert.ok(identity.ENV_DESCRIPTION.includes('禁止自行执行永久删除命令'));
  assert.equal(identity.isCoreFile('baseline'), false);
  const stats = await identity.stats();
  assert.ok(stats.some((s) => s.file === 'tools.md'));

  const toolsDoc = await import('../src/toolsDoc.js');
  assert.equal(await toolsDoc.toolsDocManaged(), false);
  await toolsDoc.upsertSection({ key: 'end:main', title: 'Claude Code（main）', content: '第一版提示词' });
  await toolsDoc.upsertSection({ key: 'claude-code', title: 'Claude Code', content: '偏好一\n偏好二' });
  await toolsDoc.upsertSection({ key: 'end:main', title: 'Claude Code（main）', content: '第二版提示词' });
  const sections = await toolsDoc.listSections();
  assert.equal(sections.length, 2);
  assert.equal(sections.find((s) => s.key === 'end:main').content, '第二版提示词');
  assert.equal(sections.find((s) => s.key === 'claude-code').content, '偏好一\n偏好二');
  assert.equal(await toolsDoc.toolsDocManaged(), true);

  // 注入优先级：tools.md 覆盖旧 unified.md（这里没有旧文件，也直接返回 tools）
  const prompt = await import('../src/prompt.js');
  const sys = await prompt.getSystemPrompt();
  assert.match(sys, /第二版提示词/);
  assert.match(sys, /偏好一/);
  const info = await prompt.promptInfo();
  assert.equal(info.source, 'tools');
  assert.match(info.unified, /第二版提示词/);
  const uni = await prompt.unifyNow(true);
  assert.equal(uni.skipped, 'tools-managed');

  // 写 tools.md 不触发核心文档变更监听；写人格文档会触发
  let calls = 0;
  identity.setCoreChangeListener(() => {
    calls += 1;
  });
  await identity.writeDoc('tools.md', await identity.readDoc('tools.md'));
  assert.equal(calls, 0);
  await identity.writeDoc('SOUL.md', '# 人格\n\n新人格\n');
  assert.equal(calls, 1);

  // buildSystemParts：基线并入 AGENTS.md 块，不再单独占 system 段
  const { buildSystemParts } = await import('../src/context.js');
  const parts = await buildSystemParts({ latestUserContent: '你好' });
  assert.ok(parts.some((p) => p.content.includes('# AGENTS.md') && p.content.includes(identity.ENV_DESCRIPTION)));
  assert.ok(!parts.some((p) => p.content === identity.ENV_DESCRIPTION));

  // 多上游配置归一化与脱敏
  const cfg = getConfig();
  assert.ok(Array.isArray(cfg.upstreams) && cfg.upstreams.length >= 1);
  assert.equal(cfg.upstreams[0].id, cfg.defaultUpstreamId || 'default');
  const masked = (await import('../src/config.js')).maskConfig(cfg);
  assert.ok(masked.upstreams.every((u) => u.apiKey === '' || u.apiKey === '******'));
});
