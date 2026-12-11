import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

test('梦境部分失败：REM/Deep 失败不推进语料游标，次日可重跑同一批语料', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.consciousness.dreaming = { corpusDays: 2, minPromoteConfidence: 0.6, maxCandidates: 10 };
  let remFail = true;
  let lastCorpus = '';
  const calls = { light: 0, rem: 0, deep: 0 };
  const mock = await startMockServer(async (req, res, body) => {
    const sys = body.messages?.find((m) => m.role === 'system')?.content || '';
    const user = body.messages?.find((m) => m.role === 'user')?.content || '';
    const send = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(obj) } }] }));
    };
    if (sys.includes('梦境整理器·Light')) {
      calls.light += 1;
      lastCorpus = (/路径：(.+)/.exec(user) || [])[1] || 'missing.txt';
      send({ candidates: [{ text: '用户偏好本地部署', confidence: 0.9, kind: 'memory', evidence: [{ file: lastCorpus.trim(), line: 4 }] }] });
      return;
    }
    if (sys.includes('梦境整理器·REM')) {
      calls.rem += 1;
      if (remFail) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('mock rem failure');
        return;
      }
      send({ patterns: ['本地优先'], repeatedThemes: [], contradictions: [] });
      return;
    }
    if (sys.includes('梦境整理器·Deep')) {
      calls.deep += 1;
      send({
        scored: [
          {
            text: '用户偏好本地部署',
            score: 0.9,
            confidence: 0.9,
            kind: 'memory',
            evidence: [{ file: lastCorpus.trim(), line: 4 }],
            promote: true,
          },
        ],
      });
      return;
    }
    send({});
  });
  cfg.upstream.baseUrl = mock.url;

  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const transcript = await import('../src/consciousness/transcript.js');
    const dreaming = await import('../src/consciousness/dreaming.js');
    const db = await import('../src/consciousness/db.js');
    const identity = await import('../src/identity.js');

    transcript.appendEvent({ sessionId: 'sPart', endId: 'desktop', type: 'user', content: '我更喜欢本地部署，稳定' });

    const first = await dreaming.runDreamPipeline();
    assert.ok(first.error, 'REM 失败应返回 error');
    assert.equal(calls.light, 1);
    assert.equal(calls.rem, 1);
    assert.equal(calls.deep, 0);
    const cursorAfterFail = db.kvGet('corpus.cursorTs');
    assert.ok(!cursorAfterFail || Number(cursorAfterFail) === 0, '失败不得推进语料游标');

    remFail = false;
    const second = await dreaming.runDreamPipeline();
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(calls.light, 2, '次日必须重新喂同一批语料');
    assert.equal(second.promoted, 1);
    assert.ok(Number(db.kvGet('corpus.cursorTs')) > 0, '全部成功后才推进游标');
    assert.ok((await identity.readDoc('MEMORY.md')).includes('用户偏好本地部署'));
  } finally {
    await mock.close();
  }
});
