import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

const MAIN_PROMPT = [
  'You are Hermes Agent, built by Nous Research. Be direct.',
  '',
  '## Skills',
  'Use skill_view / skill_manage for skills.',
  '',
  '# Hermes runtime environment',
  'terminal, file tools, skill tools.',
  '<!-- End Hermes runtime environment -->',
].join('\n');

const AUX_PROMPT =
  "You name chat sessions. Given the user's opening message, write a title that lets them find this conversation again in a list. Reply with JSON only.";

test('已连接并发送过测试：忽略辅助提示词选主系统提示词，纠正软件名并写入 tools.md', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.consciousness.embedding.model = 'mock';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const prompt = await import('../src/prompt.js');
  const tokens = await import('../src/agentTokens.js');
  const store = await import('../src/store.js');
  const toolsDoc = await import('../src/toolsDoc.js');

  await tokens.ensureAgentToken({ id: 'hermes', name: 'Hermes' });
  store.touchEnd('hermes', { name: 'OpenAI' });
  // 模拟 Hermes：主提示词较早，起标题的辅助提示词更新
  fs.mkdirSync(prompt.PROMPTS_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(prompt.PROMPTS_DIR, 'hermes.json'),
    JSON.stringify({
      endId: 'hermes',
      history: [
        { hash: 'aux', content: AUX_PROMPT, capturedAt: 2000, software: 'OpenAI', userAgent: 'OpenAI/Python 2.54.0' },
        { hash: 'main', content: MAIN_PROMPT, capturedAt: 1000, software: 'Hermes', userAgent: 'OpenAI/Python 2.54.0' },
      ],
    }),
  );

  // 最新截取应跳过辅助提示词，选到主系统提示词
  const caps = await prompt.latestCaptures();
  assert.ok(caps.hermes.content.includes('Hermes Agent'), JSON.stringify(caps.hermes));
  assert.ok(!caps.hermes.content.includes('name chat sessions'));

  const onboarding = await import('../src/agentOnboarding.js');
  const out = await onboarding.confirmNewAgent('hermes');
  assert.equal(out.ok, true);
  assert.equal(out.name, 'Hermes');
  assert.equal(out.software, 'Hermes');
  assert.equal(out.prompt.chars, MAIN_PROMPT.length);
  assert.equal(out.toolsSection.saved, true);
  assert.equal(out.toolsSection.title, 'Hermes（hermes）');
  assert.equal(store.getRegistry().ends.hermes.name, 'Hermes', '注册表里被误判成 OpenAI 的名字应纠正');
  const recAfter = (await tokens.listAgentTokens()).find((t) => t.id === 'hermes');
  assert.ok(recAfter.confirmedAt, '确认后口令记录应带 confirmedAt（管理端据此收起 API/口令）');
  assert.equal(recAfter.confirmedName, 'Hermes');
  assert.equal(recAfter.promptChars, MAIN_PROMPT.length);
  const secs = await toolsDoc.listSections();
  const sec = secs.find((s) => s.key === 'end:hermes');
  assert.ok(sec, '应写入 tools.md end:hermes 分节');
  assert.ok(sec.content.includes('Hermes Agent'));
  assert.ok(!sec.content.includes('name chat sessions'));

  // 再次确认：不覆盖已有分节
  const again = await onboarding.confirmNewAgent('hermes');
  assert.equal(again.toolsSection.saved, false);
  assert.equal(again.toolsSection.kept, true);

  // 只有口令、没发过消息的端
  await tokens.ensureAgentToken({ id: 'nobody', name: 'Nobody' });
  await assert.rejects(() => onboarding.confirmNewAgent('nobody'), /还没检测到/);
  // 连过但没有截取到系统提示词
  await tokens.ensureAgentToken({ id: 'nocap', name: 'NoCap' });
  store.touchEnd('nocap', { name: 'NoCap' });
  await assert.rejects(() => onboarding.confirmNewAgent('nocap'), /还没截取到系统提示词/);

  // 统一新旧连接：早期用全局口令连过、已有 tools.md 分节的 Operit，无口令记录也要补建并自动确认
  store.touchEnd('operit', { name: 'Operit' });
  await toolsDoc.upsertSection({ key: 'end:operit', title: 'Operit（operit）', content: '你是运行在 Operit 中的编程 agent。'.repeat(10) });
  const bf = await onboarding.backfillAgentConnections();
  assert.ok(bf.created.includes('operit'));
  assert.ok(bf.confirmed.includes('operit'));
  const operitRec = (await tokens.listAgentTokens()).find((t) => t.id === 'operit');
  assert.ok(operitRec?.token, 'Operit 应补建专属密钥');
  assert.ok(operitRec.confirmedAt, '已有 tools.md 分节的 Operit 应自动标记已处理');
  assert.equal(operitRec.confirmedName, 'Operit');
  // 幂等：再次补建不换口令
  const bf2 = await onboarding.backfillAgentConnections();
  assert.ok(!bf2.created.includes('operit'));
  assert.equal((await tokens.listAgentTokens()).find((t) => t.id === 'operit').token, operitRec.token);
  // 连过但没处理提示词的端只补口令，不标已确认
  store.touchEnd('desk', { name: 'Desk' });
  const bf3 = await onboarding.backfillAgentConnections();
  assert.ok(bf3.created.includes('desk'));
  const deskRec = (await tokens.listAgentTokens()).find((t) => t.id === 'desk');
  assert.ok(deskRec?.token);
  assert.equal(deskRec.confirmedAt, undefined);
});
