import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('向量后端：无 DLL 回退 blob，余弦检索可用', async () => {
  await loadTempConfig(dataDir);
  const db = await import('../src/consciousness/db.js');
  const opened = await db.open();
  assert.equal(opened.ready, true);
  // 确定性模拟「扩展缺失」：不依赖运行机器上是否恰好装过 vec0.dll
  process.env.SECRETARY_VEC_DLL = `${dataDir}/missing/vec0.dll`;
  const vec = await import('../src/consciousness/vec.js');
  const init = await vec.init(4);
  assert.equal(init.backend, 'blob');
  assert.equal(vec.vectorBackend(), 'blob');

  const h = db.getDb();
  const insert = h.prepare(
    'INSERT INTO memory_index_chunks (chunk_rowid, id, path, source, start_line, end_line, hash, model, text, embedding, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  const buf = (arr) => Buffer.from(Float32Array.from(arr).buffer);
  insert.run(1, 'c1', 'sessions:s1', 'sessions', 1, 2, 'h1', 'm', '面向相似', buf([1, 0, 0, 0]), Date.now());
  insert.run(2, 'c2', 'sessions:s2', 'sessions', 1, 2, 'h2', 'm', '另一句', buf([0, 1, 0, 0]), Date.now());

  const hits = vec.blobSearch(Float32Array.from([1, 0, 0, 0]), 2);
  assert.equal(hits[0].chunkRowid, 1);
  assert.ok(hits[0].distance < hits[1].distance);
  assert.equal(vec.vecSearch(Float32Array.from([1, 0, 0, 0]), 2), null); // blob 后端不提供 vecSearch
});
