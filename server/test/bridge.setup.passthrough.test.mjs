import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

function fakeRes() {
  const listeners = {};
  return {
    status: 0,
    headers: {},
    body: '',
    writableEnded: false,
    headersSent: false,
    writeHead(s, h) {
      this.status = s;
      this.headers = h || {};
      this.headersSent = true;
    },
    setHeader() {},
    write(chunk) {
      this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      this.writableEnded = true;
    },
    on(ev, cb) {
      (listeners[ev] ||= []).push(cb);
    },
    off(ev, cb) {
      const list = listeners[ev] || [];
      const idx = list.indexOf(cb);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
}

test('装桥接提示词标记：跳过意识注入、不建会话，直连上游并原样透传流式响应', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.upstream.model = 'mock-model';
  cfg.upstream.forceModel = true;
  const calls = [];
  const mock = await startMockServer(async (req, res, body) => {
    calls.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(
      `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: '开始安装' }, finish_reason: null }] })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const { handleChat } = await import('../src/loop.js');
    const fmt = await import('../src/prompt.js');
    const store = await import('../src/store.js');
    const clientSystem = '你是运行在测试客户端中的编程 agent，可用本地工具。';
    const localTools = [
      {
        type: 'function',
        function: { name: 'local_exec', description: '本地命令', parameters: { type: 'object', properties: {} } },
      },
    ];
    const promptText = `${fmt.BRIDGE_SETUP_MARKER}\n帮我安装并常驻桥接程序：先看看环境。`;

    const res = fakeRes();
    await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'operit' } },
      res,
      {
        model: '小墨',
        stream: true,
        temperature: 0.2,
        tools: localTools,
        messages: [
          { role: 'system', content: clientSystem },
          { role: 'user', content: promptText },
          { role: 'assistant', content: '' },
          { role: 'user', content: promptText },
        ],
      },
    );

    assert.equal(calls.length, 1, '应直连上游一次');
    const sent = calls[0];
    assert.equal(sent.model, 'mock-model', '应替换为真实上游模型');
    assert.equal(sent.stream, true);
    assert.equal(sent.temperature, 0.2, '采样参数应透传');
    assert.deepEqual(sent.tools, localTools, '客户端本地 tools 应原样透传');
    assert.equal(sent.messages[0].role, 'system');
    assert.equal(sent.messages[0].content, clientSystem, '客户端自己的 system 原样保留，不注入代理人格');
    assert.ok(
      sent.messages.every((m) => !String(m.content || '').includes(fmt.BRIDGE_SETUP_MARKER)),
      '转发给上游前应剥离开头标记',
    );
    assert.ok(sent.messages.some((m) => String(m.content || '').includes('帮我安装并常驻桥接程序')));

    assert.equal(res.status, 200);
    assert.match(String(res.headers['Content-Type']), /text\/event-stream/);
    assert.ok(res.body.includes('开始安装'), '流式响应应原样透传');
    assert.ok(res.body.includes('data: [DONE]'));
    assert.equal((await store.listSessions()).length, 0, '装桥接直连不创建会话');
  } finally {
    await mock.close();
  }
});

test('装桥接提示词标记：非流式响应同样原样透传（含错误状态码）', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.upstream.model = 'mock-model';
  cfg.upstream.forceModel = false;
  const mock = await startMockServer(async (req, res, body) => {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        error: { message: 'bad request echoed', model: body.model, stream: body.stream },
      }),
    );
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const { handleChat } = await import('../src/loop.js');
    const fmt = await import('../src/prompt.js');

    const res = fakeRes();
    await handleChat(
      { method: 'POST', headers: {} },
      res,
      {
        model: 'client-model',
        stream: false,
        messages: [{ role: 'user', content: `${fmt.BRIDGE_SETUP_MARKER}\ninstall bridge` }],
      },
    );
    assert.equal(res.status, 400, '上游错误状态应透传');
    const j = JSON.parse(res.body);
    assert.equal(j.error.model, 'client-model', 'forceModel=false 时沿用客户端模型');
    assert.equal(j.error.stream, false, '非流式请求应转非流式上游');
    assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
  } finally {
    await mock.close();
  }
});

test('装桥接直连：上游只输出思考内容时重问一次，补出正文避免客户端“纯思考”警告', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.upstream.model = 'mock-model';
  cfg.upstream.forceModel = true;
  const calls = [];
  const mock = await startMockServer(async (req, res, body) => {
    calls.push(body);
    const isRetry = (body.messages || []).some(
      (m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('上一轮没有返回任何正文'),
    );
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const frame = (delta, finish = null) =>
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (isRetry) {
      frame({ content: '这是正文回答' });
      frame({}, 'stop');
    } else {
      frame({ reasoning_content: '只思考了很久' });
      frame({}, 'stop');
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const { handleChat } = await import('../src/loop.js');
    const fmt = await import('../src/prompt.js');
    const store = await import('../src/store.js');
    const res = fakeRes();
    await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'operit' } },
      res,
      {
        model: '小墨',
        stream: true,
        messages: [{ role: 'user', content: `${fmt.BRIDGE_SETUP_MARKER}\n安装桥接` }],
      },
    );
    assert.equal(calls.length, 2, '纯思考应先重问一次');
    assert.ok(
      calls[1].messages.some((m) => m.role === 'system' && String(m.content).includes('上一轮没有返回任何正文')),
      '重问应追加隐藏正文提示',
    );
    assert.ok(res.body.includes('只思考了很久'), '思考链应已透传');
    assert.ok(res.body.includes('这是正文回答'), '重问得到的正文应回传');
    assert.ok(res.body.includes('"finish_reason":"stop"'));
    assert.equal((await store.listSessions()).length, 0, '装桥接直连仍不创建会话');

    // 两次都只有思考内容：补一条非空正文回执
    const mockEmpty = await startMockServer(async (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '还是只想不答' }, finish_reason: null }] })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    cfg.upstream.baseUrl = mockEmpty.url;
    try {
      const res2 = fakeRes();
      await handleChat(
        { method: 'POST', headers: { 'x-end-id': 'operit' } },
        res2,
        {
          model: '小墨',
          stream: true,
          messages: [{ role: 'user', content: `${fmt.BRIDGE_SETUP_MARKER}\n安装桥接` }],
        },
      );
      assert.ok(res2.body.includes('模型这次没有返回正文'), `两次纯思考也应回传非空正文兜底: ${res2.body}`);
      assert.ok(res2.body.includes('"finish_reason":"stop"'));
    } finally {
      await mockEmpty.close();
    }
  } finally {
    await mock.close();
  }
});

test('装桥接直连：原生工具调用流式分片原样透传并结束为 tool_calls', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.upstream.model = 'mock-model';
  cfg.upstream.forceModel = true;
  const mock = await startMockServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: 'call_1', type: 'function', function: { name: 'package_proxy', arguments: '{"a":' } },
              ],
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const { handleChat } = await import('../src/loop.js');
    const fmt = await import('../src/prompt.js');
    const res = fakeRes();
    await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'operit' } },
      res,
      {
        model: '小墨',
        stream: true,
        messages: [{ role: 'user', content: `${fmt.BRIDGE_SETUP_MARKER}\n安装桥接` }],
      },
    );
    assert.ok(res.body.includes('package_proxy'));
    assert.ok(res.body.includes('"finish_reason":"tool_calls"'));
    assert.ok(res.body.includes('data: [DONE]'));
  } finally {
    await mock.close();
  }
});
