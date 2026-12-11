import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

test('嵌入：Ollama /api/embed 与 OpenAI /v1/embeddings 双通道 + 维度校验', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  const { embedBatch, embeddingStatus } = await import('../src/consciousness/embedding.js');

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url === '/api/embed') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ embeddings: body.input.map(() => new Array(8).fill(0.1)) }));
      return;
    }
    if (req.url === '/v1/embeddings') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: body.input.map((_, index) => ({ index, embedding: new Array(8).fill(0.2) })),
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  try {
    const cfg = getConfig().consciousness.embedding;
    cfg.provider = 'ollama';
    cfg.baseUrl = mock.url;
    cfg.dims = 8;
    const vecs = await embedBatch(['你好', '世界']);
    assert.equal(vecs.length, 2);
    assert.equal(vecs[0].length, 8);
    assert.equal(embeddingStatus().dims, 8);

    cfg.provider = 'openai';
    cfg.baseUrl = mock.url;
    const vecs2 = await embedBatch(['a']);
    assert.ok(Math.abs(vecs2[0][0] - 0.2) < 1e-6);

    // 维度不符应报错（重试后抛）
    cfg.provider = 'ollama';
    cfg.dims = 16;
    await assert.rejects(() => embedBatch(['x']));

    // provider=none 不调用
    cfg.provider = 'none';
    assert.deepEqual(await embedBatch(['x']), []);
  } finally {
    await mock.close();
  }
});
