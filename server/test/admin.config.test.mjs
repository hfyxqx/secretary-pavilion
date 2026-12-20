import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    headersSent: false,
    writableEnded: false,
    writeHead(s, h) {
      this.status = s;
      this.headers = h;
      this.headersSent = true;
    },
    setHeader() {},
    end(d) {
      if (d !== undefined) this.body += String(d);
      this.writableEnded = true;
    },
  };
}

function fakeReq(method, body = undefined) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  stream.method = method;
  stream.headers = { 'content-type': 'application/json' };
  return stream;
}

test('管理端配置往返：GET→改一项→PUT 不丢上游列表与已保存密钥；schedule 可写', async () => {
  await loadTempConfig(dataDir);
  const { updateConfig, getConfig } = await import('../src/config.js');
  await updateConfig({
    upstreams: [
      { id: 'default', name: '默认主 API', baseUrl: 'http://127.0.0.1:19901/v1', model: 'm1', apiKey: 'sk-saved', apiKeyEnv: '', forceModel: true, extraHeaders: {} },
      { id: 'backup', name: '备用', baseUrl: 'http://127.0.0.1:19902/v1', model: 'm2', apiKey: 'sk-backup', apiKeyEnv: '', forceModel: true, extraHeaders: {} },
    ],
    defaultUpstreamId: 'default',
  });
  const { adminRoutes } = await import('../src/routes/admin.js');
  const getRes = fakeRes();
  await adminRoutes(fakeReq('GET'), getRes, new URL('http://x/v1/admin/config'));
  const got = JSON.parse(getRes.body).config;
  assert.equal(got.upstreams.length, 2);
  assert.equal(got.upstreams[0].apiKey, '******');
  // 模拟界面拿 GET 结果改一项再整体 PUT 回去
  got.recycleBin = { retentionDays: 14 };
  got.consciousness.schedule = { ...(got.consciousness.schedule || {}), enabled: false, tidy: '22:45' };
  const putRes = fakeRes();
  await adminRoutes(fakeReq('PUT', { ...got }), putRes, new URL('http://x/v1/admin/config'));
  assert.equal(putRes.status, 200);
  const next = getConfig();
  assert.equal(next.upstreams.length, 2, 'PUT 后上游列表不得丢失');
  assert.equal(next.upstreams.find((u) => u.id === 'backup').apiKey, 'sk-backup', '脱敏星号回写后应还原原密钥');
  assert.equal(next.defaultUpstreamId, 'default');
  assert.equal(next.recycleBin.retentionDays, 14);
  assert.equal(next.consciousness.schedule.enabled, false);
  assert.equal(next.consciousness.schedule.tidy, '22:45');
  assert.equal(next.consciousness.schedule.dream, '23:30', '未改的 schedule 项保留');
});

test('Mem0 检查连接会真实请求地址：可达 ready、不可达报错', async () => {
  await loadTempConfig(dataDir);
  const { adminRoutes } = await import('../src/routes/admin.js');
  const mock = await startMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  try {
    const okRes = fakeRes();
    await adminRoutes(fakeReq('POST', { provider: 'mem0', baseUrl: mock.url }), okRes, new URL('http://x/v1/admin/consciousness/test'));
    const okJson = JSON.parse(okRes.body);
    assert.equal(okJson.info.ready, true, JSON.stringify(okJson));
    assert.equal(mock.calls.length, 1, '必须真的向地址发出请求');

    const badRes = fakeRes();
    await adminRoutes(fakeReq('POST', { provider: 'mem0', baseUrl: 'http://127.0.0.1:9' }), badRes, new URL('http://x/v1/admin/consciousness/test'));
    const badJson = JSON.parse(badRes.body);
    assert.equal(badJson.info.ready, false);
    assert.ok(badJson.info.error, '不可达要有明确错误');
  } finally {
    await mock.close();
  }
});
