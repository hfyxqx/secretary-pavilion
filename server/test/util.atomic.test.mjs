import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { useTempData } from './helpers.mjs';

const dataDir = useTempData();

test('atomicWrite 并发写同一文件不产生损坏内容', async () => {
  const { atomicWrite } = await import('../src/util.js');
  const file = path.join(dataDir, 'concurrent.json');
  const payloads = Array.from({ length: 24 }, (_, i) => JSON.stringify({ i, filler: 'x'.repeat(2000 + i) }));
  await Promise.all(payloads.map((p) => atomicWrite(file, p)));
  const text = await fs.readFile(file, 'utf8');
  assert.ok(payloads.includes(text), '最终内容必须是某一次完整写入（不能是并发写的交织产物）');
});
