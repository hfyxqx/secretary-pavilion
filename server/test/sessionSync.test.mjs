import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

test('通用会话同步：按 capabilities 写进端侧列表、绑定 localId、幂等更新、续聊绑定查询', async () => {
  const cfg = await loadTempConfig(dataDir);
  const writes = [];
  const mock = await startMockServer(async (req, res, body) => {
    const reply = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.url === '/session-sync/capabilities') {
      reply({
        ok: true,
        configured: true,
        adapter: 'custom',
        capabilities: { write: true, list: true, read: true, supportsToolCalls: true },
      });
      return;
    }
    if (req.url === '/session-sync/write') {
      writes.push(body);
      reply({
        ok: true,
        localId: body.localId || `local_${body.proxySessionId}`,
        created: !body.localId,
        messageCount: (body.conversation?.messages || []).length,
      });
      return;
    }
    reply({ ok: false, error: `unknown ${req.url}` });
  });
  cfg.mcpHands = [{ id: 'phone', name: 'Phone', url: `${mock.url}/mcp`, token: 'tok_phone', enabled: true }];
  const ss = await import('../src/sessionSync.js');
  ss.resetSessionSyncRuntime();
  const store = await import('../src/store.js');
  try {
    const session = store.createSession('s_sync1', 'dsh-go');
    session.title = '跨端测试会话';
    store.addMessage(session, { role: 'user', content: '第一句', sourceEnd: 'dsh-go' });
    store.addMessage(session, { role: 'assistant', content: '第一答', sourceEnd: 'dsh-go' });
    await store.saveSession(session);

    const r1 = await ss.syncSession('s_sync1', { endIds: ['phone'] });
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r1.results[0].localId, 'local_s_sync1');
    assert.equal(r1.results[0].created, true);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].proxySessionId, 's_sync1');
    assert.equal(writes[0].conversation.title, '跨端测试会话');
    assert.deepEqual(
      writes[0].conversation.messages.map((m) => [m.role, m.content]),
      [
        ['user', '第一句'],
        ['assistant', '第一答'],
      ],
    );
    assert.ok(writes[0].conversation.messages.every((m) => m.syncKey && m.seq > 0));

    const bindings = await ss.getSessionBindings('s_sync1');
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0].endId, 'phone');
    assert.equal(bindings[0].localId, 'local_s_sync1');
    assert.equal(bindings[0].status, 'ok');
    assert.equal(await ss.findBoundSessionId('phone', ['local_s_sync1']), 's_sync1');
    assert.equal(await ss.findBoundSessionId('phone', ['c_phone_other']), '');

    // 内容没变：重复同步跳过写入
    const r2 = await ss.syncSession('s_sync1', { endIds: ['phone'] });
    assert.equal(r2.results[0].skipped, true);
    assert.equal(writes.length, 1);

    // 续写新消息后再次同步：带上次 localId 做 upsert
    store.addMessage(session, { role: 'user', content: '第二句', sourceEnd: 'phone' });
    store.addMessage(session, { role: 'assistant', content: '第二答', sourceEnd: 'phone' });
    await store.saveSession(session);
    const r3 = await ss.syncSession('s_sync1', { endIds: ['phone'], force: true });
    assert.equal(r3.ok, true);
    assert.equal(writes.length, 2);
    assert.equal(writes[1].localId, 'local_s_sync1');
    assert.equal(writes[1].conversation.messages.length, 4);

    // 观察到客户端自己的本地 id：后续显式带它续聊时可映射回代理会话
    await ss.recordObservedLocalId('phone', 'chat-abc', 's_sync1');
    assert.equal(await ss.findBoundSessionId('phone', ['chat-abc']), 's_sync1');

    const status = await ss.getSessionSyncStatus();
    const end = status.ends.find((x) => x.id === 'phone');
    assert.equal(end.configured, true);
    assert.equal(end.capabilities.write, true);
    assert.equal(end.boundSessions, 1);
  } finally {
    ss.resetSessionSyncRuntime();
    cfg.mcpHands = [];
    await mock.close();
  }
});
