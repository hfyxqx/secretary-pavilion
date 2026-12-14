import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

async function setup() {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  return cfg;
}

test('schema：三个查询索引存在（ensureSchema 幂等补建）', async () => {
  await setup();
  const db = await import('../src/consciousness/db.js');
  const names = db
    .getDb()
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all()
    .map((r) => r.name);
  assert.ok(names.includes('idx_chunks_path_source'), `缺 memory_index_chunks(path, source) 索引: ${names}`);
  assert.ok(names.includes('idx_nodes_current_session'), `缺 session_nodes(current_session_id) 索引: ${names}`);
  assert.ok(names.includes('idx_events_created_at'), `缺 transcript_events(created_at) 索引: ${names}`);
});

test('增量重建：未变会话不重复处理、不被误删，新增事件只重入该会话', async () => {
  await setup();
  const transcript = await import('../src/consciousness/transcript.js');
  const idx = await import('../src/consciousness/index.js');
  const db = await import('../src/consciousness/db.js');
  const { searchFts } = await import('../src/consciousness/indexSearch.js');

  transcript.appendEvent({ sessionId: 'sKeep', endId: 'desktop', content: '保持关键字 keepword' });
  transcript.appendEvent({ sessionId: 'sChange', endId: 'desktop', content: '变更关键字 changeword 第一版' });
  const first = await idx.rebuildIndex({ force: true });
  assert.equal(first.ok, true);

  const idle = await idx.rebuildIndex({});
  assert.equal(idle.full, false, '必须走增量');
  assert.equal(idle.changed, 0, '未变时不得重复处理');
  assert.equal(idle.removed, 0, '未变会话不得被判为删除');

  transcript.appendEvent({ sessionId: 'sChange', endId: 'desktop', content: '变更关键字 changeword 第二版' });
  const second = await idx.rebuildIndex({});
  assert.equal(second.full, false);
  assert.equal(second.changed, 1, `只应重入变更的 1 个会话: ${JSON.stringify(second)}`);
  assert.equal(second.counts.equal, true, JSON.stringify(second.counts));

  const paths = db
    .getDb()
    .prepare('SELECT path FROM memory_index_sources ORDER BY path')
    .all()
    .map((r) => r.path);
  assert.ok(paths.includes('sessions:sKeep'), '未变会话的源必须保留');
  assert.ok(paths.includes('sessions:sChange'));
  assert.ok(searchFts('keepword', 5).length >= 1, '未变会话仍可检索（未被误删）');
  assert.ok(searchFts('第二版', 5).length >= 1, '新增内容已入索引');
});

test('嵌入失败不回补 → 下一轮增量自动补向量并清 pending', async () => {
  const cfg = await setup();
  let failEmbed = true;
  const mock = await startMockServer(async (req, res, body) => {
    if (req.url === '/api/embed' && !failEmbed) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ embeddings: (body.input || []).map(() => new Array(8).fill(0.1)) }));
      return;
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'boom' }));
  });
  try {
    const emb = cfg.consciousness.embedding;
    emb.provider = 'ollama';
    emb.baseUrl = mock.url;
    emb.dims = 8;

    const transcript = await import('../src/consciousness/transcript.js');
    const idx = await import('../src/consciousness/index.js');
    const db = await import('../src/consciousness/db.js');
    transcript.appendEvent({ sessionId: 'sVec', endId: 'desktop', content: '向量关键字 vectorword' });

    const r1 = await idx.rebuildIndex({ force: true });
    assert.equal(r1.ok, true);
    assert.equal(r1.vectors, false, '嵌入失败时本轮无向量');
    const empty = db.getDb().prepare('SELECT COUNT(*) AS n FROM memory_index_chunks WHERE LENGTH(embedding) > 0').get();
    assert.equal(Number(empty.n), 0);
    const pending = JSON.parse(db.metaGet('embedPending') || '[]');
    assert.ok(pending.includes('sessions:sVec'), `失败源应记入 pending: ${JSON.stringify(pending)}`);

    failEmbed = false;
    const r2 = await idx.rebuildIndex({});
    assert.equal(r2.full, false, '内容未变应走增量');
    assert.equal(r2.vectors, true, `第二轮应回补向量: ${JSON.stringify(r2)}`);
    const filled = db.getDb().prepare('SELECT COUNT(*) AS n FROM memory_index_chunks WHERE LENGTH(embedding) > 0').get();
    assert.ok(Number(filled.n) > 0, '向量必须真正写入');
    assert.deepEqual(JSON.parse(db.metaGet('embedPending') || '[]'), [], '补偿成功后 pending 必须清空');
    assert.equal(r2.counts.equal, true, JSON.stringify(r2.counts));
  } finally {
    await mock.close();
  }
});
