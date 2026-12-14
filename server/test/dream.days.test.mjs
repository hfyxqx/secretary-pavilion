import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

test('consolidateDays 生效：显式 days 收窄/放宽梦境语料窗口', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.consciousness.dreaming = { corpusDays: 2, minPromoteConfidence: 0.6, maxCandidates: 10 };
  let calls = 0;
  const mock = await startMockServer(async (req, res, body) => {
    calls += 1;
    const sys = body.messages?.find((m) => m.role === 'system')?.content || '';
    const reply = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(obj) } }] }));
    };
    if (sys.includes('梦境整理器·Light')) {
      reply({ candidates: [] });
      return;
    }
    if (sys.includes('梦境整理器·REM')) {
      reply({ patterns: [], repeatedThemes: [], contradictions: [] });
      return;
    }
    reply({ scored: [] });
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';

  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const transcript = await import('../src/consciousness/transcript.js');
    const dreaming = await import('../src/consciousness/dreaming.js');
    const { todayStr } = await import('../src/util.js');

    transcript.appendEvent({
      sessionId: 'sDays',
      endId: 'desktop',
      type: 'user',
      content: '两天前的对话内容，用来验证语料窗口',
      at: Date.now() - 2 * 86400000 + 60000,
    });

    const narrow = await dreaming.runDreamPipeline({ date: todayStr(), days: 1 });
    assert.equal(narrow.skipped, 'empty', `days:1 应排除两天前事件: ${JSON.stringify(narrow)}`);
    assert.equal(calls, 0, '语料为空不得调用模型');

    const wide = await dreaming.runDreamPipeline({ date: todayStr(), days: 5 });
    assert.ok(wide.skipped !== 'empty', `days:5 应包含两天前事件: ${JSON.stringify(wide)}`);
    assert.ok(calls >= 1, '宽窗口应进入模型管线');
  } finally {
    await mock.close();
  }
});
