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
  };
}

function frame(res, delta, finish = null) {
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
}

const CLIENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'terminal',
      description: 'run a shell command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  },
];

test('客户端原生工具透传：Hermes 的 tools 交给模型，tool_calls 流式回传，下轮带回结果继续', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.upstream.model = 'deepseek-v4.1-flash';
  const upstreamBodies = [];
  let callNo = 0;
  const mock = await startMockServer(async (req, res, body) => {
    upstreamBodies.push(body);
    callNo += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (callNo === 1) {
      frame(res, { content: '我先看下' });
      frame(res, {
        tool_calls: [
          { index: 0, id: 'call_term', type: 'function', function: { name: 'terminal', arguments: '' } },
        ],
      });
      frame(res, { tool_calls: [{ index: 0, function: { arguments: '{"command":' } }] });
      frame(res, { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] });
      frame(res, {}, 'tool_calls');
    } else {
      frame(res, { content: '目录看完了' });
      frame(res, {}, 'stop');
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const store = await import('../src/store.js');
    const { handleChat } = await import('../src/loop.js');

    // 第一轮：客户端把 Hermes 本地工具 terminal 作为 body.tools 发来
    const res1 = fakeRes();
    await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'hermes', 'user-agent': 'OpenAI/Python 2.54.0' } },
      res1,
      {
        model: '小墨',
        stream: true,
        tools: CLIENT_TOOLS,
        messages: [{ role: 'user', content: '装一下桥接' }],
      },
    );
    const payload1 = upstreamBodies[0];
    assert.ok(payload1.tools.some((t) => t.function?.name === 'proxy__core_read'), '代理工具仍在');
    const ct = payload1.tools.find((t) => t.function?.name === 'terminal');
    assert.ok(ct, '客户端本地工具 terminal 应交给模型');
    assert.ok(ct.function.description.startsWith('[当前客户端本机工具]'));
    const sysText = (payload1.messages || [])
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content || ''))
      .join('\n');
    assert.match(sysText, /客户端本地工具.*terminal/, '当前手注入应写明客户端随请求带来的工具');
    assert.ok(!sysText.includes('这只手当前没有注册任何工具'), '有客户端原生工具时不应说没有工具');

    assert.ok(res1.body.includes('"name":"terminal"'), res1.body.slice(-800));
    assert.ok(res1.body.includes('call_term'));
    assert.ok(res1.body.includes('"arguments":"{\\"command\\":"'), '参数增量应流式回传');
    assert.ok(res1.body.includes('"finish_reason":"tool_calls"'), '应以 tool_calls 结束');
    assert.ok(!res1.body.includes('"finish_reason":"stop"'));

    const sid = res1.headers['X-Session-Id'];
    const session1 = await store.getSession(sid);
    const asst = [...session1.messages].reverse().find((m) => m.role === 'assistant');
    assert.equal(asst.tool_calls?.[0]?.function?.name, 'terminal');
    assert.equal(asst.tool_calls?.[0]?.id, 'call_term');
    assert.equal(session1.messages.filter((m) => m.role === 'tool').length, 0, '客户端工具不能由代理执行');

    // 第二轮：Hermes 带上 assistant tool_calls + tool 结果，并回传 X-Session-Id 续会话
    const res2 = fakeRes();
    await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'hermes', 'user-agent': 'OpenAI/Python 2.54.0', 'x-session-id': sid } },
      res2,
      {
        model: '小墨',
        stream: true,
        tools: CLIENT_TOOLS,
        messages: [
          { role: 'user', content: '装一下桥接' },
          {
            role: 'assistant',
            content: '我先看下',
            tool_calls: [
              { id: 'call_term', type: 'function', function: { name: 'terminal', arguments: '{"command":"ls"}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_term', name: 'terminal', content: 'sp-bridge.zip\n' },
        ],
      },
    );
    assert.equal(upstreamBodies.length, 2);
    const msgs2 = upstreamBodies[1].messages;
    assert.equal(
      msgs2.filter((m) => m.role === 'user' && String(m.content).includes('装一下桥接')).length,
      1,
      '续轮不得重复追加同一条 user 消息',
    );
    assert.ok(msgs2.some((m) => m.role === 'tool' && String(m.content).includes('sp-bridge.zip')), '客户端工具结果应补进上下文');
    const asst2 = msgs2.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    assert.equal(asst2.tool_calls[0].function.name, 'terminal');
    assert.ok(res2.body.includes('目录看完了'));
    assert.ok(res2.body.includes('"finish_reason":"stop"'));
    const session2 = await store.getSession(sid);
    assert.equal(
      session2.messages.filter((m) => m.role === 'user' && String(m.content).includes('装一下桥接')).length,
      1,
      '会话里 user 也只留一条',
    );
    assert.ok(session2.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_term'));
  } finally {
    await mock.close();
  }
});

test('客户端原生工具流式分片：id/type 与 function.name 分开到达时仍回传完整 tool_call', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const mock = await startMockServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    frame(res, { tool_calls: [{ index: 0, id: 'call_split', type: 'function' }] });
    frame(res, { tool_calls: [{ index: 0, function: { name: 'terminal' } }] });
    frame(res, { tool_calls: [{ index: 0, function: { arguments: '{"command":"pwd"}' } }] });
    frame(res, {}, 'tool_calls');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const { handleChat } = await import('../src/loop.js');
    const res = fakeRes();
    await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'hermes', 'user-agent': 'OpenAI/Python 2.54.0' } },
      res,
      { model: '小墨', stream: true, tools: CLIENT_TOOLS, messages: [{ role: 'user', content: '分片测试' }] },
    );
    const chunks = res.body
      .split('\n\n')
      .map((s) => s.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join(''))
      .filter((s) => s && s !== '[DONE]')
      .map((s) => { try { return JSON.parse(s); } catch { return null; } })
      .filter(Boolean);
    const pieces = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []);
    assert.ok(pieces.length >= 2);
    const first = pieces[0];
    assert.equal(first.id, 'call_split', '首个分片必须带 id');
    assert.equal(first.type, 'function');
    assert.equal(first.function?.name, 'terminal', '首个分片必须带完整 name');
    const assembled = pieces.map((p) => p.function?.arguments || '').join('');
    assert.equal(assembled, '{"command":"pwd"}');
    assert.ok(res.body.includes('"finish_reason":"tool_calls"'));
  } finally {
    await mock.close();
  }
});
