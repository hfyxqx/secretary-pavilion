import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('proxy__core_read：tools.md 支持 section 筛选与 offset/limit 分页，结果不超过工具上限', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().consciousness.embedding.provider = 'none';
  getConfig().upstream.baseUrl = '';
  const identity = await import('../src/identity.js');
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const openclaw = `openclaw 规则\n${'C:\\Users\\x\\Desktop\\长内容\\'.repeat(400)}`;
  await identity.writeDoc(
    'tools.md',
    [
      '# 工具软件提示词',
      '',
      '## OpenClaw · main · 工具路径与环境规则（设备：DESKTOP）',
      '<!-- key: openclaw:main:env -->',
      openclaw,
      '',
      '## Operit（operit）',
      '<!-- key: end:operit -->',
      `Operit 的本地工具说明\n${'操作步骤'.repeat(300)}`,
      '',
      '## Hermes（hermes）',
      '<!-- key: end:hermes -->',
      'Hermes 规则：临时文件放进任务目录 _work',
      '',
    ].join('\n'),
  );
  const { executeProxyTool } = await import('../src/proxyTools.js');
  const { stringifyToolResult } = await import('../src/util.js');

  // 整篇默认分页：第一段带 nextOffset，按 offset 续读能拼回全文
  const whole = await identity.readDoc('tools.md');
  const p1 = await executeProxyTool('proxy__core_read', { file: 'tools.md' });
  assert.equal(p1.ok, true);
  assert.equal(p1.totalChars, whole.length);
  assert.equal(p1.offset, 0);
  assert.ok(p1.nextOffset > 0);
  assert.match(p1.hint, /offset=/);
  assert.ok(p1.content.length >= 5000, `默认页应尽量大: ${p1.content.length}`);
  // 首页附分节目录与指引，便于直接按 section 读单节
  assert.ok(Array.isArray(p1.sections), 'tools.md 首页应附 sections 目录');
  assert.ok(p1.sections.some((s) => s.key === 'end:operit'));
  assert.ok(p1.sections.some((s) => s.key === 'end:hermes' && s.chars === 'Hermes 规则：临时文件放进任务目录 _work'.length));
  assert.match(p1.tip, /section/);
  let text = p1.content;
  let next = p1.nextOffset;
  let loops = 0;
  while (next !== null && loops < 20) {
    const p = await executeProxyTool('proxy__core_read', { file: 'tools.md', offset: next });
    assert.equal(p.ok, true);
    assert.equal(p.offset, next);
    text += p.content;
    next = p.nextOffset ?? null;
    loops += 1;
  }
  assert.equal(text, whole);

  // section 筛选：只取 Operit 节，拼接含分节标题与 key
  const sec = await executeProxyTool('proxy__core_read', { file: 'tools.md', section: 'operit' });
  assert.equal(sec.ok, true);
  assert.equal(sec.section.key, 'end:operit');
  assert.match(sec.content, /Operit 的本地工具说明/);
  assert.ok(!sec.content.includes('Hermes 规则'));
  assert.equal(sec.sections, undefined, '按分节读时不再附整篇分节目录');

  // 找不到分节 / 非 tools.md 传 section 都明确报错
  await assert.rejects(() => executeProxyTool('proxy__core_read', { file: 'tools.md', section: '不存在' }), /没有匹配/);
  await assert.rejects(() => executeProxyTool('proxy__core_read', { file: 'SOUL.md', section: 'x' }), /只适用于 tools\.md/);

  // 反斜杠密集的一节：单页结果经 stringifyToolResult 后仍完整、不触发 _truncated
  const cl = await executeProxyTool('proxy__core_read', { file: 'tools.md', section: 'OpenClaw' });
  assert.equal(cl.ok, true);
  const serialized = stringifyToolResult(cl, 8000);
  const parsed = JSON.parse(serialized);
  assert.equal(parsed._truncated, undefined);
  assert.equal(parsed.section.key, 'openclaw:main:env');
  assert.ok(parsed.content.length > 0);
});
