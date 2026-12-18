import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

test('内置小模型：默认中文/英文选装注册表、ollama 迁移、worker 实际嵌入', async () => {
  const cfg = await loadTempConfig(dataDir);
  const models = await import('../src/consciousness/embedModels.js');
  assert.equal(models.defaultEmbedModel().id, 'bge-small-zh-v1.5');
  assert.equal(models.defaultEmbedModel().dims, 512);
  assert.equal(models.resolveEmbedModel('en').id, 'bge-small-en-v1.5');
  assert.equal(models.resolveEmbedModel('bge-small-en-v1.5').dims, 384);

  // 旧的 ollama+bge-m3 配置在 updateConfig 时迁移到内置中文小模型
  cfg.consciousness.embedding = {
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    model: 'bge-m3',
    dims: 1024,
    apiKey: '',
    batch: 16,
  };
  const { updateConfig } = await import('../src/config.js');
  await updateConfig({});
  const emb = cfg.consciousness.embedding;
  assert.equal(emb.provider, 'embedded');
  assert.equal(emb.model, 'bge-small-zh-v1.5');
  assert.equal(emb.dims, 512);
  assert.equal(emb.batch, 8);
  assert.equal(emb.idleUnloadSec, 120);

  if (!models.isEmbedRuntimeInstalled() || !models.isEmbedModelInstalled('zh')) {
    console.log('[跳过] 本机尚未安装 tools/embed 运行时或中文模型');
    return;
  }
  const { embedBatch, embedOne, embeddingStatus } = await import('../src/consciousness/embedding.js');
  const { stopEmbedWorker } = await import('../src/consciousness/embedLocal.js');
  cfg.consciousness.embedding.idleUnloadSec = 0;
  try {
    const st = embeddingStatus();
    assert.equal(st.provider, 'embedded');
    assert.equal(st.model, 'bge-small-zh-v1.5');
    assert.equal(st.dims, 512);
    assert.equal(st.ready, true);

    const vecs = await embedBatch(['工具循环为什么停止', '今天天气怎么样']);
    assert.equal(vecs.length, 2);
    assert.equal(vecs[0].length, 512);
    assert.equal(vecs[0] instanceof Float32Array, true);
    const q = await embedOne('工具循环为什么停止');
    assert.ok(cosine(q, vecs[0]) > 0.99, '同一句话应几乎完全相似');
    assert.ok(cosine(q, vecs[0]) > cosine(q, vecs[1]), '同义语义应比无关句子更近');
  } finally {
    stopEmbedWorker();
  }
});

test('内置嵌入 worker：空闲超时后自动卸载释放内存', async () => {
  const cfg = await loadTempConfig(dataDir);
  const models = await import('../src/consciousness/embedModels.js');
  if (!models.isEmbedRuntimeInstalled() || !models.isEmbedModelInstalled('zh')) return;
  cfg.consciousness.embedding = {
    provider: 'embedded',
    model: 'bge-small-zh-v1.5',
    dims: 512,
    batch: 8,
    idleUnloadSec: 1,
  };
  const { embedLocalBatch, embedWorkerStatus } = await import('../src/consciousness/embedLocal.js');
  try {
    const vecs = await embedLocalBatch({ model: 'bge-small-zh-v1.5', texts: ['空闲卸载测试'], idleUnloadSec: 1 });
    assert.equal(vecs[0].length, 512);
    assert.equal(embedWorkerStatus().running, true);
    let stopped = false;
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      if (!embedWorkerStatus().running) {
        stopped = true;
        break;
      }
    }
    assert.equal(stopped, true, '空闲 1 秒后 worker 应自动退出');
  } finally {
    const { stopEmbedWorker } = await import('../src/consciousness/embedLocal.js');
    stopEmbedWorker();
  }
});

test('语言路由：中英片段分别写入对应模型向量，检索按查询语言选模型', async () => {
  const cfg = await loadTempConfig(dataDir);
  const models = await import('../src/consciousness/embedModels.js');
  assert.equal(models.detectTextLang('临时文件应该放在哪里'), 'zh');
  assert.equal(models.detectTextLang('where should temporary scratch files go'), 'en');
  assert.equal(models.detectTextLang('MCP 手怎么老 offline'), 'zh');
  assert.equal(models.detectTextLang('hello 世界'), 'zh');
  if (
    !models.isEmbedRuntimeInstalled() ||
    !models.isEmbedModelInstalled('zh') ||
    !models.isEmbedModelInstalled('en')
  ) {
    console.log('[跳过] 需要中英文两个内置模型都已安装');
    return;
  }
  cfg.consciousness.embedding = {
    provider: 'embedded',
    model: 'bge-small-zh-v1.5',
    dims: 512,
    batch: 8,
    idleUnloadSec: 0,
  };
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const fs = await import('node:fs');
  const path = await import('node:path');
  const vault = path.join(dataDir, 'wiki');
  fs.mkdirSync(path.join(vault, '40-知识'), { recursive: true });
  fs.writeFileSync(
    path.join(vault, '40-知识', '中文笔记.md'),
    '# 中文资料\n\n临时文件统一放进任务目录的 _work 子目录，重做时只清它。\n',
  );
  fs.writeFileSync(
    path.join(vault, '40-知识', 'english-notes.md'),
    '# English notes\n\nTemporary scratch files belong in the _work subfolder inside each task directory when redoing work.\n',
  );
  const idx = await import('../src/consciousness/indexRebuild.js');
  const { stopEmbedWorker } = await import('../src/consciousness/embedLocal.js');
  try {
    const rebuild = await idx.rebuildIndex({ force: true });
    assert.equal(rebuild.ok, true, JSON.stringify(rebuild));
    assert.equal(rebuild.vectors, true, JSON.stringify(rebuild));
    assert.equal(rebuild.counts.equal, true, JSON.stringify(rebuild.counts));

    const db = await import('../src/consciousness/db.js');
    const h = db.getDb();
    const modelCounts = Object.fromEntries(
      h.prepare('SELECT model, COUNT(*) AS n FROM memory_index_chunk_vectors GROUP BY model').all().map((r) => [r.model, Number(r.n)]),
    );
    assert.ok(modelCounts['bge-small-zh-v1.5'] >= 1, JSON.stringify(modelCounts));
    assert.ok(modelCounts['bge-small-en-v1.5'] >= 1, JSON.stringify(modelCounts));

    const { searchVector } = await import('../src/consciousness/indexSearch.js');
    const zhHits = await searchVector('临时文件放哪里', 3);
    assert.ok(zhHits.some((hit) => String(hit.row.path).includes('中文笔记')), JSON.stringify(zhHits.map((x) => x.row.path)));
    const enHits = await searchVector('where should temporary scratch files go', 3);
    assert.ok(enHits.some((hit) => String(hit.row.path).includes('english-notes')), JSON.stringify(enHits.map((x) => x.row.path)));
  } finally {
    stopEmbedWorker();
  }
});
