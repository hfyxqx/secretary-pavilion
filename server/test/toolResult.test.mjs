import { test } from 'node:test';
import assert from 'node:assert/strict';

test('stringifyToolResult：超限截断后仍是合法 JSON 且带 _truncated/originalChars', async () => {
  const { stringifyToolResult } = await import('../src/util.js');
  const small = { ok: true, file: 'a.txt', content: 'hi' };
  assert.deepEqual(JSON.parse(stringifyToolResult(small, 8000)), small);

  for (const max of [8000, 8016]) {
    const big = { ok: true, file: 'tools.md', content: '中文内容🌙'.repeat(2000) };
    const out = stringifyToolResult(big, max);
    assert.ok(out.length <= max + 20, `长度应接近上限: ${out.length}`);
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed._truncated, true);
    assert.equal(parsed.originalChars, JSON.stringify(big).length);
    assert.equal(parsed.file, 'tools.md');
    assert.ok(typeof parsed.content === 'string' && parsed.content.length > 0);
  }

  // 数组/嵌套对象也不切半个元素，保持 JSON 可解析
  const arr = { ok: true, hits: Array.from({ length: 300 }, (_, i) => ({ date: '2026-12-16', line: `第 ${i} 条 ${'内容'.repeat(30)}` })) };
  const outArr = stringifyToolResult(arr, 600);
  const parsedArr = JSON.parse(outArr);
  assert.equal(parsedArr.ok, true);
  assert.equal(parsedArr._truncated, true);
  assert.ok(Array.isArray(parsedArr.hits));
  assert.ok(outArr.length <= 640, `长度 ${outArr.length}`);

  // 顶层是字符串/数组也能兜底
  const outStr = stringifyToolResult('x'.repeat(9000), 800);
  assert.equal(JSON.parse(outStr)._truncated, true);
  assert.equal(JSON.parse(outStr).originalChars, JSON.stringify('x'.repeat(9000)).length);
});

test('stringifyToolResult：反斜杠/引号转义后仍不超上限，且保留结构化字段', async () => {
  const { stringifyToolResult } = await import('../src/util.js');
  const big = { ok: true, file: 'tools.md', content: 'C:\\Users\\user\\Desktop\\"x"\\'.repeat(500) };
  for (const max of [4000, 8000]) {
    const out = stringifyToolResult(big, max);
    assert.ok(out.length <= max, `长度 ${out.length} 应不超过 ${max}`);
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed._truncated, true);
    assert.equal(parsed.originalChars, JSON.stringify(big).length);
    assert.equal(parsed.file, 'tools.md');
    assert.ok(typeof parsed.content === 'string' && parsed.content.length > 0);
  }
});
