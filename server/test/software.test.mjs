import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('guessSoftware / endIdForSoftware：中英文软件识别与端 id 生成', async () => {
  const { guessSoftware, endIdForSoftware } = await import('../src/software.js');
  assert.equal(guessSoftware('', ['你是运行在 Operit 中的编程 agent。']), 'Operit');
  assert.equal(guessSoftware('', ['You are Claude Code, Anthropic official CLI.']), 'Claude Code');
  assert.equal(guessSoftware('Hermes/2.0', ['abc']), 'Hermes');
  assert.equal(guessSoftware('', ['You are a helpful assistant.']), '');
  assert.equal(
    guessSoftware(
      'deepseek-harness/0.3.0-rc.1 (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/web',
      ['You are an AI agent powered by DeepSeek Harness.\n\nYou are a coding agent powered by the 小墨 model.'],
    ),
    'DSH Go',
  );

  assert.equal(endIdForSoftware('Operit'), 'operit');
  assert.equal(endIdForSoftware('Claude Code'), 'claude-code');
  assert.equal(endIdForSoftware('Hermes'), 'hermes');
  assert.equal(endIdForSoftware('DSH Go'), 'dsh-go');
  assert.equal(endIdForSoftware('a helpful assistant.'), '');
  assert.equal(endIdForSoftware(''), '');
});

test('migrateLegacyDesktopCaptures：把 desktop 历史里可识别的软件拆到独立端文件', async () => {
  await loadTempConfig(dataDir);
  const prompt = await import('../src/prompt.js');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  await fs.mkdir(prompt.PROMPTS_DIR, { recursive: true });
  const desktopFile = path.join(prompt.PROMPTS_DIR, 'desktop.json');
  const hash = (s) => s;
  await fs.writeFile(
    desktopFile,
    JSON.stringify({
      endId: 'desktop',
      history: [
        { hash: 'h1', content: '你是运行在 Operit 中的编程 agent。', software: '', userAgent: '' },
        { hash: 'h2', content: 'You are a helpful assistant.', software: 'a helpful assistant.', userAgent: '' },
      ],
    }),
  );
  const out = await prompt.migrateLegacyDesktopCaptures();
  assert.equal(out.moved.length, 1);
  assert.equal(out.moved[0].to, 'operit');
  const rec = JSON.parse(await fs.readFile(desktopFile, 'utf8'));
  assert.deepEqual(rec.history.map((h) => h.hash), ['h2'], 'desktop 只保留识别不出软件的条目');
  const operitFile = path.join(prompt.PROMPTS_DIR, 'operit.json');
  const op = JSON.parse(await fs.readFile(operitFile, 'utf8'));
  assert.equal(op.endId, 'operit');
  assert.equal(op.history[0].software, 'Operit');
  // 幂等
  const again = await prompt.migrateLegacyDesktopCaptures();
  assert.equal(again.moved.length, 0);
});

test('latestCaptures：历史顺序乱序时按 capturedAt 取最新，不用 history[0]', async () => {
  await loadTempConfig(dataDir);
  const prompt = await import('../src/prompt.js');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  await fs.mkdir(prompt.PROMPTS_DIR, { recursive: true });
  await fs.writeFile(
    path.join(prompt.PROMPTS_DIR, 'operit.json'),
    JSON.stringify({
      endId: 'operit',
      history: [
        { hash: 'old', content: '短提示词', software: 'Operit', capturedAt: 1000 },
        { hash: 'new', content: '新提示词 带工具清单', software: 'Operit', capturedAt: 2000 },
      ],
    }),
  );
  const caps = await prompt.latestCaptures();
  assert.equal(caps.operit.hash, 'new', '应取 capturedAt 最大的那条');
  assert.equal(caps.operit.content, '新提示词 带工具清单');

  // capture 写入后会把历史按时间倒序规整
  await prompt.capture('operit', ['再来一条'], { software: 'Operit' });
  const rec = JSON.parse(await fs.readFile(path.join(prompt.PROMPTS_DIR, 'operit.json'), 'utf8'));
  const times = rec.history.map((h) => h.capturedAt);
  assert.deepEqual(times, times.slice().sort((a, b) => b - a), 'history 应按 capturedAt 倒序');
});

test('对话请求不带 X-End-Id 时按识别出的软件生成端 id（operit），不再默认进 desktop', async () => {
  const { loadTempConfig: loadCfg } = await import('./helpers.mjs');
  const cfg = await loadCfg(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.upstream.baseUrl = '';
  const { handleChat } = await import('../src/loop.js');
  const store = await import('../src/store.js');
  const res = {
    status: 0,
    headers: null,
    body: '',
    writableEnded: false,
    writeHead(s, h) {
      this.status = s;
      this.headers = h;
    },
    write() {
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    on() {},
    setHeader() {},
  };
  const req = {
    method: 'POST',
    headers: {},
    on(ev, cb) {
      if (ev === 'data') cb(Buffer.from('{}'));
      if (ev === 'end') cb();
    },
  };
  // 上游不可用时 handleChat 会抛错；这里主要验证进入请求后的端登记
  const p = handleChat(
    req,
    res,
    {
      model: 'mock',
      stream: false,
      messages: [
        { role: 'system', content: '你是运行在 Operit 中的编程 agent。' },
        { role: 'user', content: '你好' },
      ],
    },
  ).catch(() => {});
  for (let i = 0; i < 50 && !store.getRegistry().ends?.operit; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await p;
  const ends = store.getRegistry().ends || {};
  assert.ok(ends.operit, '应按软件名自动登记 operit 端');
  assert.equal(ends.operit.name, 'Operit');
  assert.equal(ends.desktop, undefined, '未显式带端标识的 Operit 请求不应再落到 desktop');
});
