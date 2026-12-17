import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('systemParts 一次装配 + composeMessages 按轮复用（含孤儿修复）', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().consciousness.embedding.provider = 'none';
  const identity = await import('../src/identity.js');
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  await identity.writeDoc('SOUL.md', '我是可复用的系统注入', 'replace');

  const { buildSystemParts, composeMessages } = await import('../src/context.js');
  const systemParts = await buildSystemParts({ latestUserContent: '你好' });
  assert.ok(Array.isArray(systemParts) && systemParts.length > 0);
  assert.ok(systemParts.every((m) => m.role === 'system'));
  assert.ok(systemParts.some((m) => String(m.content).includes('我是可复用的系统注入')));

  const session = { messages: [{ role: 'user', content: '第一问', sourceEnd: 'desktop' }] };
  const first = composeMessages(systemParts, session);
  session.messages.push({ role: 'assistant', content: '第一答' });
  const second = composeMessages(systemParts, session);
  assert.equal(first.filter((m) => m.role === 'system').length, systemParts.length);
  assert.equal(second.filter((m) => m.role === 'system').length, systemParts.length);
  assert.ok(second.length > first.length, '历史增长应反映在消息数上');

  const orphanSession = {
    messages: [
      { role: 'assistant', content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
    ],
  };
  const fixed = composeMessages(systemParts, orphanSession);
  assert.ok(fixed.some((m) => m.role === 'tool' && m.tool_call_id === 't1'), '孤儿 tool_call 应被修复');
});

test('多模态图片消息按固定视觉开销估算，后续问句仍能带上上一条图片消息', async () => {
  const { getConfig } = await import('../src/config.js');
  const cfg = getConfig();
  cfg.contextLimit = 2500;
  try {
    const { composeMessages } = await import('../src/context.js');
    const hugeBase64 = 'A'.repeat(50000);
    const session = {
      messages: [
        {
          role: 'user',
          sourceEnd: 'dsh-go',
          content: '描述画面内容',
          parts: [
            { type: 'text', text: '描述画面内容' },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${hugeBase64}` } },
          ],
        },
        { role: 'assistant', content: '一张夜景。' },
        { role: 'user', sourceEnd: 'dsh-go', content: '是实拍吗', parts: [{ type: 'text', text: '是实拍吗' }] },
      ],
    };
    const out = composeMessages([{ role: 'system', content: 's' }], session);
    const users = out.filter((m) => m.role === 'user');
    assert.equal(users.length, 2, '带图消息不应因 base64 体积被裁掉');
    assert.ok(Array.isArray(users[0].content) && users[0].content.some((p) => p.type === 'image_url'));
    const secondText = Array.isArray(users[1].content)
      ? users[1].content.map((p) => p.text || '').join(' ')
      : String(users[1].content);
    assert.ok(secondText.includes('是实拍吗'));
  } finally {
    cfg.contextLimit = 128000;
  }
});
