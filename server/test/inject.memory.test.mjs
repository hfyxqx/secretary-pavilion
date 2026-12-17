import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('注入层：四件固定顺序 + 每文件字符上限 + 占位不注入', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().consciousness.injectionLimits = { 'SOUL.md': 10, 'AGENTS.md': 20, 'USER.md': 5, 'MEMORY.md': 8 };
  const identity = await import('../src/identity.js');
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  await identity.writeDoc('SOUL.md', 'S'.repeat(50), 'replace');
  await identity.writeDoc('AGENTS.md', 'A'.repeat(50), 'replace');
  await identity.writeDoc('USER.md', 'U'.repeat(50), 'replace');
  await identity.writeDoc('MEMORY.md', 'M'.repeat(50), 'replace');
  const injection = await identity.composeInjection();
  assert.deepEqual(
    injection.parts.map((p) => p.file),
    ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md'],
  );
  const { estimateTokens } = await import('../src/util.js');
  for (const p of injection.parts) {
    if (p.file === 'AGENTS.md') {
      assert.equal(p.baseline, true, 'AGENTS.md 必须带内置基线');
      assert.ok(p.customTokens <= p.limit, 'AGENTS.md 用户自定义部分超 token 上限');
    } else {
      assert.ok(estimateTokens(p.text) <= p.limit, `${p.file} 超 token 上限`);
    }
  }
  const flags = Object.fromEntries(injection.parts.map((p) => [p.file, p.truncated]));
  // 50 个 ASCII 字符 ≈ 15 token：AGENTS 上限 20 token 不超，按 token 语义不应截断（旧字符语义会切）
  assert.deepEqual(flags, { 'SOUL.md': true, 'AGENTS.md': false, 'USER.md': true, 'MEMORY.md': true });
  const agents = injection.parts.find((p) => p.file === 'AGENTS.md');
  assert.equal(agents.customChars, 50);
  assert.ok(agents.text.includes('API 代理 / 中继'));
  assert.ok(agents.text.includes('像当前 agent 软件内置的智能体一样行动'));
  assert.ok(agents.text.includes('禁止自行执行永久删除命令'));

  // 占位文档不注入；AGENTS.md 即使为空也始终带内置基线
  await identity.writeDoc('SOUL.md', '# 人格\n\n（空。由秘书阁在运行时整理。）\n', 'replace');
  await identity.writeDoc('AGENTS.md', '# 运行准则\n\n（空。由秘书阁在运行时整理。）\n', 'replace');
  const injection2 = await identity.composeInjection();
  assert.ok(!injection2.parts.some((p) => p.file === 'SOUL.md'));
  const agentsEmpty = injection2.parts.find((p) => p.file === 'AGENTS.md');
  assert.ok(agentsEmpty && agentsEmpty.text.includes('API 代理 / 中继'));
  assert.equal(agentsEmpty.customChars, 0);
});

test('注入是每轮无条件的（不依赖 unified 是否存在）', async () => {
  await loadTempConfig(dataDir);
  const identity = await import('../src/identity.js');
  await identity.writeDoc('SOUL.md', '我是测试人格', 'replace');
  const { buildContext } = await import('../src/context.js');
  const parts = await buildContext({ messages: [] }, { requesterEnd: 'desktop', latestUserContent: '你好' });
  assert.ok(parts.some((p) => p.role === 'system' && p.content.includes('我是测试人格')));
});

test('记忆写入：查重/剥离日期/拒绝推导/证据校验/上限淘汰', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().consciousness.injectionLimits = { 'MEMORY.md': 120 };
  const identity = await import('../src/identity.js');
  const { appendMemory } = await import('../src/consciousness/memoryWrite.js');
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  // 本文件前两个用例写过占位/重复字符，这里重置为可校验的已知内容
  await identity.writeDoc('MEMORY.md', '# 长期记忆\n\n', 'replace');
  const base = await identity.readDoc('MEMORY.md');
  assert.ok(base.length > 0);

  const r1 = await appendMemory({ file: 'MEMORY.md', text: '用户喜欢深色主题', entry: 'manual' });
  assert.equal(r1.ok, true);
  assert.equal(r1.deduped, false);

  const r2 = await appendMemory({ file: 'MEMORY.md', text: '用户喜欢深色主题', entry: 'manual' });
  assert.equal(r2.ok, true);
  assert.equal(r2.deduped, true, '重复内容只更新不新增');

  const r3 = await appendMemory({ file: 'MEMORY.md', text: '2026-12-11 用户住在杭州', entry: 'manual' });
  assert.equal(r3.ok, true);
  const text3 = await identity.readDoc('MEMORY.md');
  assert.ok(text3.includes('用户住在杭州'));
  assert.ok(!text3.includes('2026-12-11 用户住在杭州'), '核心文件不写日期');

  // 更具体的新事实应 supersede 旧行，而不是被当重复丢弃
  const r3b = await appendMemory({ file: 'MEMORY.md', text: '用户住在杭州西湖区', entry: 'manual' });
  assert.equal(r3b.ok, true);
  assert.equal(r3b.superseded, true, '更具体的事实应替换旧行');
  const text3b = await identity.readDoc('MEMORY.md');
  assert.ok(text3b.includes('用户住在杭州西湖区'));
  assert.ok(!text3b.includes('- 用户住在杭州\n'), '旧行应被替换');
  // 反向（新内容更笼统）仍判重复，避免降级已有细节
  const r3c = await appendMemory({ file: 'MEMORY.md', text: '用户住在杭州', entry: 'manual' });
  assert.equal(r3c.deduped, true, '较笼统的重复不应覆盖更具体的条目');

  const r4 = await appendMemory({ file: 'MEMORY.md', text: '因为用户说了所以要记住', entry: 'manual' });
  assert.equal(r4.ok, false, '拒绝推导句');

  const r5 = await appendMemory({ file: 'MEMORY.md', text: '无证据的晋级', entry: 'deep', evidence: [] });
  assert.equal(r5.ok, false, 'deep 必须有证据');

  const r6 = await appendMemory({
    file: 'MEMORY.md',
    text: '长期记忆补充：核心偏好',
    entry: 'deep',
    evidence: [{ file: 'MEMORY.md', line: 1 }],
  });
  assert.equal(r6.ok, true, '证据行与内容有重叠应通过');
  const r6b = await appendMemory({
    file: 'MEMORY.md',
    text: '完全无关的内容',
    entry: 'deep',
    evidence: [{ file: 'MEMORY.md', line: 1 }],
  });
  assert.equal(r6b.ok, false, '证据行与内容无关应拒绝（P7）');

  // 上限淘汰
  for (let i = 0; i < 20; i += 1) {
    await appendMemory({ file: 'MEMORY.md', text: `批量记忆条目第${i}号内容较长以触发淘汰`, entry: 'manual' });
  }
  const final = await identity.readDoc('MEMORY.md');
  const { estimateTokens } = await import('../src/util.js');
  assert.ok(estimateTokens(final) <= 130, `budget exceeded: ${estimateTokens(final)}`);
});
