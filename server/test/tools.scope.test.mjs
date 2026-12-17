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

function sse(res, delta, finish = null) {
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
}

const OPERIT_PROMPT = [
  '你是运行在 Operit 中的编程 agent。',
  '使用工具时用以下格式：',
  '<tool name="tool_name">',
  '<param name="parameter_name">value</param>',
  '</tool>',
  '## 可用工具',
  '### list_files',
  '列目录',
].join('\n');
const HERMES_PROMPT = 'You are Hermes Agent, built by Nous Research. Be direct.';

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

test('工具授权：跨手工具需用户点名；未授权/未知工具立即报错；Operit 包工具转 XML', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.upstream.model = 'deepseek-v4.1-flash';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const prompt = await import('../src/prompt.js');
  await prompt.capture('operit', [OPERIT_PROMPT], { software: 'Operit' });
  await prompt.capture('hermes', [HERMES_PROMPT], { software: 'Hermes' });
  await prompt.writeKeep('operit', '');
  await prompt.writeKeep('hermes', '');
  const store = await import('../src/store.js');
  store.registerEnd('desk', 'Desk');
  await store.setEndTools('desk', [
    {
      type: 'function',
      function: {
        name: 'echo',
        description: 'echo',
        parameters: { type: 'object', properties: { text: { type: 'string' } } },
      },
    },
  ]);

  const { startBridge } = await import('../../bridge/bridge.mjs');
  const phoneSkills = `${dataDir}/phone-skills`;
  const phoneRoot = `${dataDir}/phone-root`;
  const bridge = await startBridge({
    id: 'phone',
    name: 'Phone',
    agent: 'operit',
    host: '127.0.0.1',
    port: 0,
    token: 'tok-scope',
    skillsDir: phoneSkills,
    roots: [phoneRoot],
    allowExec: true,
  });
  const mcpMod = await import('../src/mcpHands.js');
  const toolsMod = await import('../src/tools.js');
  mcpMod.stopMcpHs();
  cfg.mcpHands = [{ id: 'phone', name: 'Phone', url: `http://127.0.0.1:${bridge.port}/mcp`, token: 'tok-scope' }];
  await mcpMod.initMcpHs();

  // 1) buildToolDefs 过滤
  const withoutOther = toolsMod.buildToolDefs({ endId: 'operit', allowedHands: [] }).map((t) => t.function.name);
  assert.ok(withoutOther.includes('proxy__core_read'));
  assert.ok(!withoutOther.some((n) => n.startsWith('phone__')), '未点名不应暴露 phone__*');
  assert.ok(!withoutOther.some((n) => n.startsWith('desk__')), '未点名不应暴露 desk__*');
  const withPhone = toolsMod.buildToolDefs({ endId: 'operit', allowedHands: ['phone'] }).map((t) => t.function.name);
  assert.ok(withPhone.includes('phone__hand_info'));
  assert.ok(!withPhone.some((n) => n.startsWith('desk__')));

  const upstreamBodies = [];
  const mock = await startMockServer(async (req, res, body) => {
    upstreamBodies.push(body);
    const text = lastUserText(body);
    const hasToolResult = (body.messages || []).some((m) => m.role === 'tool');
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (text.includes('列窗口')) {
      sse(res, {
        tool_calls: [
          {
            index: 0,
            id: 'call_win',
            type: 'function',
            function: { name: 'Automatic_ui_base:list_windows', arguments: '{"window":"all"}' },
          },
        ],
      });
      sse(res, {}, 'tool_calls');
    } else if (text.includes('甲工具')) {
      if (!hasToolResult) {
        sse(res, {
          tool_calls: [
            { index: 0, id: 'call_desk', type: 'function', function: { name: 'desk__echo', arguments: '{"text":"hi"}' } },
          ],
        });
        sse(res, {}, 'tool_calls');
      } else {
        sse(res, { content: '甲完成' });
        sse(res, {}, 'stop');
      }
    } else if (text.includes('乙工具')) {
      if (!hasToolResult) {
        sse(res, {
          tool_calls: [
            { index: 0, id: 'call_ghost', type: 'function', function: { name: 'ghost_tool', arguments: '{}' } },
          ],
        });
        sse(res, {}, 'tool_calls');
      } else {
        sse(res, { content: '乙完成' });
        sse(res, {}, 'stop');
      }
    } else {
      sse(res, { content: 'ok' });
      sse(res, {}, 'stop');
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const { handleChat } = await import('../src/loop.js');

    // A) Operit 未点名：payload.tools 不含别的手
    let res = fakeRes();
    await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, res, {
      model: '小墨',
      stream: true,
      messages: [{ role: 'user', content: '手机A' }],
    });
    const bodyA = upstreamBodies.find((b) => lastUserText(b).includes('手机A'));
    const namesA = (bodyA?.tools || []).map((t) => t.function?.name || '');
    assert.ok(namesA.includes('proxy__core_read'));
    assert.ok(!namesA.some((n) => n.startsWith('phone__') || n.startsWith('desk__')));
    assert.ok(res.body.includes('ok'));

    // B) 用户明确点名 phone：才暴露 phone__*
    res = fakeRes();
    await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, res, {
      model: '小墨',
      stream: true,
      messages: [{ role: 'user', content: '用 phone 看手机B' }],
    });
    const bodyB = upstreamBodies.find((b) => lastUserText(b).includes('手机B'));
    assert.ok((bodyB?.tools || []).some((t) => t.function?.name === 'phone__hand_info'));

    // C) Operit 包工具原生调用 → 还原 XML 发回客户端，不再进端队列超时
    res = fakeRes();
    await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, res, {
      model: '小墨',
      stream: true,
      messages: [{ role: 'user', content: '列窗口' }],
    });
    const winCalls = upstreamBodies.filter((b) => lastUserText(b).includes('列窗口'));
    assert.equal(winCalls.length, 1, '只调用一次上游，不应重进工具循环');
    assert.ok(res.body.includes('<tool name=\\"Automatic_ui_base:list_windows\\">'), res.body.slice(-600));
    assert.ok(res.body.includes('<param name=\\"window\\">all</param>'));
    assert.ok(!res.body.includes('timeout'));

    // D) 未授权跨手工具：立即返回错误给模型，不 dispatch 等待 60 秒
    const t0 = Date.now();
    res = fakeRes();
    await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, res, {
      model: '小墨',
      stream: true,
      messages: [{ role: 'user', content: '甲工具' }],
    });
    assert.ok(Date.now() - t0 < 3000, '未授权工具不应等待超时');
    assert.ok(res.body.includes('甲完成'));
    const sidD = res.headers['X-Session-Id'];
    const sesD = await store.getSession(sidD);
    const toolD = sesD.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_desk');
    assert.ok(toolD && toolD.content.includes('未授权'), toolD?.content);

    // E) 未知裸工具（非 XML 手）：直接报未知，不排队
    res = fakeRes();
    await handleChat({ method: 'POST', headers: { 'x-end-id': 'hermes' } }, res, {
      model: '小墨',
      stream: true,
      messages: [{ role: 'user', content: '乙工具' }],
    });
    assert.ok(res.body.includes('乙完成'));
    const sidE = res.headers['X-Session-Id'];
    const sesE = await store.getSession(sidE);
    const toolE = sesE.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_ghost');
    assert.ok(toolE && toolE.content.includes('未知或未注册'), toolE?.content);
  } finally {
    mcpMod.stopMcpHs();
    await mock.close();
    await new Promise((resolve) => bridge.server.close(resolve));
    cfg.mcpHands = [];
  }
});
