import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('P1 回归：维护第 5 步按 path/source 清理死会话块与 vec_rowids（含未及时重建窗口）', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.consciousness.knowledge.themesPerRun = 0;
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  const transcript = await import('../src/consciousness/transcript.js');
  const idx = await import('../src/consciousness/index.js');
  const archive = await import('../src/consciousness/archive.js');
  const db = await import('../src/consciousness/db.js');

  transcript.appendEvent({ sessionId: 'sDead', endId: 'desktop', type: 'user', content: '这条会话之后会被删除' });
  const first = await idx.rebuildIndex({ force: true });
  assert.equal(first.counts.equal, true);
  assert.ok(Number(db.getDb().prepare('SELECT COUNT(*) AS n FROM memory_index_chunks').get().n) > 0);

  // 制造窗口：会话已死，但索引尚未重建
  archive.archiveSession({ sessionId: 'sDead', sessionKey: 'session:sDead', reason: 'deleted' });
  archive.removeEvents('sDead');

  const maintenance = await import('../src/consciousness/maintenance.js');
  const result = await maintenance.runDailyMaintenance();
  assert.equal(result.steps.indexPurge.ok, true, JSON.stringify(result.steps.indexPurge));
  assert.ok(result.steps.indexPurge.deadRemoved >= 1, '死会话源应被第 5 步清掉');
  assert.equal(
    Number(db.getDb().prepare("SELECT COUNT(*) AS n FROM memory_index_chunks WHERE path = 'sessions:sDead'").get().n),
    0,
  );
  assert.equal(Number(db.getDb().prepare('SELECT COUNT(*) AS n FROM memory_index_chunks_vec_rowids').get().n), 0, 'vec_rowids 不得残留');
  const counts = idx.verifyCounts();
  assert.equal(counts.equal, true, JSON.stringify(counts));

  const health = await import('../src/consciousness/health.js');
  const report = await health.healthReport();
  const deadCheck = report.checks.find((c) => c.name === '索引死块');
  assert.ok(deadCheck && deadCheck.ok, `健康巡检死块应为 0：${JSON.stringify(deadCheck)}`);
});
