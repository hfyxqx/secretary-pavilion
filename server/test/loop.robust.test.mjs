import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

let cfg;
let store;
let prompt;
let handleChat;

before(async () => {
  cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.upstream.model = 'mock-model';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  store = await import('../src/store.js');
  prompt = await import('../src/prompt.js');
  ({ handleChat } = await import('../src/loop.js'));
});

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
    write(d) {
      this.body += String(d);
      return true;
    },
    end(d) {
      if (d !== undefined) this.body += String(d);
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

function sseFrame(res, delta, finish = null) {
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
}

function sseEnd(res) {
  sseFrame(res, {}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
}

function lastUserText(body) {
  const msgs = body.messages || [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i].role === 'user') {
      const c = msgs[i].content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) return c.map((p) => p.text || '').join(' ');
    }
  }
  return '';
}

function chatCallsFor(mock, marker) {
  return mock.calls.filter((c) => {
    const text = lastUserText(c.body);
    return text.includes(marker) && !text.trim().startsWith('用户:');
  });
}

test('DSH 末尾 system-reminder 不顶掉真实 user，切换新会话时旧的 X-Session-Id 不复用', async () => {
  const mock = await startMockServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    sseFrame(res, { content: '收到' });
    sseEnd(res);
  });
  cfg.upstream.baseUrl = mock.url;
  const reminder = '<system-reminder>\nTime sampled while preparing turn 1, step 1: 2026-12-16T22:37:08+08:00\n</system-reminder>';
  try {
    const r1 = fakeRes();
    const sid1 = await handleChat({ method: 'POST', headers: { 'x-end-id': 'dsh-go' } }, r1, {
      model: 'mock-model',
      stream: false,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '描述画面内容' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
        { role: 'user', content: [{ type: 'text', text: reminder }] },
      ],
    });
    const s1 = await store.getSession(sid1);
    const firstUser = s1.messages.find((m) => m.role === 'user');
    assert.equal(firstUser.content, '描述画面内容');
    assert.ok(firstUser.parts.some((p) => p.type === 'image_url'), '图片 part 应保留');
    assert.equal(s1.messages.filter((m) => m.role === 'user').length, 1, '纯 system-reminder 不应单独入库');
    const sent1 = chatCallsFor(mock, '描述画面内容')[0];
    const sentUsers = sent1.body.messages.filter((m) => m.role === 'user');
    const lastText = JSON.stringify(sentUsers[sentUsers.length - 1].content);
    assert.ok(lastText.includes('描述画面内容') && lastText.includes('image_url'), '发给上游的应是带图的真实 user');

    // 新会话但客户端仍带着上一会话的 X-Session-Id：应新建会话，不延续旧上下文
    const r2 = fakeRes();
    const sid2 = await handleChat({ method: 'POST', headers: { 'x-end-id': 'dsh-go', 'x-session-id': sid1 } }, r2, {
      model: 'mock-model',
      stream: false,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '另一个新话题' }] },
        { role: 'user', content: [{ type: 'text', text: reminder.replace('22:37:08', '22:40:00') }] },
      ],
    });
    assert.notEqual(sid2, sid1, '切新会话不应并进旧会话');
    const s2 = await store.getSession(sid2);
    assert.equal(s2.messages[0].content, '另一个新话题');
    assert.ok(!s2.messages.some((m) => String(m.content).includes('描述画面内容')), '新会话不应记得旧会话内容');
  } finally {
    await mock.close();
  }
});

test('辅助起标题调用空回复不重试也不写兜底文案，不污染会话列表', async () => {
  const mock = await startMockServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    sseFrame(res, { reasoning_content: '只想了想' }, 'stop');
    sseEnd(res);
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const res = fakeRes();
    const sid = await handleChat({ method: 'POST', headers: { 'x-end-id': 'dsh-go' } }, res, {
      model: 'mock-model',
      stream: false,
      messages: [
        {
          role: 'system',
          content: 'Create a concise title for an AI coding-assistant session from the supplied human messages.\nReturn only the title.',
        },
        { role: 'user', content: 'Generate the session title from this JSON array of human messages:\n[]' },
      ],
    });
    assert.equal(mock.calls.length, 1, '辅助调用空回复不应重试');
    assert.ok(!res.body.includes('模型这次没有返回正文'), '辅助调用不能把兜底文案当标题返回');
    const ses = await store.getSession(sid);
    assert.equal(ses.auxiliary, true);
    assert.equal(ses.lastTurn.status, 'empty_response');
    const listed = await store.listSessions();
    assert.ok(!listed.some((s) => s.id === sid));
  } finally {
    await mock.close();
  }
});

test('辅助提示词请求不污染会话列表、设备登记与主提示词', async () => {
  assert.equal(prompt.isAuxiliaryPrompt('You are a security reviewer for an AI coding agent. Reply with JSON.'), true);
  assert.equal(prompt.isAuxiliaryPrompt('Write a title that lets them find this conversation'), true);
  assert.equal(prompt.isAuxiliaryPrompt('You are Hermes Agent, built by Nous Research. Be direct.'), false);

  await prompt.capture('hermes', ['You are Hermes Agent, built by Nous Research. Be direct.'], { software: 'Hermes' });
  const mock = await startMockServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    sseFrame(res, { content: '{"decision":"APPROVE"}' });
    sseEnd(res);
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const res = fakeRes();
    const sid = await handleChat({ method: 'POST', headers: { 'user-agent': 'OpenAI/Python 2.54.0' } }, res, {
      model: 'mock-model',
      stream: false,
      messages: [
        { role: 'system', content: 'You are a security reviewer for an AI coding agent. Reply with JSON.' },
        { role: 'user', content: 'The following command was flagged as dangerous' },
      ],
    });
    const ses = await store.getSession(sid);
    assert.equal(ses.auxiliary, true);
    const listed = await store.listSessions();
    assert.ok(!listed.some((s) => s.id === sid), '辅助会话不应出现在正常会话列表');
    const caps = await prompt.latestCaptures();
    assert.ok(caps.hermes.content.includes('Hermes Agent'), '辅助提示词不应顶掉主提示词');
    assert.equal(store.getRegistry().ends?.desktop, undefined, '辅助请求不应登记 desktop 端');
  } finally {
    await mock.close();
  }
});

test('会话按端隔离、失败重试不重复追加 user、旧多端混合会话不被复用', async () => {
  let failedOnce = false;
  const mock = await startMockServer(async (req, res, body) => {
    const text = lastUserText(body);
    if (text.includes('重试去重') && !failedOnce) {
      failedOnce = true;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'boom' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    let reply = '同句回复';
    if (text.includes('重试去重')) reply = '重试成功';
    else if (text.includes('旧话术')) reply = '新会话回复';
    sseFrame(res, { content: reply });
    sseEnd(res);
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const r1 = fakeRes();
    const sid1 = await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, r1, {
      model: 'mock-model',
      stream: false,
      messages: [{ role: 'user', content: '同一句话' }],
    });
    const r2 = fakeRes();
    const sid2 = await handleChat({ method: 'POST', headers: { 'x-end-id': 'hermes' } }, r2, {
      model: 'mock-model',
      stream: false,
      messages: [{ role: 'user', content: '同一句话' }],
    });
    assert.notEqual(sid1, sid2, '不同端说同一句话应各建会话');
    const s1 = await store.getSession(sid1);
    const s2 = await store.getSession(sid2);
    assert.deepEqual(Object.keys(s1.ends), ['operit']);
    assert.deepEqual(Object.keys(s2.ends), ['hermes']);

    const r3 = fakeRes();
    const sid3 = await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, r3, {
      model: 'mock-model',
      stream: false,
      messages: [{ role: 'user', content: '重试去重' }],
    });
    assert.equal(r3.status, 500);
    const r4 = fakeRes();
    const sid4 = await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'operit', 'x-session-id': sid3 } },
      r4,
      {
        model: 'mock-model',
        stream: false,
        messages: [{ role: 'user', content: '重试去重' }],
      },
    );
    assert.equal(sid3, sid4, '带同一会话 id 重试应回到同一会话');
    const s3 = await store.getSession(sid4);
    const users = s3.messages.filter((m) => m.role === 'user' && String(m.content).includes('重试去重'));
    assert.equal(users.length, 1, '客户端重试同一条 user 不应重复追加');
    assert.ok(r4.body.includes('重试成功'));
    assert.equal(s3.lastTurn.status, 'ok');

    const { sha256 } = await import('../src/util.js');
    const old = store.createSession('legacymix', 'operit', sha256('旧话术'));
    old.ends.hermes = { lastAt: Date.now() };
    await store.saveSession(old);
    const r5 = fakeRes();
    const sid5 = await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, r5, {
      model: 'mock-model',
      stream: false,
      messages: [{ role: 'user', content: '旧话术' }],
    });
    assert.notEqual(sid5, 'legacymix', '旧的多端混合会话不应把新请求并进去');
    const s5 = await store.getSession(sid5);
    assert.deepEqual(Object.keys(s5.ends), ['operit']);
  } finally {
    await mock.close();
  }
});

test('空回复先重问一次，仍空则回退文案并记录 empty_response', async () => {
  const mock = await startMockServer(async (req, res, body) => {
    const text = lastUserText(body);
    const isRetry = (body.messages || []).some(
      (m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('上一轮没有返回任何正文'),
    );
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (text.includes('空回复测试')) {
      if (isRetry) sseFrame(res, { content: '补答成功' });
      else sseFrame(res, { reasoning_content: '只想了想' }, 'stop');
    } else if (text.includes('两次都空')) {
      if (isRetry) sseFrame(res, { content: '' }, 'stop');
      else sseFrame(res, { reasoning_content: '想' }, 'stop');
    } else {
      sseFrame(res, { content: '默认' }, 'stop');
    }
    sseEnd(res);
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const r1 = fakeRes();
    const sid1 = await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, r1, {
      model: 'mock-model',
      stream: false,
      messages: [{ role: 'user', content: '空回复测试' }],
    });
    const calls1 = chatCallsFor(mock, '空回复测试');
    assert.equal(calls1.length, 2, '空回复应重问一次');
    assert.ok(
      calls1[1].body.messages.some((m) => m.role === 'system' && String(m.content).includes('上一轮没有返回任何正文')),
    );
    assert.ok(r1.body.includes('补答成功'));
    const s1 = await store.getSession(sid1);
    assert.equal(s1.lastTurn.status, 'ok');

    const r2 = fakeRes();
    const sid2 = await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, r2, {
      model: 'mock-model',
      stream: false,
      messages: [{ role: 'user', content: '两次都空' }],
    });
    const calls2 = chatCallsFor(mock, '两次都空');
    assert.equal(calls2.length, 2);
    assert.ok(r2.body.includes('模型这次没有返回正文'));
    const s2 = await store.getSession(sid2);
    assert.equal(s2.lastTurn.status, 'empty_response');
    assert.ok(
      !s2.messages.some((m) => typeof m.content === 'string' && m.content.includes('上一轮没有返回任何正文')),
      '临时重问提示不应写入会话历史',
    );
  } finally {
    await mock.close();
  }
});

test('客户端中途断开：本轮快速中止并记录 aborted', async () => {
  const mock = await startMockServer(async (req, res, body) => {
    const text = lastUserText(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (text.includes('中途断开') && !text.trim().startsWith('用户:')) {
      sseFrame(res, { content: '开始' });
      await new Promise((r) => setTimeout(r, 400));
      try {
        sseEnd(res);
      } catch {
        // 客户端已断开
      }
      return;
    }
    sseFrame(res, { content: '默认' }, 'stop');
    sseEnd(res);
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const res = fakeRes();
    const t0 = Date.now();
    const pending = handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, res, {
      model: 'mock-model',
      stream: true,
      messages: [{ role: 'user', content: '中途断开' }],
    });
    setTimeout(() => res.emit('close'), 60);
    const sid = await pending;
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 350, `客户端断开后应快速结束 (${elapsed}ms)`);
    const ses = await store.getSession(sid);
    assert.equal(ses.lastTurn.status, 'aborted');
  } finally {
    await mock.close();
  }
});

test('长工具任务：超过软上限但仍在持续推进时继续执行，不提前截断', async () => {
  const identity = await import('../src/identity.js');
  await identity.ensureIdentity();
  const longDoc = Array.from({ length: 80 }, (_, i) => `line-${i}-${'x'.repeat(40)}`).join('\n');
  await identity.writeDoc('MEMORY.md', longDoc, 'replace');

  const before = cfg.maxRounds;
  cfg.maxRounds = 3;
  let calls = 0;
  const mock = await startMockServer(async (req, res) => {
    calls += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (calls <= 6) {
      sseFrame(
        res,
        {
          tool_calls: [
            {
              index: 0,
              id: `call_long_${calls}`,
              type: 'function',
              function: {
                name: 'proxy__core_read',
                arguments: JSON.stringify({ file: 'MEMORY.md', offset: calls * 200, limit: 200 }),
              },
            },
          ],
        },
        'tool_calls',
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    sseFrame(res, { content: '长任务做完了' });
    sseEnd(res);
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const res = fakeRes();
    const sid = await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, res, {
      model: 'mock-model',
      stream: false,
      messages: [{ role: 'user', content: '做一个需要很多步工具的长任务' }],
    });
    assert.equal(calls, 7, '软上限 3 轮后仍应继续，直到模型给出最终正文');
    const s = await store.getSession(sid);
    assert.ok(!JSON.stringify(s.messages).includes('工具循环上限'), '有进展时不应提前截断');
    assert.ok(res.body.includes('长任务做完了'));
  } finally {
    cfg.maxRounds = before;
    await mock.close();
  }
});

test('上下文裁剪按工具轮成组、修复孤儿，并兼容旧多模态 JSON 字符串', async () => {
  const { composeMessages } = await import('../src/context.js');
  const prevLimit = cfg.contextLimit;
  try {
    cfg.contextLimit = 200;
    const sys = [{ role: 'system', content: 's' }];
    const oldAssistant = {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'oldcall',
          type: 'function',
          function: { name: 'proxy__core_read', arguments: JSON.stringify({ file: 'x'.repeat(300) }) },
        },
      ],
    };
    const oldTool = { role: 'tool', tool_call_id: 'oldcall', name: 'proxy__core_read', content: 'y'.repeat(300) };
    const out = composeMessages(sys, {
      messages: [oldAssistant, oldTool, { role: 'user', content: '最近', sourceEnd: 'operit' }],
    });
    assert.ok(!out.some((m) => m.role === 'tool'), '整组被裁掉时不应留下孤立 tool');
    assert.ok(!out.some((m) => m.role === 'assistant' && m.tool_calls?.some((t) => t.id === 'oldcall')));
    const last = out[out.length - 1];
    assert.ok(last.role === 'user' && String(last.content).includes('最近'));

    const nearAssistant = {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'near', type: 'function', function: { name: 'proxy__core_read', arguments: '{}' } }],
    };
    const nearTool = { role: 'tool', tool_call_id: 'near', content: '{"ok":true}' };
    const out2 = composeMessages(sys, {
      messages: [{ role: 'user', content: '很远'.repeat(200), sourceEnd: 'operit' }, nearAssistant, nearTool],
    });
    assert.ok(out2.some((m) => m.role === 'assistant' && m.tool_calls?.some((t) => t.id === 'near')));
    assert.ok(out2.some((m) => m.role === 'tool' && m.tool_call_id === 'near'));
    assert.ok(!out2.some((m) => m.role === 'user' && String(m.content).includes('很远')));

    cfg.contextLimit = prevLimit;
    const legacy = JSON.stringify([
      { type: 'text', text: '看图' },
      { type: 'image_url', image_url: { url: 'http://x/a.png' } },
    ]);
    const out3 = composeMessages(sys, { messages: [{ role: 'user', content: legacy, sourceEnd: 'operit' }] });
    const u = out3.find((m) => m.role === 'user');
    assert.ok(Array.isArray(u.content), '旧的多模态 JSON 字符串应转成 content parts');
    assert.equal(u.content[1].type, 'image_url');
    assert.ok(u.content[0].text.includes('看图') && u.content[0].text.includes('from:operit'));
  } finally {
    cfg.contextLimit = prevLimit;
  }
});
