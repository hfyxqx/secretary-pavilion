import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('回归：死源清理后源 id 复用不得触发 paths_fts 冲突；增量重建可继续；无向量时三表口径成立', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.consciousness.knowledge.themesPerRun = 0;
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  const transcript = await import('../src/consciousness/transcript.js');
  const idx = await import('../src/consciousness/index.js');
  const archive = await import('../src/consciousness/archive.js');
  const maintenance = await import('../src/consciousness/maintenance.js');
  const db = await import('../src/consciousness/db.js');

  transcript.appendEvent({ sessionId: 'dead1', endId: 'desktop', type: 'user', content: '将要被删的会话关键字 deadword' });
  await idx.rebuildIndex({ force: true });

  // 制造死源并让维护第 5 步清理（历史 bug：paths_fts 残留 + id 复用 → 增量约束失败）
  archive.archiveSession({ sessionId: 'dead1', sessionKey: 'session:dead1', reason: 'deleted' });
  archive.removeEvents('dead1');
  const m = await maintenance.runDailyMaintenance();
  assert.equal(m.steps.indexPurge.ok, true, JSON.stringify(m.steps.indexPurge));
  assert.equal(Number(db.getDb().prepare('SELECT COUNT(*) AS n FROM memory_index_paths_fts').get().n), 0, 'paths_fts 不得残留孤儿');

  // 新会话入库 → 增量重建（不 force）必须成功，且能搜到
  transcript.appendEvent({ sessionId: 'live2', endId: 'desktop', type: 'user', content: '新会话关键字 liveword' });
  const rebuild = await idx.rebuildIndex({});
  assert.equal(rebuild.full, false, '必须走增量而非全量');
  assert.ok(rebuild.chunks >= 1, '新会话必须重新入索引');
  assert.equal(rebuild.counts.equal, true, JSON.stringify(rebuild.counts));

  const { searchFts } = await import('../src/consciousness/indexSearch.js');
  const hits = searchFts('liveword', 5);
  assert.ok(hits.length >= 1, '清理死源后新增内容必须可检索');

  const counts = idx.verifyCounts();
  assert.equal(counts.vecExpected, 0, '无嵌入时不期望向量');
  assert.equal(counts.vecRows, 0);
  assert.equal(counts.pathsFts, counts.sources);
  assert.equal(counts.equal, true, JSON.stringify(counts));
});
