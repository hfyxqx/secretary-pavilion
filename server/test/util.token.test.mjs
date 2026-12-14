import { test } from 'node:test';
import assert from 'node:assert/strict';
import { truncateToTokens, estimateTokens } from '../src/util.js';

test('truncateToTokens 按 token 估算截断且不超限', () => {
  const cjk = '人'.repeat(50); // 50 token
  const trimmed = truncateToTokens(cjk, 10);
  assert.equal(trimmed.length, 10);
  assert.equal(estimateTokens(trimmed), 10);

  const ascii = 'S'.repeat(50); // ceil(50/3.5) = 15 token
  const t2 = truncateToTokens(ascii, 10);
  assert.ok(estimateTokens(t2) <= 10);
  assert.ok(t2.length < 50 && t2.length > 0);

  assert.equal(truncateToTokens('短文本', 100), '短文本');
  assert.equal(truncateToTokens('', 5), '');
});
