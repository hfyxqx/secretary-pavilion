import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(s) {
      this.status = s;
    },
    end(b) {
      this.body = JSON.parse(b);
    },
  };
}

function fakeReq(method, payload) {
  const handlers = {};
  return {
    method,
    on(ev, cb) {
      handlers[ev] = cb;
      if (ev === 'data' && payload !== undefined) cb(Buffer.from(JSON.stringify(payload)));
      if (ev === 'end') cb();
    },
  };
}

test('admin 路由挂载：upstreams、onboarding、identity/consciousness 环境描述', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const { adminRoutes } = await import('../src/routes/admin.js');

  const r1 = fakeRes();
  const hit1 = await adminRoutes(fakeReq('GET'), r1, new URL('http://x/v1/admin/upstreams'));
  assert.equal(hit1, true);
  assert.equal(r1.status, 200);
  assert.ok(Array.isArray(r1.body.upstreams) && r1.body.upstreams.length >= 1);
  assert.ok(r1.body.defaultId);

  const r2 = fakeRes();
  const hit2 = await adminRoutes(fakeReq('GET'), r2, new URL('http://x/v1/admin/onboarding/agents'));
  assert.equal(hit2, true);
  assert.equal(r2.status, 200);
  assert.ok(Array.isArray(r2.body.sources));

  const r3 = fakeRes();
  await adminRoutes(fakeReq('GET'), r3, new URL('http://x/v1/admin/identity'));
  assert.equal(r3.status, 200);
  assert.ok(r3.body.environment.includes('API 代理 / 中继'));
  assert.ok(r3.body.stats.some((s) => s.file === 'tools.md'));

  const r4 = fakeRes();
  await adminRoutes(fakeReq('POST', { provider: 'builtin' }), r4, new URL('http://x/v1/admin/consciousness/test'));
  assert.equal(r4.status, 200);
  assert.ok(Array.isArray(r4.body.docs) && r4.body.docs.some((d) => d.file === 'tools.md'));
  assert.ok(r4.body.environment.includes('API 代理 / 中继'));

  const r5 = fakeRes();
  await adminRoutes(fakeReq('POST', { file: 'SOUL.md', instruction: '' }), r5, new URL('http://x/v1/admin/onboarding/assist'));
  assert.equal(r5.status, 400);

  const r6 = fakeRes();
  await adminRoutes(fakeReq('POST', {}), r6, new URL('http://x/v1/admin/onboarding/prompts/save'));
  assert.equal(r6.status, 400);
});

test('AI 帮写走默认上游且不带内置环境描述；截取保存写入 tools.md', async () => {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  const mock = await startMockServer(async (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: '# 人格\n\nAI 帮写结果' } }] }));
  });
  const cfg = getConfig();
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  cfg.upstream.apiKey = '';
  cfg.upstream.apiKeyEnv = '';
  try {
    const { adminRoutes } = await import('../src/routes/admin.js');
    const r = fakeRes();
    await adminRoutes(
      fakeReq('POST', { file: 'SOUL.md', instruction: '写一份简洁人格', content: '旧的人格' }),
      r,
      new URL('http://x/v1/admin/onboarding/assist'),
    );
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.match(r.body.text, /AI 帮写结果/);
    assert.equal(mock.calls.length, 1);
    const msgs = mock.calls[0].body.messages;
    assert.match(msgs[0].content, /核心文档写作助手/);
    const identity = await import('../src/identity.js');
    assert.ok(!JSON.stringify(msgs).includes(identity.ENV_DESCRIPTION));
    assert.match(msgs[1].content, /旧的人格/);
    assert.match(msgs[1].content, /写一份简洁人格/);
  } finally {
    await mock.close();
  }

  const prompt = await import('../src/prompt.js');
  await prompt.capture('main', ['# 我是客户端的系统提示词'], { software: 'Hermes' });
  const { adminRoutes } = await import('../src/routes/admin.js');
  const r2 = fakeRes();
  await adminRoutes(fakeReq('POST', { end: 'main' }), r2, new URL('http://x/v1/admin/onboarding/prompts/save'));
  assert.equal(r2.status, 200);
  assert.equal(r2.body.file, 'tools.md');
  const identity2 = await import('../src/identity.js');
  const tools = await identity2.readDoc('tools.md');
  assert.match(tools, /## Hermes（main）/);
  assert.match(tools, /我是客户端的系统提示词/);
});
