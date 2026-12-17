import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('文档整理：整节/路径行搬运到 tools.md 分节，清理不存在的项目索引；备份+幂等', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const identity = await import('../src/identity.js');

  const root = path.join(dataDir, 'consciousness');
  fs.mkdirSync(path.join(root, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'exists.md'), '# 存在的项目\n');
  fs.writeFileSync(path.join(root, 'projects', 'openclaw.md'), '# OpenClaw 项目\n');

  const agentsSample = [
    '# AGENTS.md - 工作区规则',
    '',
    '通用规则：拿不准就问。',
    '- 项目索引见 `projects/README.md`。',
    '- 现有档案见 `projects/exists.md`。',
    '',
    '## 环境事实',
    '',
    '- 工具在 `C:\\Tools\\a.exe`',
    '- 数据在 `D:\\data\\out`',
    '- API_KEY=sk-abcdefghijklmnop123456 存在 `D:\\secrets.dat`',
    '',
    '## 红线',
    '',
    '- 绝不泄露私人数据。',
    '- 可写区：`C:\\Work\\` 可写可建。',
    '- 删除进回收站。',
    '',
  ].join('\n');
  const memorySample = [
    '# MEMORY.md',
    '',
    '## 长期记忆',
    '',
    '- 偏好本地界面。',
    '',
    '## 项目档案索引',
    '',
    '| 文件 | 内容 |',
    '|---|---|',
    '| `exists.md` | 存在项目 |',
    '| `openclaw.md` | OpenClaw 项目（路径 `C:\\demo\\x`） |',
    '| `missing.md` | 不存在项目 |',
    '',
  ].join('\n');
  await identity.writeDoc('AGENTS.md', agentsSample, 'replace');
  await identity.writeDoc('MEMORY.md', memorySample, 'replace');

  const { previewNormalization, applyNormalization } = await import('../src/consciousness/docNormalize.js');

  // 1) 预览：只读、不改文件、敏感行脱敏
  const prev = await previewNormalization();
  assert.equal(prev.nothingToDo, false);
  assert.equal(prev.summary.moveSections, 1, JSON.stringify(prev.summary));
  assert.ok(prev.summary.rewriteLines >= 1);
  assert.equal(prev.summary.removeMissingIndex, 1);
  assert.equal(prev.summary.fixMissingRefs, 1, JSON.stringify(prev.summary));
  assert.ok(prev.changes.some((c) => c.type === 'fix-missing-ref' && c.value.includes('projects/README.md')));
  assert.ok(prev.changes.some((c) => c.type === 'remove-missing-index' && c.value === 'missing.md'));
  const prevJson = JSON.stringify(prev);
  assert.ok(!prevJson.includes('sk-abcdefghijklmnop'), '预览不得泄露敏感内容');
  assert.ok(prevJson.includes('含敏感内容'), '敏感行应以占位提示显示');
  assert.equal(await identity.readDoc('AGENTS.md'), agentsSample, '预览不得改写文档');

  // 2) 执行：备份 + 写入 + ledger
  const out = await applyNormalization();
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.applied, true);
  assert.ok(out.backupDir && fs.existsSync(path.join(out.backupDir, 'AGENTS.md')));
  assert.equal(fs.readFileSync(path.join(out.backupDir, 'AGENTS.md'), 'utf8'), agentsSample, '备份应为原文');
  assert.ok(out.ledger && fs.existsSync(path.join(root, out.ledger)));

  const agentsAfter = await identity.readDoc('AGENTS.md');
  assert.ok(agentsAfter.includes('通用规则：拿不准就问'));
  assert.ok(agentsAfter.includes('绝不泄露私人数据'));
  assert.ok(agentsAfter.includes('（本机路径见 tools.md 对应分节）'));
  assert.ok(agentsAfter.includes('项目索引见 `projects/`'), '失效的项目档案引用应改写为目录');
  assert.ok(agentsAfter.includes('现有档案见 `projects/exists.md`'), '存在的引用保持原样');
  assert.ok(!agentsAfter.includes('projects/README.md'));
  assert.ok(!agentsAfter.includes('C:\\Tools\\'));
  assert.ok(!agentsAfter.includes('C:\\Work\\'));
  assert.ok(!agentsAfter.includes('D:\\data\\'));

  const memoryAfter = await identity.readDoc('MEMORY.md');
  assert.ok(memoryAfter.includes('exists.md'));
  assert.ok(memoryAfter.includes('`openclaw.md` | OpenClaw 项目（路径 `C:\\demo\\x`） |'), '存在的索引行即使带软件名/路径也应原样保留');
  assert.ok(!memoryAfter.includes('missing.md'), '不存在的项目索引条目应被清理');
  assert.ok(memoryAfter.includes('偏好本地界面'));

  const toolsDocMod = await import('../src/toolsDoc.js');
  const secs = await toolsDocMod.listSections();
  const desktopSec = secs.find((s) => s.key === 'desktop:env');
  assert.ok(desktopSec, `应新建本机分节: ${secs.map((s) => s.key).join(',')}`);
  assert.ok(desktopSec.content.includes('#### 环境事实'), '整节搬运时应降级标题');
  assert.ok(desktopSec.content.includes('C:\\Tools\\a.exe'));
  assert.ok(desktopSec.content.includes('C:\\Work\\'), '原路径行应保留在 tools.md');
  assert.ok(desktopSec.content.includes('sk-abcdefghijklmnop123456'), '敏感行原文保留在 tools.md（仅本手注入）');

  // 3) 幂等：再次预览/执行无事可做
  const prev2 = await previewNormalization();
  assert.equal(prev2.nothingToDo, true, JSON.stringify(prev2.changes));
  const out2 = await applyNormalization();
  assert.equal(out2.applied, false);
  assert.equal(out2.nothingToDo, true);
});

test('文档整理：软件专属行搬到对应软件分节；已有分节复用', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const identity = await import('../src/identity.js');
  const toolsDocMod = await import('../src/toolsDoc.js');
  await toolsDocMod.upsertSection({ key: 'operit:env', title: 'Operit · 环境事实', content: '已有 Operit 内容' });

  const sample = [
    '# AGENTS.md - 工作区规则',
    '',
    '## 规则',
    '',
    '- 通用规则一条。',
    '- 在 Operit 里用 `list_files` 查目录。',
    '',
  ].join('\n');
  await identity.writeDoc('AGENTS.md', sample, 'replace');
  const { previewNormalization, applyNormalization } = await import('../src/consciousness/docNormalize.js');
  const prev = await previewNormalization();
  assert.ok(prev.changes.some((c) => c.type === 'move-line' && c.target.key === 'operit:env'), JSON.stringify(prev.changes));
  await applyNormalization();
  const agentsAfter = await identity.readDoc('AGENTS.md');
  assert.ok(agentsAfter.includes('通用规则一条'));
  assert.ok(!agentsAfter.includes('Operit'), '软件专属行应离开 AGENTS.md');
  const secs = await toolsDocMod.listSections();
  const operit = secs.find((s) => s.key === 'operit:env');
  assert.ok(operit.content.includes('已有 Operit 内容'));
  assert.ok(operit.content.includes('在 Operit 里用'));
});
