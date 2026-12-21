import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writableEnded: false,
    headersSent: false,
    writeHead(s, h) {
      this.status = s;
      this.headers = h;
      this.headersSent = true;
    },
    setHeader() {},
    write(d) {
      this.body += String(d);
    },
    end(d) {
      if (d !== undefined) this.body += String(d);
      this.writableEnded = true;
    },
    on() {},
  };
}

test('基础连接密钥：每 agent 一个专属密钥、一一对应，并绑定请求的端身份', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.authToken = 'admin-secret';
  const tokens = await import('../src/agentTokens.js');

  const hermes = await tokens.ensureAgentToken({ id: 'Hermes', name: 'Hermes' });
  const operit = await tokens.ensureAgentToken({ id: 'operit', name: 'Operit' });
  assert.equal(hermes.id, 'hermes');
  assert.notEqual(hermes.token, operit.token, '不同 agent 口令必须不同');
  assert.match(hermes.token, /^spa_[0-9a-f]+$/);
  const again = await tokens.ensureAgentToken({ id: 'hermes' });
  assert.equal(again.token, hermes.token, '同一 agent 重复生成复用同一口令');
  assert.equal((await tokens.findAgentByToken(hermes.token))?.id, 'hermes');
  assert.equal(await tokens.findAgentByToken('wrong-token'), null);
  assert.equal((await tokens.listAgentTokens()).length, 2);
  assert.equal(await tokens.removeAgentToken('operit'), true);
  assert.equal(await tokens.findAgentByToken(operit.token), null);
  // 重新生成会得到新口令
  const operit2 = await tokens.ensureAgentToken({ id: 'operit' });
  assert.notEqual(operit2.token, operit.token);

  // 鉴权：全局口令可管理；agent 口令只能对话且带上 agentId
  const { authorizeRequest } = await import('../src/agentAuth.js');
  const reqWith = (t) => ({ headers: { authorization: `Bearer ${t}` } });
  const admin = await authorizeRequest(reqWith('admin-secret'), cfg, new URL('http://x/v1/admin/skills'));
  assert.equal(admin.ok, true);
  assert.equal(admin.kind, 'global');
  const chat = await authorizeRequest(reqWith(hermes.token), cfg, new URL('http://x/v1/chat/completions'));
  assert.equal(chat.ok, true);
  assert.equal(chat.kind, 'agent');
  assert.equal(chat.agentId, 'hermes');
  const st = await authorizeRequest(reqWith(hermes.token), cfg, new URL('http://x/v1/admin/config'));
  assert.equal(st.ok, false);
  assert.equal(st.status, 403, 'agent 口令不能访问管理接口');
  const endCtl = await authorizeRequest(reqWith(hermes.token), cfg, new URL('http://x/v1/end/tools'));
  assert.equal(endCtl.status, 403, 'agent 口令不能访问端控制接口');
  // 客户端探测的模型/标签路径应放行（由路由返回 404 或正常响应），不再刷 403 噪音
  const tags = await authorizeRequest(reqWith(hermes.token), cfg, new URL('http://x/api/tags'));
  assert.equal(tags.ok, true);
  assert.equal(tags.kind, 'agent');
  const models = await authorizeRequest(reqWith(hermes.token), cfg, new URL('http://x/v1/models'));
  assert.equal(models.ok, true);
  const unknown = await authorizeRequest(reqWith(hermes.token), cfg, new URL('http://x/v1/does-not-exist'));
  assert.equal(unknown.ok, true, '未知路径交给路由返回 404，而不是鉴权 403');
  const bad = await authorizeRequest(reqWith('nope'), cfg, new URL('http://x/v1/chat/completions'));
  assert.equal(bad.ok, false);
  const open = await authorizeRequest({ headers: {} }, { ...cfg, authToken: '' }, new URL('http://x/v1/chat/completions'));
  assert.equal(open.ok, true);
  assert.equal(open.kind, 'open');

  // 用 hermes 的口令聊天：即使 UA 是 Operit，也记成 hermes 端
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const mock = await startMockServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '好的' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  try {
    const { handleChat } = await import('../src/loop.js');
    const store = await import('../src/store.js');
    const res = fakeRes();
    await handleChat(
      { method: 'POST', headers: { 'user-agent': 'Operit/1.0' }, agentAuth: 'hermes' },
      res,
      { model: 'mock-model', stream: false, messages: [{ role: 'user', content: '口令身份测试' }] },
    );
    assert.ok(res.body.includes('好的'));
    assert.ok(store.getRegistry().ends?.hermes, '请求应记到口令对应的 hermes 端');
  } finally {
    await mock.close();
  }
});

test('ensureAgentPorts：每个 agent 分配独立的桥接口/手机助手口/电脑侧 tailnet 转发口', async () => {
  await loadTempConfig(dataDir);
  const tokens = await import('../src/agentTokens.js');
  await tokens.ensureAgentToken({ id: 'dsh-go', name: 'DSH Go' });
  await tokens.ensureAgentToken({ id: 'operit', name: 'Operit' });
  const a = await tokens.ensureAgentPorts('dsh-go');
  const b = await tokens.ensureAgentPorts('operit');
  assert.ok(a.forwardPort >= 1024);
  assert.ok(b.forwardPort >= 1024);
  assert.notEqual(a.forwardPort, b.forwardPort);
  assert.notEqual(a.forwardPort, a.bridgePort);
  assert.notEqual(a.forwardPort, a.mobilePort);
  assert.deepEqual(await tokens.ensureAgentPorts('dsh-go'), a, '重复分配端口应保持稳定');
});
