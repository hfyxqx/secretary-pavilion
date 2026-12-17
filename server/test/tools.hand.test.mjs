import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

const OPERIT_PROMPT = [
  '你是运行在 Operit 中的编程 agent。',
  '',
  '调用工具时，用户会看到你的响应，然后会自动将工具结果发送回给你。',
  '',
  '使用工具时，请使用以下格式：',
  '',
  '<tool name="tool_name">',
  '<param name="parameter_name">parameter_value</param>',
  '</tool>',
  '',
  '## 可用工具',
  '',
  '### read_file',
  '读取文件。',
  'Parameters:',
  '- path (string, required): 路径',
  '',
  '### write_file',
  '写入文件。',
  '',
].join('\n');

test('当前手注入：从客户端系统提示词提取本地工具与 XML 调用约定，不再误报没有工具', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().consciousness.embedding.provider = 'none';
  getConfig().upstream.baseUrl = '';
  const prompt = await import('../src/prompt.js');
  const { extractPromptTools, buildSystemParts } = await import('../src/context.js');

  const extracted = extractPromptTools(OPERIT_PROMPT);
  assert.deepEqual(extracted.names, ['read_file', 'write_file']);
  assert.equal(extracted.xml, true);

  await prompt.capture('operit', [OPERIT_PROMPT], { userAgent: '' });
  const parts = await buildSystemParts({ latestUserContent: '试试工具', endId: 'operit' });
  const hand = parts.find((p) => String(p.content).includes('## 当前这只手'));
  assert.ok(hand);
  assert.match(hand.content, /对应 agent 软件：Operit/);
  assert.match(hand.content, /可用的本地工具（由 Operit 客户端直接执行，共 2 个）：read_file、write_file/);
  assert.match(hand.content, /<tool name="工具名">/);
  assert.match(hand.content, /客户端会自动执行这些工具/);
  assert.ok(!hand.content.includes('没有注册任何工具'), '识别到提示词工具后不应再声称没有工具');

  // 客户端随请求 body.tools 带来的原生工具（DSH Go / Hermes 等）也要注入为当前手可用工具
  const parts2 = await buildSystemParts({
    latestUserContent: '查一下',
    endId: 'dsh-go',
    clientToolNames: ['bash', 'read', 'apply_patch'],
  });
  const hand2 = parts2.find((p) => String(p.content).includes('## 当前这只手'));
  assert.ok(hand2);
  assert.match(hand2.content, /客户端本地工具.*bash、read、apply_patch/);
  assert.ok(!hand2.content.includes('没有注册任何工具'), '有客户端原生工具时不应说没有工具');
});

test('toolsDoc.migrateLegacyEndSection：旧 end:desktop 分节迁到 end:operit', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const identity = await import('../src/identity.js');
  const toolsDoc = await import('../src/toolsDoc.js');

  await toolsDoc.upsertSection({ key: 'end:desktop', title: 'desktop（desktop）', content: OPERIT_PROMPT });
  const out = await toolsDoc.migrateLegacyEndSection('desktop');
  assert.equal(out.moved, true);
  assert.equal(out.to, 'operit');
  const sections = await toolsDoc.listSections();
  assert.ok(!sections.some((s) => s.key === 'end:desktop'));
  const sec = sections.find((s) => s.key === 'end:operit');
  assert.ok(sec);
  assert.equal(sec.title, 'Operit（operit）');
  assert.match(sec.content, /read_file/);
  assert.equal((await identity.readDoc('tools.md')).includes('key: end:operit'), true);
});
