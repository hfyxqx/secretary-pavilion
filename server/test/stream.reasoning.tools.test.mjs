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
    headersSent: false,
    writeHead(s, h) {
      this.status = s;
      this.headers = h;
      this.headersSent = true;
    },
    setHeader() {},
    write(chunk) {
      this.body += String(chunk);
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
      this.writableEnded = true;
    },
    on(ev, cb) {
      (listeners[ev] ||= []).push(cb);
    },
    emit(ev, arg) {
      for (const cb of listeners[ev] || []) cb(arg);
    },
  };
}

const OPERIT_PROMPT = [
  '你是运行在 Operit 中的编程 agent。',
  '',
  '## 可用工具',
  '',
  '### list_files',
  '列出目录。',
  '',
  '### read_file',
  '读取文件。',
  '',
].join('\n');

function sseFrame(res, delta, finish = null) {
  res.write(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
  );
}

test('思考链流式：reasoning_content 实时透传，不混入正文；非流式带 reasoning_content', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const mock = await startMockServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    sseFrame(res, { role: 'assistant', content: '' });
    sseFrame(res, { reasoning_content: '先想' });
    sseFrame(res, { reasoning_content: '一下' });
    sseFrame(res, { content: '答案' });
    sseFrame(res, { content: '来了' });
    sseFrame(res, {}, 'stop');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const { handleChat } = await import('../src/loop.js');

    const streamRes = fakeRes();
    await handleChat({ method: 'POST', headers: {} }, streamRes, {
      model: 'mock-model',
      stream: true,
      messages: [{ role: 'user', content: '想一想' }],
    });
    const body = streamRes.body;
    assert.ok(body.includes('"reasoning_content":"先想"'), '思考链首帧应透传');
    assert.ok(body.includes('"reasoning_content":"一下"'), '思考链后续帧应透传');
    assert.ok(body.includes('"content":"答案"'), '正文应正常');
    assert.ok(!body.includes('"content":"先想"'), '思考链不得混入正文字段');
    assert.ok(body.trim().endsWith('data: [DONE]'));

    const plainRes = fakeRes();
    await handleChat({ method: 'POST', headers: {} }, plainRes, {
      model: 'mock-model',
      stream: false,
      messages: [{ role: 'user', content: '非流式想一想' }],
    });
    const json = JSON.parse(plainRes.body);
    assert.equal(json.choices[0].message.content, '答案来了');
    assert.equal(json.choices[0].message.reasoning_content, '先想一下');
  } finally {
    await mock.close();
  }
});

test('多工具：本地提示词工具的原生调用转成 XML 正文发回客户端，不等 end 轮询；代理工具照常执行', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  let upstreamCalls = 0;
  const mock = await startMockServer(async (req, res, body) => {
    upstreamCalls += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    sseFrame(res, { content: '看看目录：' });
    sseFrame(res, {
      tool_calls: [{ index: 0, id: 'call_lf', type: 'function', function: { name: 'list_files', arguments: '{"path":".operit"}' } }],
    });
    sseFrame(res, {
      tool_calls: [{ index: 1, id: 'call_rf', type: 'function', function: { name: 'read_file', arguments: '{"path":".operit/sync.json"}' } }],
    });
    sseFrame(res, {
      tool_calls: [{ index: 2, id: 'call_core', type: 'function', function: { name: 'proxy__core_read', arguments: '{"file":"SOUL.md"}' } }],
    });
    sseFrame(res, {}, 'tool_calls');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const prompt = await import('../src/prompt.js');
    await prompt.capture('operit', [OPERIT_PROMPT], { userAgent: 'Operit', software: 'Operit' });
    const store = await import('../src/store.js');
    const { handleChat } = await import('../src/loop.js');

    const res = fakeRes();
    const t0 = Date.now();
    await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit', 'user-agent': 'Operit' } }, res, {
      model: 'mock-model',
      stream: true,
      messages: [{ role: 'user', content: '测试一下多工具流式' }],
    });
    assert.ok(Date.now() - t0 < 5000, '本地工具不得再等 60 秒超时');
    assert.equal(upstreamCalls, 1, '发了本地 XML 工具后本轮结束，不再循环上游');
    assert.ok(res.body.includes('<tool name=\\"list_files\\">'), res.body.slice(-800));
    assert.ok(res.body.includes('<param name=\\"path\\">.operit</param>'));
    assert.ok(res.body.includes('<tool name=\\"read_file\\">'));
    assert.ok(res.body.includes('.operit/sync.json'));
    assert.ok(!res.body.includes('timeout'), '不应出现 end 轮询超时');
    assert.ok(res.body.includes('"content":"看看目录：'), '原正文照常流式输出');

    const sid = res.headers?.['X-Session-Id'];
    const session = await store.getSession(sid);
    const assistant = [...session.messages].reverse().find((m) => m.role === 'assistant');
    assert.ok(assistant.content.includes('<tool name="list_files">'));
    assert.ok(assistant.content.includes('<tool name="read_file">'));
    assert.deepEqual(assistant.tool_calls.map((t) => t.function.name), ['proxy__core_read']);
    const toolMsg = session.messages[session.messages.length - 1];
    assert.equal(toolMsg.role, 'tool');
    assert.equal(toolMsg.tool_call_id, 'call_core');
    assert.ok(toolMsg.content.includes('"ok":true'));
  } finally {
    await mock.close();
  }
});

test('批量派发：同一端多个工具一次轮询全部投递', async () => {
  await loadTempConfig(dataDir);
  const inbound = await import('../src/inbound.js');
  function pollRes() {
    return {
      status: 0,
      body: '',
      writeHead(s) {
        this.status = s;
      },
      end(chunk) {
        if (chunk !== undefined) this.body += String(chunk);
      },
      on() {},
    };
  }
  const poll = pollRes();
  inbound.handlePoll('multiend', poll, 55);
  const p = inbound.dispatchBatch('multiend', [
    { sessionId: 's1', tool: 'list_files', args: { path: '.' } },
    { sessionId: 's1', tool: 'read_file', args: { path: 'a.md' } },
  ]);
  const payload = JSON.parse(poll.body);
  assert.equal(payload.tasks.length, 2, '两个任务应一起投递');
  for (const task of payload.tasks) {
    const out = inbound.handleResult({ callId: task.callId, ok: true, result: { got: task.tool } });
    assert.equal(out.status, 200);
  }
  const results = await p;
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.result.ok === true));
});
