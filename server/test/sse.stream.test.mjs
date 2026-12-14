import { test } from 'node:test';
import assert from 'node:assert/strict';

function bodyFrom(chunks) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const t of chunks) c.enqueue(enc.encode(t));
      c.close();
    },
  });
}

test('iterateUpstreamSSE：多行 data / CRLF 帧 / 末帧无空行 三个边界', async () => {
  const { iterateUpstreamSSE } = await import('../src/sse.js');
  const frames = [];
  for await (const f of iterateUpstreamSSE(
    bodyFrom([
      'data: {"choices":[{"delta":\n',
      'data: {"content":"你好"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"世界"}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"content":"尾句"}}]}',
    ]),
  )) {
    frames.push(f);
  }
  const text = frames.map((f) => f.choices?.[0]?.delta?.content || '').join('|');
  assert.equal(text, '你好|世界|尾句', `多行/CRLF/尾帧都应解析，实际: ${text}`);
});
