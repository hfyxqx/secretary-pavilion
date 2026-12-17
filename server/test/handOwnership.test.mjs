import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

const AGENTS_SAMPLE = [
  '# AGENTS.md - 工作区规则',
  '这个文件夹是家。以家的方式对待它。',
  '- 交付文件生成在 `G:\\workspace\\文件\\<任务名>\\` 下。',
  '- 规则通用：拿不准就问；删除一律进回收站。',
  '- Skill 提供工具，用前看它的 `SKILL.md`。环境事实见 Local notes。',
  '| `E:\\知识库\\AIWiki\\30-背景\\` | 背景档案 |',
  '',
].join('\n');

const TOOLS_SAMPLE = [
  '# 工具软件提示词',
  '',
  '## OpenClaw · main · 工具路径与环境规则',
  '<!-- key: openclaw:main:env -->',
  'OpenClaw 路径内容',
  '',
  '## Operit（operit）',
  '<!-- key: end:operit -->',
  'Operit 提示词内容',
  '',
  '## Claude Code',
  '<!-- key: claude-code -->',
  'Claude 偏好内容',
  '',
].join('\n');

test('归属筛选：Operit 手不注入 Windows 路径行，规则句保留；桌面手全保留', async () => {
  const { filterTextForHand, classifyLine } = await import('../src/handOwnership.js');
  assert.equal(classifyLine('- 交付文件在 G:\\workspace\\文件\\ 下').owner, 'windows');
  assert.equal(classifyLine('OpenClaw 工具路径').owner, 'software:openclaw');
  assert.equal(classifyLine('拿不准就问').owner, 'universal');

  const forOperit = filterTextForHand(AGENTS_SAMPLE, { endId: 'operit', software: 'Operit' });
  assert.ok(!forOperit.text.includes('G:\\workspace'));
  assert.ok(!forOperit.text.includes('E:\\知识库'));
  assert.ok(forOperit.text.includes('拿不准就问'));
  assert.ok(forOperit.text.includes('Skill 提供工具'), '无强信号的句子照常放行');
  assert.ok(forOperit.dropped.length >= 2);
  assert.ok(!forOperit.text.includes('背景档案'), '表格行整行判定，不留残表');

  const forDesktop = filterTextForHand(AGENTS_SAMPLE, { endId: 'desktop', software: 'OpenClaw' });
  assert.ok(forDesktop.text.includes('G:\\workspace'));
  assert.ok(forDesktop.text.includes('拿不准就问'));

  // 混写句子：分号隔开的规则子句留下，路径子句略过
  const mixed = filterTextForHand('- 先确认再动手；证据在 `G:\\data\\x.txt`。', { endId: 'operit', software: 'Operit' });
  assert.ok(mixed.text.includes('先确认再动手'));
  assert.ok(!mixed.text.includes('G:\\data'));
});

test('tools.md 分节按当前手筛选；未识别归属前缀视为通用', async () => {
  await loadTempConfig(dataDir);
  const { sectionBelongsToHand } = await import('../src/handOwnership.js');
  const operit = { endId: 'operit', software: 'Operit' };
  assert.equal(sectionBelongsToHand('end:operit', operit), true);
  assert.equal(sectionBelongsToHand('end:desktop', operit), false);
  assert.equal(sectionBelongsToHand('openclaw:main:env', operit), false);
  assert.equal(sectionBelongsToHand('claude-code', operit), false);
  assert.equal(sectionBelongsToHand('general', operit), true);

  const desktop = { endId: 'desktop', software: '' };
  assert.equal(sectionBelongsToHand('openclaw:main:env', desktop), true, 'desktop ↔ openclaw 别名');
  assert.equal(sectionBelongsToHand('end:operit', desktop), false);
});

test('composeInjection/buildSystemParts：传入手上下文才按归属筛选；tools.md 只注入当前手分节', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().consciousness.embedding.provider = 'none';
  getConfig().upstream.baseUrl = '';
  const identity = await import('../src/identity.js');
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  await identity.writeDoc('AGENTS.md', AGENTS_SAMPLE, 'replace');
  const toolsDoc = await import('../src/toolsDoc.js');
  await toolsDoc.upsertSection({ key: 'openclaw:main:env', title: 'OpenClaw 环境', content: 'OpenClaw 路径内容' });
  await toolsDoc.upsertSection({ key: 'end:operit', title: 'Operit（operit）', content: 'Operit 提示词内容' });
  await toolsDoc.upsertSection({ key: 'claude-code', title: 'Claude Code', content: 'Claude 偏好内容' });

  const { buildSystemParts } = await import('../src/context.js');
  const operitParts = await buildSystemParts({ latestUserContent: '你好', endId: 'operit' });
  assert.ok(operitParts.some((p) => p.content.includes('拿不准就问')));
  assert.ok(!operitParts.some((p) => p.content.includes('G:\\workspace\\文件')));
  assert.ok(!operitParts.some((p) => p.content.includes('OpenClaw 路径内容')));
  assert.ok(!operitParts.some((p) => p.content.includes('Claude 偏好内容')));
  assert.ok(operitParts.some((p) => p.content.includes('Operit 提示词内容')));

  const desktopParts = await buildSystemParts({ latestUserContent: '你好', endId: 'desktop' });
  assert.ok(desktopParts.some((p) => p.content.includes('G:\\workspace\\文件')));
  assert.ok(desktopParts.some((p) => p.content.includes('OpenClaw 路径内容')));
  assert.ok(!desktopParts.some((p) => p.content.includes('Operit 提示词内容')));
  // 原文档没被改写
  assert.ok((await identity.readDoc('AGENTS.md')).includes('G:\\workspace\\文件'));
});

test('recordDeferred/summarizeDeferred：略过行记入待规范清单并汇总', async () => {
  await loadTempConfig(dataDir);
  const { recordDeferred, summarizeDeferred } = await import('../src/handOwnership.js');
  const n = await recordDeferred(
    [{ line: '- 路径 G:\\workspace 行', owner: 'windows' }],
    { endId: 'operit', software: 'Operit', file: 'AGENTS.md' },
  );
  assert.equal(n, 1);
  const again = await recordDeferred(
    [{ line: '- 路径 G:\\workspace 行', owner: 'windows' }],
    { endId: 'operit', software: 'Operit', file: 'AGENTS.md' },
  );
  assert.equal(again, 0, '同一行同一端去重');
  const sum = await summarizeDeferred();
  assert.ok(sum.total >= 1);
  assert.ok(sum.top.some((t) => t.line.includes('G:\\workspace')));
});
