import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

test('空态：所有任务空跑、0 模型/嵌入调用、索引 0、骨架不被覆盖', async () => {
  const cfg = await loadTempConfig(dataDir);
  let chatCalls = 0;
  let embedCalls = 0;
  const mock = await startMockServer(async (req, res) => {
    if (req.url === '/api/embed' || req.url === '/v1/embeddings') {
      embedCalls += 1;
      res.writeHead(500);
      res.end('{}');
      return;
    }
    chatCalls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '{}' } }] }));
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.consciousness.embedding = { provider: 'ollama', baseUrl: mock.url, model: 'mock', dims: 8, apiKey: '', batch: 8 };
  cfg.consciousness.knowledge.themesPerRun = 2;

  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const identity = await import('../src/identity.js');
    const hashCore = async () => {
      const out = {};
      // DREAMS 是整理日志（允许记空跑账），其余五件不得被改写
      for (const f of ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md']) {
        out[f] = crypto.createHash('sha256').update(await identity.readDoc(f)).digest('hex');
      }
      return out;
    };
    const before = await hashCore();

    const tidy = await import('../src/consciousness/tidy.js');
    const maintenance = await import('../src/consciousness/maintenance.js');
    const dreaming = await import('../src/consciousness/dreaming.js');
    const health = await import('../src/consciousness/health.js');
    const index = await import('../src/consciousness/index.js');
    const profile = await import('../src/consciousness/profile.js');
    const backup = await import('../src/consciousness/backup.js');

    const t = await tidy.tidy();
    assert.equal(t.deleted.length + t.archived.length, 0);

    const m = await maintenance.runDailyMaintenance();
    assert.equal(m.ok, true, JSON.stringify(m.steps));
    assert.equal(m.steps.themes.pages, 0);

    const d = await dreaming.runDreamPipeline();
    assert.equal(d.skipped, 'empty');

    const p = await profile.runProfileReview();
    assert.equal(p.skipped, 'empty');

    const rebuild = await index.rebuildIndex({ reason: 'empty-check', force: true });
    assert.equal(rebuild.ok, true);
    assert.equal(rebuild.chunks, 0);

    const h = await health.healthReport();
    assert.ok(Array.isArray(h.checks));
    assert.equal(h.checks.some((c) => c.name === '规则查重' && c.ok === false), false);

    const bk = await backup.backupNow({ reason: 'empty-check' });
    assert.equal(bk.ok, true);

    assert.equal(chatCalls, 0, '空态不得产生任何模型调用');
    assert.equal(embedCalls, 0, '空态不得产生任何嵌入调用');
    assert.deepEqual(await hashCore(), before, '空态跑任务不得改写五件核心文档');
    const dreams = await identity.readDoc('DREAMS.md');
    assert.ok(dreams.includes('知识库维护'), 'DREAMS 可记录空跑账');
    const counts = index.verifyCounts();
    assert.equal(counts.chunks, 0);
    assert.equal(counts.equal, true);
  } finally {
    await mock.close();
  }
});
