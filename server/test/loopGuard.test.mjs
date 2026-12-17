import { test } from 'node:test';
import assert from 'node:assert/strict';

test('loopGuard：相同调用复用结果、重复次数/连续同工具/相同结果触发熔断', async () => {
  const { createLoopGuard } = await import('../src/loopGuard.js');
  const g = createLoopGuard();

  // 完全相同参数：第一次无记录，执行后第二次返回缓存，第三次建议停止
  assert.equal(g.checkExact('proxy__core_read', '{"file":"SOUL.md"}'), null);
  assert.deepEqual(g.record('proxy__core_read', '{"file":"SOUL.md"}', { ok: true, content: 'a' }).stop, false);
  const hit = g.checkExact('proxy__core_read', '{ "file": "SOUL.md" }');
  assert.equal(hit.stop, false);
  assert.equal(hit.result.ok, true);
  assert.equal(hit.result._cached, true);
  const hit2 = g.checkExact('proxy__core_read', '{"file":"SOUL.md"}');
  assert.equal(hit2.stop, true);

  // 参数不同但结果相同：连续 3 次同结果熔断
  const g2 = createLoopGuard();
  const r1 = { ok: true, stdout: '', stderr: '', code: 0 };
  assert.equal(g2.record('hermes__exec', '{"command":"echo 1"}', r1).stop, false);
  assert.equal(g2.record('hermes__exec', '{"command":"echo 2"}', { ...r1 }).stop, false);
  const stopped = g2.record('hermes__exec', '{"command":"echo 3"}', { ...r1 });
  assert.equal(stopped.stop, true);
  assert.match(stopped.reason, /返回相同结果/);

  // 同一工具连续参数/输出都变化，达到 maxSameTool 才停
  const g3 = createLoopGuard({ maxSameTool: 3 });
  assert.equal(g3.record('hermes__exec', '{"command":"a"}', { n: 1 }).stop, false);
  assert.equal(g3.record('hermes__exec', '{"command":"b"}', { n: 2 }).stop, false);
  assert.equal(g3.wouldStop('hermes__exec'), false);
  const s3 = g3.record('hermes__exec', '{"command":"c"}', { n: 3 });
  assert.equal(s3.stop, true);
  assert.match(s3.reason, /连续 3 次/);
  // 换一个工具重置连续计数
  const g4 = createLoopGuard({ maxSameTool: 2 });
  assert.equal(g4.record('a', '{}', { n: 1 }).stop, false);
  assert.equal(g4.record('a', '{"x":1}', { n: 2 }).stop, true);
  assert.equal(g4.wouldStop('a'), true);
  assert.equal(g4.wouldStop('b'), false);
});
