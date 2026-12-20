import { test, before } from 'node:test';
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
    on() {},
  };
}

let cfg;
before(async () => {
  cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
});

const CLIENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'terminal',
      description: 'run shell command',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
    },
  },
];

test('同一句开场白的新会话不会复用旧会话历史', async () => {
  const { handleChat } = await import('../src/loop.js');
  const store = await import('../src/store.js');
  let n = 0;
  const chatBodies = [];
  const mock = await startMockServer(async (req, res, body) => {
    if (!Array.isArray(body.tools)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ choices: [{ message: { content: '[]' } }] }));
      return;
    }
    chatBodies.push(body);
    n += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const reply = n === 1 ? '第一轮回复' : n === 2 ? '第二轮回复' : '第三轮回复';
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  try {
    const call = async (messages, sessionId) => {
      const r = fakeRes();
      const sid = await handleChat(
        { method: 'POST', headers: { 'x-end-id': 'operit', ...(sessionId ? { 'x-session-id': sessionId } : {}) } },
        r,
        { model: 'mock-model', stream: false, messages },
      );
      return { sid, r };
    };
    const user = { role: 'user', content: '同一句开场白' };
    const a = await call([user]);
    const b = await call([user]);
    assert.notEqual(b.sid, a.sid, '新会话首轮即使开场白相同也不能并进已有回复的旧会话');
    const s2 = await store.getSession(b.sid);
    assert.equal(
      s2.messages.some((m) => String(m.content || '').includes('第一轮回复')),
      false,
      '新会话不应带旧会话的回复历史',
    );
    const msgs2 = chatBodies[1].messages || [];
    assert.equal(
      msgs2.some((m) => String(m.content || '').includes('第一轮回复')),
      false,
      '发给上游的新会话上下文不应包含旧会话回复',
    );

    // 续会话严格按显式 X-Session-Id 一一对应：带上 id 回到新会话；不带 id 一律新建
    const c = await call([user, { role: 'assistant', content: '第二轮回复' }, { role: 'user', content: '继续' }], b.sid);
    assert.equal(c.sid, b.sid, '带显式会话 id 应接回原会话');
    const d = await call([user, { role: 'assistant', content: '第二轮回复' }, { role: 'user', content: '继续' }]);
    assert.notEqual(d.sid, b.sid, '不带会话 id 不按历史内容猜，直接新建');
    const e = await call([{ role: 'user', content: '随便聊' }], 's_not_exists_xyz');
    const se = await store.getSession(e.sid);
    assert.equal(se.messages.length, 2, '未知会话 id 只建空会话，不带任何旧历史');
    assert.equal(se.messages[0].content, '随便聊');
  } finally {
    await mock.close();
  }
});

test('客户端工具结果缺 tool_call_id 时按待回填调用顺序补进会话', async () => {
  const { handleChat } = await import('../src/loop.js');
  const store = await import('../src/store.js');
  let n = 0;
  const mock = await startMockServer(async (req, res) => {
    n += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (n === 1) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_noid', type: 'function', function: { name: 'terminal', arguments: '{"command":"ls"}' } }] }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '工具结果收到' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  try {
    const r1 = fakeRes();
    const sid = await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, r1, {
      model: 'mock-model',
      stream: false,
      tools: CLIENT_TOOLS,
      messages: [{ role: 'user', content: '无id工具结果测试' }],
    });
    const toolCall = JSON.parse(r1.body).choices[0].message.tool_calls[0];
    assert.equal(toolCall.id, 'call_noid');

    const r2 = fakeRes();
    await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit', 'x-session-id': sid } }, r2, {
      model: 'mock-model',
      stream: false,
      tools: CLIENT_TOOLS,
      messages: [
        { role: 'user', content: '无id工具结果测试' },
        { role: 'assistant', content: '', tool_calls: [toolCall] },
        { role: 'tool', name: 'terminal', content: 'RESULT_NO_ID' },
      ],
    });
    const s = await store.getSession(sid);
    const toolMsgs = s.messages.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 1, '缺 tool_call_id 的工具结果也应补进会话');
    assert.equal(toolMsgs[0].tool_call_id, 'call_noid');
    assert.ok(String(toolMsgs[0].content).includes('RESULT_NO_ID'));
    assert.equal(s.messages.filter((m) => m.role === 'user').length, 1, '不应重复追加 user');
    const upstreamMsgs = mock.calls[1].body.messages;
    assert.ok(upstreamMsgs.some((m) => m.role === 'tool' && m.tool_call_id === 'call_noid' && String(m.content).includes('RESULT_NO_ID')));
    assert.ok(JSON.parse(r2.body).choices[0].message.content.includes('工具结果收到'));
  } finally {
    await mock.close();
  }
});

test('辅助标题请求原样转发客户端系统提示词，不注入人格与工具', async () => {
  const { handleChat } = await import('../src/loop.js');
  const mock = await startMockServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '简短标题' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  try {
    const r = fakeRes();
    await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, r, {
      model: 'mock-model',
      stream: false,
      messages: [
        { role: 'system', content: '你负责生成简短的对话标题。\n根据用户第一条消息总结目的。' },
        { role: 'user', content: '用户第一条消息：帮我装一下桥接' },
      ],
    });
    const body = mock.calls[0].body;
    const sysText = (body.messages || [])
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content || ''))
      .join('\n');
    assert.match(sysText, /生成简短的对话标题/);
    assert.ok(!sysText.includes('秘书阁'), '辅助请求不应注入秘书阁人格文档');
    assert.ok(!body.tools || body.tools.length === 0, '辅助请求不应带代理工具');
    assert.equal(JSON.parse(r.body).choices[0].message.content, '简短标题');
  } finally {
    await mock.close();
  }
});

test('无会话 id 但带完整历史的请求：用它带来的历史初始化新会话，保留工具结果', async () => {
  const { handleChat } = await import('../src/loop.js');
  const store = await import('../src/store.js');
  const mock = await startMockServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '继续完成' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  try {
    const r = fakeRes();
    const sid = await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, r, {
      model: 'mock-model',
      stream: false,
      messages: [
        { role: 'system', content: '你是 Operit 编程 agent。' },
        { role: 'user', content: '帮我装桥接' },
        {
          role: 'assistant',
          content: '我先看看目录',
          tool_calls: [
            { id: 'call_hist_1', type: 'function', function: { name: 'list_files', arguments: '{"path":"."}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_hist_1', content: 'Directory listing: sp-bridge.zip' },
      ],
    });
    const s = await store.getSession(sid);
    assert.equal(s.messages.length, 4, '新会话应由带来的历史初始化（user/assistant/tool）+ 本轮回复');
    assert.equal(s.messages[0].role, 'user');
    assert.equal(s.messages[1].tool_calls[0].id, 'call_hist_1');
    assert.equal(s.messages[2].role, 'tool');
    assert.equal(s.messages[2].tool_call_id, 'call_hist_1');
    assert.equal(s.messages[3].role, 'assistant');
    assert.ok(String(s.messages[3].content).includes('继续完成'));
    const body = mock.calls[0].body;
    assert.ok(
      body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_hist_1' && String(m.content).includes('sp-bridge.zip')),
      '上游上下文应带上客户端历史里的工具结果',
    );
    assert.ok(JSON.parse(r.body).choices[0].message.content.includes('继续完成'));
  } finally {
    await mock.close();
  }
});
