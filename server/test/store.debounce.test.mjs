import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('touchClient 防抖：快速多次调用合并为一次落盘', async () => {
  await loadTempConfig(dataDir);
  const store = await import('../src/store.js');
  await store.initData();
  await store.registerEnd('e1', '端一');
  const fs = await import('node:fs/promises');
  const read = async () => JSON.parse(await fs.readFile(store.REGISTRY_FILE, 'utf8'));

  store.touchClient('c1', { model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  store.touchClient('c1', { model: 'm', messages: [{ role: 'user', content: 'hi2' }] });
  await sleep(120);
  let reg = await read();
  assert.equal(reg.clients?.c1, undefined, '120ms 内不应落盘（应有防抖窗口）');
  assert.equal(store.getRegistry().clients.c1.count, 2, '内存计数应立即生效');

  await sleep(700);
  reg = await read();
  assert.equal(reg.clients?.c1?.count, 2, '防抖窗口后应一次性落盘');
});

test('saveSession defer 合并写；立即写取消防抖', async () => {
  await loadTempConfig(dataDir);
  const store = await import('../src/store.js');
  await store.initData();
  const fs = await import('node:fs/promises');
  const readFile = async () => JSON.parse(await fs.readFile(`${store.SESSIONS_DIR}/sDefer.json`, 'utf8'));

  const session = store.createSession('sDefer', 'desktop', null);
  store.addMessage(session, { role: 'user', content: 'v1' });
  await store.saveSession(session);
  assert.equal((await readFile()).messages.length, 1);

  store.addMessage(session, { role: 'user', content: 'v2' });
  await store.saveSession(session, { defer: true });
  await sleep(120);
  assert.equal((await readFile()).messages.length, 1, 'defer 在防抖窗口内不得落盘');

  store.addMessage(session, { role: 'user', content: 'v3' });
  await store.saveSession(session);
  assert.equal((await readFile()).messages.length, 3, '立即写应立即生效');
  await sleep(700);
  assert.equal((await readFile()).messages.length, 3, 'pending 防抖已被取消，最终仍是完整内容');
});
