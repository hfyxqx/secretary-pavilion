import { test } from 'node:test';
import assert from 'node:assert/strict';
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
      this.headers = h || {};
      this.headersSent = true;
    },
    write(d) {
      this.body += String(d);
      return true;
    },
    end(d) {
      if (d !== undefined) this.body += String(d);
      this.writableEnded = true;
    },
    on() {},
    off() {},
  };
}

test('聊天请求使用通用会话标识头续接同一会话，并按端隔离', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const mock = await startMockServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '好的' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const { handleChat } = await import('../src/loop.js');
    const store = await import('../src/store.js');

    const r1 = fakeRes();
    const sid1 = await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'operit', 'x-conversation-id': 'chat-42' } },
      r1,
      { model: 'mock-model', stream: false, messages: [{ role: 'user', content: '第一句' }] },
    );
    assert.equal(sid1, 'c_operit_chat-42');
    const r2 = fakeRes();
    const sid2 = await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'operit', 'x-conversation-id': 'chat-42' } },
      r2,
      {
        model: 'mock-model',
        stream: false,
        messages: [
          { role: 'user', content: '第一句' },
          { role: 'assistant', content: '好的' },
          { role: 'user', content: '第二句' },
        ],
      },
    );
    assert.equal(sid2, sid1, '同一客户端会话标识应续接同一会话');
    const s = await store.getSession(sid1);
    assert.equal(s.messages.filter((m) => m.role === 'user').map((m) => m.content).join(','), '第一句,第二句');

    // 另一个端用同一个原始标识：命名空间不同，不应串会话
    const r3 = fakeRes();
    const sid3 = await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'hermes', 'x-conversation-id': 'chat-42' } },
      r3,
      { model: 'mock-model', stream: false, messages: [{ role: 'user', content: '别的端' }] },
    );
    assert.notEqual(sid3, sid1);
    assert.equal(sid3, 'c_hermes_chat-42');

    // body.chatId 也能识别
    const r4 = fakeRes();
    const sid4 = await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'hermes' } },
      r4,
      { model: 'mock-model', stream: false, chatId: 'body-chat', messages: [{ role: 'user', content: 'body id' }] },
    );
    assert.equal(sid4, 'c_hermes_body-chat');
  } finally {
    await mock.close();
  }
});
