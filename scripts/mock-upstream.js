// 规则化 mock 上游：OpenAI 兼容 /v1/chat/completions
// 触发规则（最后一条 user 内容）：
//   run:desktop   -> 调用 desktop__echo
//   run:phone     -> 调用 phone__echo
//   run:both      -> 同时调用两端
// 其余直接回复。含工具结果时直接收尾。
import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.env.MOCK_UPSTREAM_PORT || 19901);

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') return String(messages[i].content || '');
  }
  return '';
}

function decide(messages) {
  const sys = messages.find((m) => m.role === 'system')?.content || '';
  if (sys.includes('系统提示词整理器')) {
    const inputs = messages.find((m) => m.role === 'user')?.content || '';
    return {
      kind: 'text',
      content: `# 统一系统提示词（mock 合并）\n\n${inputs.slice(0, 4000)}\n\n## 代理说明\n你是同时拥有 phone 与 desktop 两端工具的智能体。回复首行写目标标记 [to:端名]，工具名带端前缀。`,
    };
  }
  if (sys.includes('记忆抽取器')) {
    return { kind: 'text', content: '["mock 记忆：用户在内部测试中使用双端代理"]' };
  }
  if (sys.includes('梦境整理器·Light')) {
    const src = messages.find((m) => m.role === 'user')?.content || '';
    const file = (/路径：(.+)/.exec(src) || [])[1] || 'mock-corpus.txt';
    return {
      kind: 'text',
      content: JSON.stringify({
        candidates: [
          {
            text: 'mock 梦境候选：用户偏好自动化测试',
            confidence: 0.9,
            evidence: [{ file: file.trim(), line: 2 }],
            kind: 'memory',
          },
        ],
      }),
    };
  }
  if (sys.includes('梦境整理器·REM')) {
    return {
      kind: 'text',
      content: JSON.stringify({
        patterns: ['mock 模式：测试偏好重复出现'],
        contradictions: [],
        repeatedThemes: ['自动化测试'],
      }),
    };
  }
  if (sys.includes('梦境整理器·Deep')) {
    const src = messages.find((m) => m.role === 'user')?.content || '';
    const fileMatches = [...src.matchAll(/evidence[^\n]*?"file"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
    const file = fileMatches[0] || 'mock-corpus.txt';
    return {
      kind: 'text',
      content: JSON.stringify({
        scored: [
          {
            text: 'mock 梦境候选：用户偏好自动化测试',
            score: 0.9,
            confidence: 0.9,
            evidence: [{ file, line: 2 }],
            promote: true,
          },
        ],
      }),
    };
  }
  if (sys.includes('画像回顾器')) {
    const src = messages.find((m) => m.role === 'user')?.content || '';
    const file = (/路径：(.+)/.exec(src) || [])[1] || 'mock-notes.md';
    return {
      kind: 'text',
      content: JSON.stringify({
        user: [
          {
            text: 'mock 画像：用户重视本地可控与可恢复',
            confidence: 0.8,
            evidence: [{ file: file.trim(), line: 1 }],
          },
        ],
      }),
    };
  }
  if (sys.includes('主题派生器')) {
    const src = messages.find((m) => m.role === 'user')?.content || '';
    const paths = [...src.matchAll(/路径：(.+)/g)].map((m) => m[1].trim()).slice(0, 3);
    return {
      kind: 'text',
      content: JSON.stringify({
        pages: [
          {
            title: 'mock 派生：测试主题',
            content: '# mock 派生：测试主题\n\n由 mock 生成的派生页。',
            sources: paths,
          },
        ],
      }),
    };
  }
  if (sys.includes('记忆整理器')) {
    return {
      kind: 'text',
      content:
        '{"promote":{"memory":[{"text":"mock 整理：用户偏好自动化测试","replaces":[]}],"user":[]},"diary":"mock 整理完成"}',
    };
  }
  if (sys.includes('分类器') || sys.includes('多端智能体代理')) {
    const src = messages.find((m) => m.role === 'user')?.content || '';
    const lines = src.split(/\r?\n/).filter((l) => /^\[\d+\]/.test(l));
    const arr = lines.map((l) => {
      const i = Number(/^\[(\d+)\]/.exec(l)?.[1] || 0);
      const keep = /人格|身份|角色|助手|准则|安全|称呼|偏好|you are|guideline/i.test(l);
      const suggest = keep && /you are|persona|身份|界面|环境/i.test(l);
      return { i, keep, label: keep ? (suggest ? '已改写：身份与准则' : '身份与准则') : '工具与环境说明', rewrite: suggest ? '（mock 改写）' + l.slice(0, 60) : '', rewriteZh: suggest ? '（mock 改写中文）' + l.slice(0, 60) : '' };
    });
    return { kind: 'text', content: JSON.stringify(arr) };
  }
  if (sys.includes('翻译器')) {
    const src = messages.find((m) => m.role === 'user')?.content || '';
    const blocks = src.split(/\n{2,}/).filter((l) => /^\[\d+\]/.test(l.trim()));
    const arr = blocks.map((b) => {
      const m = /^\[(\d+)\]\s*([\s\S]*)$/.exec(b.trim());
      return { i: Number(m?.[1] || 0), zh: `（mock 译文）${(m?.[2] || '').slice(0, 300)}` };
    });
    return { kind: 'text', content: JSON.stringify(arr) };
  }
  if (sys.includes('替换提示词生成器')) {
    return {
      kind: 'text',
      content:
        '（系统提示词已由秘书阁统一管理。身份、人格与长期记忆会在每次对话时自动注入，此处无需重复。）\n\n请保留本客户端原有的界面操作、工具调用与格式约定；其余内容可以清空。\n（mock 替换稿）',
    };
  }

  const hasToolResult = messages.some((m) => m.role === 'tool');
  if (hasToolResult) {
    const toolMsg = [...messages].reverse().find((m) => m.role === 'tool');
    return {
      kind: 'text',
      content: `[to:desktop]\n工具执行完毕，结果如下：${String(toolMsg?.content || '').slice(0, 300)}\n\n这一轮就到这里。`,
    };
  }

  const text = lastUserText(messages);
  const calls = [];
  if (/run:both/.test(text)) {
    calls.push({ name: 'desktop__echo', args: { text } }, { name: 'phone__echo', args: { text } });
  } else if (/run:desktop/.test(text)) {
    calls.push({ name: 'desktop__echo', args: { text } });
  } else if (/run:phone/.test(text)) {
    calls.push({ name: 'phone__echo', args: { text } });
  }
  if (calls.length) {
    const target = calls.length > 1 ? 'desktop' : calls[0].name.split('__')[0];
    return {
      kind: 'tool',
      content: `[to:${target}]\n收到，先在对应端执行。`,
      calls,
    };
  }
  return {
    kind: 'text',
    content: `[to:desktop]\n（mock 上游）收到你的消息：${text.slice(0, 200)}\n\n想触发工具测试，请发送 run:desktop / run:phone / run:both。`,
  };
}

function sseWrite(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function chunk(model, delta, finishReason = null) {
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function splitText(text, size = 12) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function mockEmbed(text, dims) {
  const hash = crypto.createHash('sha256').update(String(text)).digest();
  let seed = hash.readUInt32LE(0) || 1;
  const vec = new Array(dims);
  let norm2 = 0;
  for (let i = 0; i < dims; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const v = (seed / 4294967296) * 2 - 1;
    vec[i] = v;
    norm2 += v * v;
  }
  const norm = Math.sqrt(norm2) || 1;
  return vec.map((v) => v / norm);
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || (!req.url.startsWith('/v1/chat/completions') && !req.url.startsWith('/v1/embeddings'))) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'mock upstream: not found' } }));
    return;
  }
  let raw = '';
  for await (const c of req) raw += c;
  let body = {};
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    res.writeHead(400);
    res.end('bad json');
    return;
  }
  if (req.url.startsWith('/v1/embeddings')) {
    const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
    const dims = Number(body.dimensions) || Number(process.env.MOCK_EMBED_DIMS) || 1024;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        object: 'list',
        model: body.model || 'mock-embed',
        data: inputs.map((text, index) => ({ object: 'embedding', index, embedding: mockEmbed(text, dims) })),
      }),
    );
    return;
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const model = body.model || 'mock-model';
  const decision = decide(messages);

  if (!body.stream) {
    const message =
      decision.kind === 'tool'
        ? {
            role: 'assistant',
            content: decision.content,
            tool_calls: decision.calls.map((c, i) => ({
              id: `call_mock_${Date.now()}_${i}`,
              type: 'function',
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          }
        : { role: 'assistant', content: decision.content };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message, finish_reason: decision.kind === 'tool' ? 'tool_calls' : 'stop' }],
      }),
    );
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  sseWrite(res, chunk(model, { role: 'assistant', content: '' }));
  for (const piece of splitText(decision.content)) {
    sseWrite(res, chunk(model, { content: piece }));
    await new Promise((r) => setTimeout(r, 15));
  }
  if (decision.kind === 'tool') {
    decision.calls.forEach((c, i) => {
      sseWrite(res, chunk(model, {
        tool_calls: [
          {
            index: i,
            id: `call_mock_${Date.now()}_${i}`,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          },
        ],
      }));
    });
    sseWrite(res, chunk(model, {}, 'tool_calls'));
  } else {
    sseWrite(res, chunk(model, {}, 'stop'));
  }
  res.write('data: [DONE]\n\n');
  res.end();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock-upstream] listening on http://127.0.0.1:${PORT}/v1`);
});
