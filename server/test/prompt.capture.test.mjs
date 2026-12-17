import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('guessSoftware / capture：中文提示词识别软件名，旧记录补全元数据', async () => {
  await loadTempConfig(dataDir);
  const prompt = await import('../src/prompt.js');

  assert.equal(prompt.guessSoftware('', ['你是运行在 Operit 中的编程 agent。根据用户要求…']), 'Operit');
  assert.equal(prompt.guessSoftware('', ['You are Claude Code, Anthropic official CLI.']), 'Claude Code');
  assert.equal(prompt.guessSoftware('Hermes/2.0', ['abc']), 'Hermes');
  assert.equal(prompt.guessSoftware('', ['You are a helpful assistant.']), '');
  assert.equal(prompt.guessSoftware('', ['纯中文没有软件名']), '');

  const operit = '你是运行在 Operit 中的编程 agent。\n';
  await prompt.capture('desktop', [operit], { userAgent: '' });
  let caps = await prompt.latestCaptures();
  assert.equal(caps.desktop.software, 'Operit');

  // 模拟旧版本留下的记录：software 为空
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const file = path.join(prompt.PROMPTS_DIR, 'desktop.json');
  const rec = JSON.parse(await fs.readFile(file, 'utf8'));
  rec.history[0].software = '';
  await fs.writeFile(file, JSON.stringify(rec));

  caps = await prompt.latestCaptures();
  assert.equal(caps.desktop.software, 'Operit', '读取时按内容兜底识别软件名');

  const changed = await prompt.capture('desktop', [operit], { userAgent: '' });
  assert.equal(changed, true, '相同提示词再次到达时补写缺失的元数据');
  const rec2 = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(rec2.history[0].software, 'Operit');

  const { getConfig } = await import('../src/config.js');
  getConfig().consciousness.embedding.provider = 'none';
  getConfig().upstream.baseUrl = '';
  const { buildSystemParts } = await import('../src/context.js');
  const parts = await buildSystemParts({ latestUserContent: '你好', endId: 'desktop' });
  const hand = parts.find((p) => String(p.content).includes('## 当前这只手'));
  assert.ok(hand, '应注入当前手信息');
  assert.match(hand.content, /端 id：desktop/);
  assert.match(hand.content, /对应 agent 软件：Operit/);
  assert.match(hand.content, /不要把其他软件的名字或路径当成自己当前的环境/);
});

test('DSH Go 起标题辅助提示词被过滤，latestCaptures 仍选回主提示词', async () => {
  await loadTempConfig(dataDir);
  const prompt = await import('../src/prompt.js');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');

  const titleA =
    'Create a concise title for an AI coding-assistant session from the supplied human messages.\nReturn only the title.';
  const titleB = 'Generate the session title from this JSON array of human messages:\n[]';
  const titleC = 'Update the session title from this JSON object:\n{}';
  assert.equal(prompt.isAuxiliaryPrompt(titleA), true);
  assert.equal(prompt.isAuxiliaryPrompt(titleB), true);
  assert.equal(prompt.isAuxiliaryPrompt(titleC), true);
  const mainPrompt = 'You are an AI agent powered by DeepSeek Harness.\n\nYou are a coding agent powered by the 小墨 model.';
  assert.equal(prompt.isAuxiliaryPrompt(mainPrompt), false);

  await fs.mkdir(prompt.PROMPTS_DIR, { recursive: true });
  await fs.writeFile(
    path.join(prompt.PROMPTS_DIR, 'dsh-go.json'),
    JSON.stringify({
      endId: 'dsh-go',
      history: [
        { hash: 't1', content: titleA, software: 'an AI agent powered', capturedAt: 3000 },
        { hash: 'm1', content: mainPrompt, software: 'an AI agent powered', capturedAt: 2000 },
      ],
    }),
  );
  const caps = await prompt.latestCaptures();
  assert.equal(caps['dsh-go'].hash, 'm1', '起标题提示词再新也不能顶掉主提示词');
  assert.equal(caps['dsh-go'].software, 'DSH Go', '旧的误判软件名应按新规则纠正');

  const added = await prompt.capture('dsh-go', [titleA], {
    userAgent: 'deepseek-harness/0.3.0-rc.1 dsh-profile/web',
  });
  assert.equal(added, false, '辅助标题提示词不写入截取历史');
});
