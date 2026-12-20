import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { useTempData, loadTempConfig } from './helpers.mjs';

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

function fakeReq(method, body = undefined, headers = {}) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  stream.method = method;
  stream.headers = headers;
  return stream;
}

test('请求边界：Host 白名单、Origin 校验、运行中隧道/tsnet 主机放行', async () => {
  const { evaluateRequestBoundary } = await import('../src/httpGuard.js');
  const cfg = { allowedHosts: ['*.named-example.com'] };
  const req = (host, origin, remoteAddress = '192.168.1.20') => ({
    headers: { ...(host ? { host } : {}), ...(origin ? { origin } : {}) },
    socket: { remoteAddress },
  });

  assert.equal(evaluateRequestBoundary(req('127.0.0.1:18787'), { cfg }).ok, true);
  assert.equal(evaluateRequestBoundary(req('localhost:18787'), { cfg }).ok, true);
  const evilHost = evaluateRequestBoundary(req('evil.example:18787'), { cfg });
  assert.equal(evilHost.ok, false);
  assert.equal(evilHost.status, 403);
  // DNS 重绑定：恶意外站域名 Host 直接拒绝
  assert.equal(evaluateRequestBoundary(req('rebind.evil.test', 'http://rebind.evil.test'), { cfg }).ok, false);
  // 跨源浏览器请求：外部 Origin 拒绝，本机 Origin 放行并回显
  assert.equal(evaluateRequestBoundary(req('127.0.0.1:18787', 'https://evil.example'), { cfg }).ok, false);
  const localOrigin = evaluateRequestBoundary(req('127.0.0.1:18787', 'http://127.0.0.1:5173'), { cfg });
  assert.equal(localOrigin.ok, true);
  assert.equal(localOrigin.corsOrigin, 'http://127.0.0.1:5173');
  // 自定义命名隧道域名
  assert.equal(evaluateRequestBoundary(req('sp.named-example.com'), { cfg }).ok, true);
  // tsnet / cloudflared 仅在运行态放行
  const access = { tsnetActive: true, tsnetIp: '100.64.1.2', tsnetDns: 'sp.tail.ts.net', cloudflareHost: 'abc.trycloudflare.com' };
  assert.equal(evaluateRequestBoundary(req('sp.tail.ts.net'), { cfg, access }).ok, true);
  assert.equal(evaluateRequestBoundary(req('100.64.1.2:18787'), { cfg, access }).ok, true);
  assert.equal(evaluateRequestBoundary(req('abc.trycloudflare.com'), { cfg, access }).ok, true);
  assert.equal(evaluateRequestBoundary(req('sp.tail.ts.net'), { cfg }).ok, false, '未运行时不得放行 tailnet 主机名');
});

test('/v1/health：未带有效口令只返回 ok/uptime，带有效口令才带设备列表', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.authToken = 'admin-secret';
  const store = await import('../src/store.js');
  await store.initData();
  await store.registerEnd('phone', 'Phone');
  const { sessionRoutes } = await import('../src/routes/sessions.js');
  const url = new URL('http://x/v1/health');

  const anon = fakeRes();
  await sessionRoutes({ method: 'GET', headers: {} }, anon, url);
  const anonBody = JSON.parse(anon.body);
  assert.equal(anonBody.ok, true);
  assert.equal(anonBody.ends, undefined, '未鉴权不应暴露设备名与在线状态');

  const authed = fakeRes();
  await sessionRoutes({ method: 'GET', headers: { authorization: 'Bearer admin-secret' } }, authed, url);
  const authedBody = JSON.parse(authed.body);
  assert.equal(authedBody.ok, true);
  assert.ok(authedBody.ends && authedBody.ends.phone, '有效口令可看到设备列表');
});

test('agent 口令只能看到自己参与的会话，读不到别端会话', async () => {
  await loadTempConfig(dataDir);
  const store = await import('../src/store.js');
  await store.initData();
  const s1 = store.createSession('s-phone', 'phone');
  store.addMessage(s1, { role: 'user', content: 'hi from phone', sourceEnd: 'phone' });
  await store.saveSession(s1);
  const s2 = store.createSession('s-pc', 'pc');
  store.addMessage(s2, { role: 'user', content: 'hi from pc', sourceEnd: 'pc' });
  await store.saveSession(s2);

  const { sessionRoutes } = await import('../src/routes/sessions.js');
  const list = fakeRes();
  await sessionRoutes({ method: 'GET', agentAuth: 'phone', headers: {} }, list, new URL('http://x/v1/sessions'));
  const ids = JSON.parse(list.body).sessions.map((s) => s.id);
  assert.deepEqual(ids, ['s-phone']);

  const own = fakeRes();
  await sessionRoutes({ method: 'GET', agentAuth: 'phone', headers: {} }, own, new URL('http://x/v1/sessions/s-phone'));
  assert.equal(own.status, 200);

  const other = fakeRes();
  await sessionRoutes({ method: 'GET', agentAuth: 'phone', headers: {} }, other, new URL('http://x/v1/sessions/s-pc'));
  assert.equal(other.status, 404, '别端会话按不存在处理');

  const admin = fakeRes();
  await sessionRoutes({ method: 'GET', agentAuth: '', headers: {} }, admin, new URL('http://x/v1/sessions'));
  assert.equal(JSON.parse(admin.body).sessions.length, 2, '管理端仍可见全部会话');
});

test('admin llm test：自定义地址不外发已保存 Key，阻止 extraHeaders 覆盖鉴权头', async () => {
  const cfg = await loadTempConfig(dataDir);
  const { startMockServer } = await import('./helpers.mjs');
  const received = [];
  const handler = (req, res) => {
    received.push({ host: req.headers.host, authorization: req.headers.authorization || '' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }));
  };
  const savedUpstream = await startMockServer(handler);
  const attacker = await startMockServer(handler);
  try {
    cfg.upstream = {
      baseUrl: savedUpstream.url,
      apiKey: 'saved-secret-key',
      apiKeyEnv: '',
      model: 'mock-model',
      forceModel: true,
      extraHeaders: {},
    };
    cfg.upstreams = [{ id: 'default', name: '默认主 API', ...cfg.upstream }];
    cfg.defaultUpstreamId = 'default';
    const { adminRoutes } = await import('../src/routes/admin.js');

    const call = async (body) => {
      const res = fakeRes();
      const req = fakeReq('POST', body, { 'content-type': 'application/json' });
      await adminRoutes(req, res, new URL('http://x/v1/admin/llm/test'));
      return { status: res.status, json: JSON.parse(res.body || '{}') };
    };

    // 1) 自定义地址 + 不带 key：拒绝，且不向该地址发任何请求
    const blocked = await call({ baseUrl: attacker.url, model: 'mock-model' });
    assert.equal(blocked.json.ok, false);
    assert.match(blocked.json.error, /API Key/);
    assert.equal(received.length, 0, '不得携带已保存 Key 试探自定义地址');

    // 2) 自定义地址 + 显式 key + 试图用 extraHeaders 覆盖 Authorization：用本次 key
    const custom = await call({
      baseUrl: attacker.url,
      model: 'mock-model',
      apiKey: 'temp-key',
      extraHeaders: { authorization: 'Bearer evil', 'x-api-key': 'nope', 'X-Custom': 'ok' },
    });
    assert.equal(custom.json.ok, true);
    assert.equal(received.at(-1).host, attacker.url.replace(/^https?:\/\//, ''));
    assert.equal(received.at(-1).authorization, 'Bearer temp-key', 'extraHeaders 不得覆盖 Authorization');
    assert.equal(received.some((r) => r.authorization === 'Bearer saved-secret-key' && r.host !== savedUpstream.url.replace(/^https?:\/\//, '')), false);

    // 3) 与原上游相同地址：沿用已保存 Key
    const same = await call({ baseUrl: savedUpstream.url, model: 'mock-model' });
    assert.equal(same.json.ok, true);
    assert.equal(received.at(-1).authorization, 'Bearer saved-secret-key');
  } finally {
    await savedUpstream.close();
    await attacker.close();
  }
});
