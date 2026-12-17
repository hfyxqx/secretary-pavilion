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
      return true;
    },
    end(d) {
      if (d !== undefined) this.body += String(d);
      this.writableEnded = true;
    },
    on() {},
  };
}

const UPSTREAM_MODEL = {
  id: 'deepseek-v4.1-flash',
  object: 'model',
  created: 1797416312,
  owned_by: 'opencode',
  name: 'DeepSeek V4.1 Flash',
  canonical_id: 'deepseek/deepseek-v4.1-flash',
  description: '测试模型',
  modalities: { input: ['text', 'image/jpeg', 'image/png', 'application/pdf'], output: ['text'] },
  capabilities: {
    tools: { supported: true },
    reasoning: { supported: true, effort: ['low', 'high', 'max'] },
    structured_output: true,
    temperature: true,
    top_p: true,
    top_k: true,
  },
  limit: { context: 1000000, output: 384000 },
  api: { 'chat-completions': { capabilities: { tools: { choice: ['auto', 'none', 'required', 'tool'] } } } },
  cost: { text: { input: { price: 0.15 }, output: { price: 0.6 } } },
};

test('/v1/models 自动同步上游能力元数据；请求参数与思考档位透传', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.upstream.model = 'deepseek-v4.1-flash';
  let capturedPayload = null;
  const mock = await startMockServer(async (req, res, body) => {
    if (req.url === '/models' || req.url === '/v1/models?x') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [UPSTREAM_MODEL] }));
      return;
    }
    if (req.url === '/chat/completions' || req.url === '/v1/chat/completions') {
      capturedPayload = body;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  cfg.upstream.baseUrl = mock.url;
  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const identity = await import('../src/identity.js');
    await identity.writeDoc('SOUL.md', '# SOUL.md - 你是谁\n\n**身份名片**\n- **名字：** 小墨\n- **Emoji：** 🌙\n', 'replace');
    const { resetModelCatalogCache, proxyModelObject } = await import('../src/modelCatalog.js');
    resetModelCatalogCache();
    const { chatRoutes } = await import('../src/routes/chat.js');

    // 列表接口：带上上下文、模态、思考档位、常见客户端别名字段
    let res = fakeRes();
    await chatRoutes(
      { method: 'GET', headers: {}, url: '/v1/models' },
      res,
      new URL('http://x/v1/models'),
    );
    assert.equal(res.status, 200);
    const list = JSON.parse(res.body);
    assert.equal(list.data.length, 1);
    const m = list.data[0];
    assert.equal(m.id, '小墨');
    assert.equal(m.name, '小墨');
    assert.equal(m.owned_by, '秘书阁');
    assert.equal(m.provider, '秘书阁');
    assert.equal(m.upstream_id, 'deepseek-v4.1-flash');
    assert.equal(m.context_length, 1000000);
    assert.equal(m.context_window, 1000000);
    assert.equal(m.max_input_tokens, 1000000);
    assert.equal(m.max_output_tokens, 384000);
    assert.equal(m.attachment, true);
    assert.equal(m.reasoning, true);
    assert.equal(m.tool_call, true);
    assert.deepEqual(m.input_modalities, ['text', 'image', 'pdf']);
    assert.deepEqual(m.output_modalities, ['text']);
    assert.equal(m.architecture.modality, 'text+image+pdf->text');
    assert.ok(m.supported_parameters.includes('tools'));
    assert.ok(m.supported_parameters.includes('reasoning_effort'));
    assert.ok(m.supported_parameters.includes('response_format'));
    assert.deepEqual(m.reasoning_effort_levels, ['low', 'high', 'max']);
    assert.deepEqual(m.capabilities.reasoning.effort, ['low', 'high', 'max']);
    assert.equal(m.limit.context, 1000000);

    // 单模型详情接口（智能体名、上游模型名都可访问）
    res = fakeRes();
    await chatRoutes(
      { method: 'GET', headers: {}, url: `/v1/models/${encodeURIComponent('小墨')}` },
      res,
      new URL(`http://x/v1/models/${encodeURIComponent('小墨')}`),
    );
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).id, '小墨');
    assert.equal(JSON.parse(res.body).context_length, 1000000);
    res = fakeRes();
    await chatRoutes(
      { method: 'GET', headers: {}, url: '/v1/models/deepseek-v4.1-flash' },
      res,
      new URL('http://x/v1/models/deepseek-v4.1-flash'),
    );
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).id, '小墨');

    // 聊天请求：reasoning_effort / max_tokens / top_p 等透传给上游
    const { handleChat } = await import('../src/loop.js');
    const chatRes = fakeRes();
    await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'operit' } },
      chatRes,
      {
        model: 'deepseek-v4.1-flash',
        stream: false,
        reasoning_effort: 'max',
        max_tokens: 321,
        max_completion_tokens: 654,
        top_p: 0.9,
        top_k: 20,
        temperature: 0.2,
        messages: [{ role: 'user', content: 'hi' }],
      },
    );
    assert.ok(capturedPayload, '应调用上游 chat/completions');
    assert.equal(capturedPayload.model, 'deepseek-v4.1-flash', '发往上游仍用真实模型');
    assert.equal(JSON.parse(chatRes.body).model, '小墨', '响应 model 返回智能体名');
    assert.equal(capturedPayload.reasoning_effort, 'max');
    assert.equal(capturedPayload.max_tokens, 321);
    assert.equal(capturedPayload.max_completion_tokens, 654);
    assert.equal(capturedPayload.top_p, 0.9);
    assert.equal(capturedPayload.top_k, 20);
    assert.equal(capturedPayload.temperature, 0.2);
    assert.ok(JSON.parse(chatRes.body).choices?.[0]?.message?.content?.includes('ok'));

    // 多模态消息：content parts（图片等）原样转发给上游，文本部分加来源标记
    capturedPayload = null;
    const imgRes = fakeRes();
    await handleChat(
      { method: 'POST', headers: { 'x-end-id': 'operit' } },
      imgRes,
      {
        model: 'deepseek-v4.1-flash',
        stream: false,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '看看这张图' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            ],
          },
        ],
      },
    );
    const lastUser = [...(capturedPayload.messages || [])].reverse().find((mm) => mm.role === 'user');
    assert.ok(Array.isArray(lastUser?.content), '多模态 content parts 应保留为数组');
    assert.ok(lastUser.content.some((p) => p.type === 'image_url' && p.image_url?.url?.startsWith('data:image/png')));
    assert.ok(lastUser.content.some((p) => p.type === 'text' && p.text.includes('看看这张图') && p.text.includes('[[from:operit]]')));

    // 上游不可达：退回最小模型对象（仍用项目名 + 智能体名），不报错
    await mock.close();
    resetModelCatalogCache();
    const fallback = await proxyModelObject();
    assert.equal(fallback.id, '小墨');
    assert.equal(fallback.object, 'model');
    assert.equal(fallback.owned_by, '秘书阁');
    assert.equal(fallback.context_length, undefined);
  } finally {
    await mock.close().catch(() => {});
  }
});
