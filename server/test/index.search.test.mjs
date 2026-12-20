import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import crypto from 'node:crypto';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

function detVec(text, dims) {
  const hash = crypto.createHash('sha256').update(String(text)).digest();
  let seed = hash.readUInt32LE(0) || 1;
  const vec = new Array(dims);
  let norm = 0;
  for (let i = 0; i < dims; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const v = (seed / 4294967296) * 2 - 1;
    vec[i] = v;
    norm += v * v;
  }
  const n = Math.sqrt(norm) || 1;
  return vec.map((v) => v / n);
}

test('检索层：会话取原文、KB 独有分区、trigram、回原文、删会话去尸、孤儿清理', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding = { provider: 'ollama', baseUrl: '', model: 'mock-embed', dims: 8, apiKey: '', batch: 16 };
  const mock = await startMockServer(async (req, res, body) => {
    if (req.url === '/api/embed' || req.url === '/v1/embeddings') {
      const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/embed') {
        res.end(JSON.stringify({ embeddings: inputs.map((t) => detVec(t, 8)) }));
      } else {
        res.end(
          JSON.stringify({ data: inputs.map((t, index) => ({ index, embedding: detVec(t, 8) })) }),
        );
      }
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  cfg.consciousness.embedding.baseUrl = mock.url;
  cfg.upstream.baseUrl = mock.url;

  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const fs = await import('node:fs');
    const root = path.join(dataDir, 'consciousness');
    const vault = path.join(dataDir, 'wiki');
    // KB 独有分区
    fs.mkdirSync(path.join(vault, '40-知识'), { recursive: true });
    fs.writeFileSync(path.join(vault, '40-知识', '测试知识.md'), '# 测试知识库\n\n配下载器用 Motrix 比较稳。\n');
    fs.mkdirSync(path.join(vault, '30-背景'), { recursive: true });
    fs.writeFileSync(path.join(vault, '30-背景', '人物.md'), '# 人物\n\n铭的画像：重视本地可控。\n');
    // 不应进索引的 md
    fs.mkdirSync(path.join(vault, '20-对话'), { recursive: true });
    fs.writeFileSync(path.join(vault, '20-对话', '2026-12-11-x.md'), '# 会话导出\n\n不该进索引的对话导出。\n');
    fs.mkdirSync(path.join(vault, '70-系统'), { recursive: true });
    fs.writeFileSync(path.join(vault, '70-系统', 'sys.md'), '# 系统\n\n系统文件不进索引。\n');
    fs.mkdirSync(path.join(root, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(root, 'memory', '2026-12-11.md'), '# 2026-12-11\n\n- 每日笔记不进索引。\n');
    fs.mkdirSync(path.join(root, 'memory', 'dreaming', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(root, 'memory', 'dreaming', 'deep', '2026-12-11.md'), '# Deep\n\n蒸馏产物不得入索引。\n');

    const transcript = await import('../src/consciousness/transcript.js');
    transcript.appendEvent({ sessionId: 'sIdx', endId: 'desktop', type: 'user', content: '我更喜欢本地部署而不是云服务' });
    transcript.appendEvent({ sessionId: 'sIdx', endId: 'desktop', type: 'assistant', content: '配下载器用 Motrix 比较稳，本地部署也一样' });

    const idx = await import('../src/consciousness/index.js');
    const rebuild = await idx.rebuildIndex({ force: true });
    assert.equal(rebuild.ok, true, JSON.stringify(rebuild));
    assert.equal(rebuild.vectors, true);
    assert.equal(rebuild.counts.equal, true);

    const db = await import('../src/consciousness/db.js');
    const srcPaths = db.getDb().prepare('SELECT path FROM memory_index_sources ORDER BY path').all().map((r) => r.path);
    assert.ok(srcPaths.includes('sessions:sIdx'));
    assert.ok(srcPaths.includes('kb:40-知识/测试知识.md'));
    assert.ok(srcPaths.includes('kb:30-背景/人物.md'));
    assert.ok(!srcPaths.some((p) => p.includes('20-对话')), '会话导出 md 不得进索引');
    assert.ok(!srcPaths.some((p) => p.includes('70-系统')), '系统层不得进索引');
    assert.ok(!srcPaths.some((p) => p.includes('00-规则')), '规则层不得进索引');
    assert.ok(!srcPaths.some((p) => p.toLowerCase().endsWith('readme.md')), '分区 README 是导航指针，不入索引');
    assert.ok(!srcPaths.some((p) => p.includes('memory/2026-12-11.md')), '每日笔记不得进索引');
    assert.ok(!srcPaths.some((p) => p.includes('dreaming')), '蒸馏产物不得进索引（规则8）');

    // FTS trigram 中文子串
    const { searchFts, recallSearch, openOriginal } = await import('../src/consciousness/indexSearch.js');
    const ftsHits = searchFts('Motrix 比较稳', 5);
    assert.ok(ftsHits.length > 0, 'trigram 应命中中文片段');
    assert.ok(ftsHits.some((h) => h.row.path.startsWith('sessions:') || h.row.path.includes('测试知识')));

    const recalled = await recallSearch('配下载器 Motrix', { topK: 5 });
    assert.ok(recalled.hits.length > 0);
    const sessionHit = recalled.hits.find((h) => h.source === 'sessions');
    assert.ok(sessionHit, '会话命中应来自 transcript_events');
    assert.equal(sessionHit.sessionId, 'sIdx');
    const original = await openOriginal(sessionHit);
    assert.equal(original.kind, 'session');
    assert.ok(original.events.length > 0, '命中必须能回原文');

    const kbHit = recalled.hits.find((h) => h.source === 'kb' && String(h.rel || '').includes('测试知识'));
    assert.ok(kbHit, 'KB 独有分区应命中「测试知识」');
    const kbOriginal = await openOriginal(kbHit);
    assert.ok(kbOriginal.content.includes('Motrix'));

    // 归档（未删）→ 召回标注 archived，块保留；第二次重建必须是增量（P1/scopeHash 回归）
    const nodes = await import('../src/consciousness/sessionNodes.js');
    const node = nodes.nodeBySessionId('sIdx');
    nodes.markNodeArchived(node.session_key);
    const rebuild2 = await idx.rebuildIndex({});
    assert.equal(rebuild2.full, false, 'scopeHash 应命中，走增量重建');
    const recalled2 = await recallSearch('本地部署', { topK: 5 });
    const hit2 = recalled2.hits.find((h) => h.sessionId === 'sIdx');
    assert.equal(Boolean(hit2?.archived), true, '归档会话召回应标注 archived');

    // 删除 → 重建去尸，召回不再命中
    const archive = await import('../src/consciousness/archive.js');
    archive.archiveSession({ sessionId: 'sIdx', sessionKey: node.session_key, reason: 'deleted' });
    archive.removeEvents('sIdx');
    const rebuild3 = await idx.rebuildIndex({});
    assert.equal(rebuild3.full, false, '删除会话后重建仍是增量');
    assert.ok(rebuild3.removed >= 1, '死会话源应被移除');
    assert.equal(rebuild3.counts.equal, true, '三表行数必须一致');
    const remaining = Number(
      db.getDb().prepare("SELECT COUNT(*) AS n FROM memory_index_chunks WHERE path = 'sessions:sIdx'").get().n,
    );
    assert.equal(remaining, 0, '删会话后索引块必须清掉（规则1）');
    const orphanRowids = Number(
      db
        .getDb()
        .prepare('SELECT COUNT(*) AS n FROM memory_index_chunks_vec_rowids WHERE id NOT IN (SELECT id FROM memory_index_chunks)')
        .get().n,
    );
    assert.equal(orphanRowids, 0, 'vec_rowids 不得留孤儿（KB 正常块允许存在）');
    const recalled3 = await recallSearch('本地部署', { topK: 5 });
    assert.ok(!recalled3.hits.some((h) => h.sessionId === 'sIdx'));

    // 孤儿向量行清理
    db.getDb().prepare('INSERT INTO memory_index_chunks_vec_rowids (id, chunk_id, chunk_offset) VALUES (?,?,0)').run('orphan-1', 999999);
    const purged = idx.purgeOrphanVectors();
    assert.ok(purged >= 1);
    assert.equal(
      Number(db.getDb().prepare("SELECT COUNT(*) AS n FROM memory_index_chunks_vec_rowids WHERE id = 'orphan-1'").get().n),
      0,
    );
  } finally {
    await mock.close();
  }
});
