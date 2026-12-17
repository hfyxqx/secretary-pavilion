import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

function fakeRes() {
  const listeners = {};
  return {
    status: 0,
    headers: null,
    body: '',
    writableEnded: false,
    writeHead(s, h) {
      this.status = s;
      this.headers = h;
    },
    write(chunk) {
      this.body += String(chunk);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    on(ev, cb) {
      (listeners[ev] ||= []).push(cb);
    },
    emit(ev, arg) {
      for (const cb of listeners[ev] || []) cb(arg);
    },
    setHeader() {},
  };
}

test('流式端到端：上游多行 data / CRLF / 尾帧 → 客户端 SSE 不丢帧', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';

  const mock = await startMockServer(async (req, res) => {
    if (req.url !== '/chat/completions') {
      res.writeHead(404);
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('data: {"choices":[{"delta":\n'); // 多行 data（JSON 跨两行）
    res.write('data: {"content":"你好"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"世界"}}]}\r\n\r\n'); // CRLF 帧
    res.write('data: {"choices":[{"delta":{"content":"尾句"}}]}'); // 末帧无空行
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';

  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const { handleChat } = await import('../src/loop.js');

    const res = fakeRes();
    const req = { method: 'POST', headers: {} };
    await handleChat(req, res, { model: 'mock-model', stream: true, messages: [{ role: 'user', content: '流式测试' }] });

    assert.equal(res.status, 200);
    assert.match(String(res.headers?.['Content-Type']), /text\/event-stream/);
    assert.ok(res.body.includes('"content":"你好"'), `缺「你好」帧: ${res.body.slice(0, 400)}`);
    assert.ok(res.body.includes('"content":"世界"'), `CRLF 帧丢了: ${res.body.slice(0, 600)}`);
    assert.ok(res.body.includes('"content":"尾句"'), '尾帧丢了');
    assert.ok(res.body.trim().endsWith('data: [DONE]'), '必须以 [DONE] 结束');

    // 对话请求本身也要把客户端登记成设备（顶栏/设备页读的是 ends）
    const store = await import('../src/store.js');
    const end = store.getRegistry().ends?.desktop;
    assert.ok(end, '聊天请求后应出现 desktop 设备');
    assert.ok(typeof end.lastSeen === 'number' && end.lastSeen > 0);
  } finally {
    await mock.close();
  }
});
