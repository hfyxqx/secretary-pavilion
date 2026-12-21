import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('安装指令 msg01~msg3 不召回也不写入跨会话记忆', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const prompt = await import('../src/prompt.js');
  for (const code of ['msg01', 'msg02', 'msg1', 'msg2', 'msg3', 'Msg3']) {
    assert.equal(prompt.isBridgeSetupCommand(code), true, `${code} 应识别为安装指令`);
  }
  assert.equal(prompt.isBridgeSetupCommand('装桥接'), false);
  assert.equal(prompt.isBridgeSetupCommand('msg4'), false);

  const notes = await import('../src/memory/notes.js');
  await notes.appendNote('msg3 桥接已装，远程助手等待扫码', { date: '2026-12-21', source: 'dsh-go' });
  const { buildSystemParts } = await import('../src/context.js');
  const textOf = async (content) =>
    (await buildSystemParts({ latestUserContent: content, endId: 'dsh-go' }))
      .map((p) => p.content)
      .join('\n');

  const installText = await textOf('msg3');
  assert.ok(!installText.includes('【相关记忆'), 'msg3 安装指令不应注入记忆召回块');
  assert.ok(!installText.includes('桥接已装，远程助手等待扫码'), '旧安装记录不应出现在安装指令上下文里');

  const normalText = await textOf('之前 msg3 安装过吗');
  assert.ok(normalText.includes('【相关记忆') && normalText.includes('桥接已装，远程助手等待扫码'), '普通对话仍可正常召回记忆');
});
