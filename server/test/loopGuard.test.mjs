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

  // 同一工具连续读不同文档：参数和结果都不同（有进展），不熔断
  const g3 = createLoopGuard({ maxSameTool: 3 });
  for (let i = 1; i <= 6; i += 1) {
    assert.equal(g3.record('proxy__core_read', JSON.stringify({ file: `doc${i}.md` }), { ok: true, content: `doc-${i}` }).stop, false);
  }
  assert.equal(g3.wouldStop('proxy__core_read'), false);

  // 同一工具相同参数、结果每次变（如命令输出带时间戳）：达到 maxSameTool 停
  const g5 = createLoopGuard({ maxSameTool: 3 });
  assert.equal(g5.record('hermes__exec', '{"command":"status"}', { t: 1 }).stop, false);
  assert.equal(g5.record('hermes__exec', '{"command":"status"}', { t: 2 }).stop, false);
  const s5 = g5.record('hermes__exec', '{"command":"status"}', { t: 3 });
  assert.equal(s5.stop, true);
  assert.match(s5.reason, /连续 3 次调用 hermes__exec/);

  // 换一个工具重置连续计数
  const g4 = createLoopGuard({ maxSameTool: 2 });
  assert.equal(g4.record('a', '{}', { n: 1 }).stop, false);
  assert.equal(g4.record('a', '{"x":1}', { n: 2 }).stop, false);
  assert.equal(g4.wouldStop('a'), false);
  assert.equal(g4.wouldStop('b'), false);
});
