import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

test('梦境三段：Light/REM/Deep 落盘、证据校验、晋级 MEMORY；空语料零调用', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.consciousness.dreaming = { corpusDays: 2, minPromoteConfidence: 0.6, maxCandidates: 10 };

  let lastCorpus = '';
  let badEvidence = false;
  let chatCalls = 0;
  const mock = await startMockServer(async (req, res, body) => {
    const sys = body.messages?.find((m) => m.role === 'system')?.content || '';
    const user = body.messages?.find((m) => m.role === 'user')?.content || '';
    const reply = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(obj) } }] }));
    };
    if (sys.includes('梦境整理器·Light')) {
      chatCalls += 1;
      lastCorpus = (/路径：(.+)/.exec(user) || [])[1] || 'missing.txt';
      reply({ candidates: [{ text: '用户偏好本地部署', confidence: 0.9, kind: 'memory', evidence: [{ file: lastCorpus.trim(), line: 4 }] }] });
      return;
    }
    if (sys.includes('梦境整理器·Deep')) {
      chatCalls += 1;
      reply({
        scored: [
          {
            text: '用户偏好本地部署',
            score: 0.9,
            confidence: 0.9,
            kind: 'memory',
            evidence: [{ file: lastCorpus.trim(), line: badEvidence ? 999 : 4 }],
            promote: true,
          },
        ],
      });
      return;
    }
    if (sys.includes('梦境整理器·REM')) {
      chatCalls += 1;
      reply({ patterns: ['重复主题A'], repeatedThemes: ['本地部署'], contradictions: [] });
      return;
    }
    reply({});
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';

  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const transcript = await import('../src/consciousness/transcript.js');
    const identity = await import('../src/identity.js');
    const dreaming = await import('../src/consciousness/dreaming.js');

    // 空语料：0 次调用
    const empty = await dreaming.runDreamPipeline({ date: '2026-01-01' });
    assert.equal(empty.skipped, 'empty');
    assert.equal(chatCalls, 0, '空语料不得产生模型调用');

    // 写入两条普通事件 + 一条 cron（应被过滤）
    transcript.appendEvent({ sessionId: 'sDream', endId: 'desktop', type: 'user', content: '我更喜欢本地部署而不是云服务' });
    transcript.appendEvent({ sessionId: 'sDream', endId: 'desktop', type: 'assistant', content: '好的，记下了' });
    transcript.appendEvent({ sessionId: 'sCron', endId: 'cron', kind: 'cron', type: 'user', content: '定时任务内部流程，不该进入语料' });

    const out = await dreaming.runDreamPipeline({ date: (await import('../src/util.js')).todayStr() });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.promoted, 1);
    assert.equal(chatCalls, 3, 'Light/REM/Deep 各一次');

    const fs = await import('node:fs');
    const { todayStr } = await import('../src/util.js');
    const date = todayStr();
    const root = path.join(dataDir, 'consciousness');
    assert.ok(fs.existsSync(path.join(root, 'memory', 'dreaming', 'light', `${date}.md`)));
    assert.ok(fs.existsSync(path.join(root, 'memory', 'dreaming', 'rem', `${date}.md`)));
    assert.ok(fs.existsSync(path.join(root, 'memory', 'dreaming', 'deep', `${date}.md`)));

    const memory = await identity.readDoc('MEMORY.md');
    assert.ok(memory.includes('用户偏好本地部署'), '晋级内容应写入 MEMORY.md（无日期段）');
    assert.ok(!/## 整理于 \d{4}/.test(memory), '核心文件不得出现日期段');
    const dreams = await identity.readDoc('DREAMS.md');
    assert.ok(dreams.includes('梦境'), 'DREAMS 应有整理日志');

    const corpusDir = path.join(root, '.dreams', 'session-corpus');
    const corpusText = fs.readFileSync(path.join(corpusDir, `${date}.txt`), 'utf8');
    assert.ok(corpusText.includes('本地部署'));
    assert.ok(!corpusText.includes('定时任务内部流程'), 'cron 会话应从语料剔除');

    // 证据不可解析 → 不晋级（重置游标模拟下一轮仍有语料）
    badEvidence = true;
    const db = await import('../src/consciousness/db.js');
    db.kvSet('corpus.cursorTs', '0');
    const before = await identity.readDoc('MEMORY.md');
    const bad = await dreaming.runDreamPipeline({ date });
    assert.equal(bad.promoted, 0);
    assert.equal(await identity.readDoc('MEMORY.md'), before, '证据不可解析不得写入');
  } finally {
    await mock.close();
  }
});
