import { test } from 'node:test';
import assert from 'node:assert/strict';

test('省略号尾判：…/... 及其尾随空白/换行都应视为模型截断', async () => {
  const { isEllipsisTail } = await import('../src/prompt.js');
  assert.equal(isEllipsisTail('好的…'), true);
  assert.equal(isEllipsisTail('好的...'), true);
  assert.equal(isEllipsisTail('好的…   '), true, '尾随空格也必须判截断（原 s* 漏反斜杠的缺陷）');
  assert.equal(isEllipsisTail('好的…\n'), true, '尾随换行也必须判截断');
  assert.equal(isEllipsisTail('路径…后缀'), false);
  assert.equal(isEllipsisTail('正常的句子'), false);
  assert.equal(isEllipsisTail(''), false);
  assert.equal(isEllipsisTail(undefined), false);
});
