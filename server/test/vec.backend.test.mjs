import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('vec0 后端：扩展在场时真正启用并可写读向量；不在场回退 blob', async () => {
  await loadTempConfig(dataDir);
  const { VEC_DLL } = await import('../src/consciousness/vecEnsure.js');
  const hasDll = await fs.access(VEC_DLL).then(
    () => true,
    () => false,
  );
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const db = await import('../src/consciousness/db.js');
  const vec = await import('../src/consciousness/vec.js');

  if (!hasDll) {
    assert.equal(vec.vectorBackend(), 'blob', '无扩展应回退 blob');
    return;
  }

  assert.equal(vec.vectorBackend(), 'vec0', `扩展在场应启用 vec0，实际 ${vec.vectorBackend()}`);
  const shadows = db
    .getDb()
    .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'memory_index_vec0%'")
    .all()
    .map((r) => r.name);
  assert.ok(
    shadows.some((n) => n.endsWith('_rowids')),
    `vec0 影子表不得与业务表重名、应已创建: ${shadows.join(',')}`,
  );

  vec.resetVecTable(8);
  const f32 = new Float32Array(8).fill(0.25);
  vec.vecUpsert(424242, f32);
  const hits = vec.vecSearch(f32, 3);
  assert.equal(hits[0]?.chunkRowid, 424242, `向量检索应命中写入行: ${JSON.stringify(hits)}`);
});
