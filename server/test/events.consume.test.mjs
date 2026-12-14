import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

async function setup() {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  getConfig().consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
}

test('事件游标升级为 file+offset：limit 边界不重放不丢', async () => {
  await setup();
  const events = await import('../src/consciousness/events.js');
  const db = await import('../src/consciousness/db.js');
  await events.appendEvent({ uid: 'u1', path: 'a.md' });
  await events.appendEvent({ uid: 'u2', path: 'b.md' });
  await events.appendEvent({ uid: 'u3', path: 'c.md' });

  const seen = [];
  const handler = async (e) => {
    seen.push(e.uid);
  };
  const r1 = await events.consumeEvents({ handler, limit: 1 });
  assert.equal(r1.processed, 1);
  const cur = JSON.parse(db.kvGet('events.cursor'));
  assert.ok(typeof cur.file === 'string' && cur.file.length > 0, '游标应含文件名');
  assert.ok(typeof cur.offset === 'number', '游标应含字节偏移');

  const r2 = await events.consumeEvents({ handler, limit: 1 });
  assert.equal(r2.processed, 1);
  const r3 = await events.consumeEvents({ handler, limit: 1 });
  assert.equal(r3.processed, 1);
  const r4 = await events.consumeEvents({ handler, limit: 1 });
  assert.equal(r4.processed, 0);
  assert.deepEqual(seen, ['u1', 'u2', 'u3'], '三条事件恰好各消费一次');
});

test('注册表批处理处理器：逐条累积、flush 一次落盘', async () => {
  await setup();
  const registry = await import('../src/consciousness/registry.js');
  const batch = registry.createEventHandler();
  await batch.apply({ uid: 'x1', path: 'p1.md', ts: 1 });
  await batch.apply({ uid: 'x2', path: 'p2.md', ts: 2 });
  await batch.apply({ uid: 'x1', action: 'delete', ts: 3 });
  const beforeFlush = await registry.loadRegistry();
  assert.equal(beforeFlush.has('x1'), false, 'flush 前不应写盘（以磁盘为准读取）');
  await batch.flush();
  const reg = await registry.loadRegistry();
  assert.equal(reg.has('x1'), false, 'delete 生效');
  assert.equal(reg.get('x2')?.path, 'p2.md');
});
