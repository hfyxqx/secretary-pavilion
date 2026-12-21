import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

const MAIN_PROMPT = 'You are Hermes Agent, built by Nous Research. Be direct.\n\n## Tools\ndemo tools.';

test('新 agent 发过测试消息并截取到主提示词后自动完成接入收尾，无需人工点确认', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const prompt = await import('../src/prompt.js');
  const tokens = await import('../src/agentTokens.js');
  const store = await import('../src/store.js');
  const toolsDoc = await import('../src/toolsDoc.js');
  const onboarding = await import('../src/agentOnboarding.js');

  await tokens.ensureAgentToken({ id: 'newbie', name: 'newbie' });
  store.touchEnd('newbie', { name: 'newbie' });
  let before = (await tokens.listAgentTokens()).find((t) => t.id === 'newbie');
  assert.equal(before?.confirmedAt || null, null, '发消息前未确认');

  // 还没发消息：不会误确认
  assert.equal(await onboarding.autoConfirmNewAgent('newbie'), null);

  await prompt.capture('newbie', [MAIN_PROMPT], { userAgent: 'Hermes/1.0' });
  const out = await onboarding.autoConfirmNewAgent('newbie');
  assert.equal(out?.ok, true, JSON.stringify(out));
  assert.equal(out?.name, 'Hermes');
  const after = (await tokens.listAgentTokens()).find((t) => t.id === 'newbie');
  assert.ok(after?.confirmedAt, '应自动标记 confirmedAt');
  assert.equal(after?.confirmedName, 'Hermes');
  assert.equal(after?.promptChars, MAIN_PROMPT.length);
  const sec = (await toolsDoc.listSections()).find((s) => s.key === 'end:newbie');
  assert.ok(sec && sec.content.includes('Hermes Agent'), '应自动写入 tools.md 对应分节');

  // 已确认后是幂等空操作
  assert.equal(await onboarding.autoConfirmNewAgent('newbie'), null);
});
