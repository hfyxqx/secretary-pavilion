import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

test('上游连接失败自动重试：首次断连后重发并拿到流式结果', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  const cfg = getConfig();
  let hits = 0;
  const mock = await startMockServer(async (req, res) => {
    hits += 1;
    if (hits === 1) {
      res.destroy();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '重试成功' } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  try {
    const { callUpstreamStream } = await import('../src/upstream.js');
    const frames = [];
    for await (const frame of await callUpstreamStream({ model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] })) {
      frames.push(frame);
    }
    assert.equal(hits, 2, '首次失败后重发一次');
    assert.equal(frames[0]?.choices?.[0]?.delta?.content, '重试成功');
  } finally {
    await mock.close();
  }
});

test('上游 HTTP 错误不重试，直接抛出带状态码的错误', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  const cfg = getConfig();
  let hits = 0;
  const mock = await startMockServer(async (req, res) => {
    hits += 1;
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end('{"error":"bad request"}');
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const { callUpstreamStream } = await import('../src/upstream.js');
    await assert.rejects(
      () => callUpstreamStream({ model: 'mock-model', messages: [] }),
      /上游调用失败 400/,
    );
    assert.equal(hits, 1);
  } finally {
    await mock.close();
  }
});
