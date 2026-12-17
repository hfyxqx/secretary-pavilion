import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('touchEnd：对话请求自动登记设备并按软件名更新显示名；旧 clients 回填', async () => {
  await loadTempConfig(dataDir);
  const store = await import('../src/store.js');
  await store.initData();
  const fs = await import('node:fs/promises');
  await fs.writeFile(store.REGISTRY_FILE, JSON.stringify({ ends: {}, tools: {}, clients: {} }));
  await store.loadRegistry();

  assert.equal(store.touchEnd('phone', { name: 'Operit' }), true, '新设备应自动登记');
  assert.equal(store.getRegistry().ends.phone.name, 'Operit');
  assert.equal(store.getRegistry().ends.phone.nameSource, 'chat');

  store.touchEnd('phone', { name: 'Operit 2' });
  assert.equal(store.getRegistry().ends.phone.name, 'Operit 2', '聊天识别出的软件名可更新自动名');

  await store.registerEnd('phone', '端自己注册的名字');
  store.touchEnd('phone', { name: 'Other' });
  assert.equal(store.getRegistry().ends.phone.name, '端自己注册的名字', '端执行器注册名不被覆盖');

  await fs.writeFile(
    store.REGISTRY_FILE,
    JSON.stringify({ ends: {}, tools: {}, clients: { tablet: { lastSeen: 12345, count: 1 } } }),
  );
  await store.loadRegistry();
  const backfilled = store.getRegistry().ends.tablet;
  assert.ok(backfilled, '旧 clients 记录应回填为设备');
  assert.equal(backfilled.name, 'tablet');
  assert.equal(backfilled.lastSeen, 12345);
});

test('renameEnd：自动登记的端可改名合并；显式注册的 desktop 不迁移', async () => {
  await loadTempConfig(dataDir);
  const store = await import('../src/store.js');
  await store.initData();
  const fs = await import('node:fs/promises');
  await fs.writeFile(
    store.REGISTRY_FILE,
    JSON.stringify({
      ends: { desktop: { id: 'desktop', name: 'desktop', lastSeen: 100, addedAt: 100, nameSource: 'chat' } },
      tools: {},
      clients: { desktop: { lastSeen: 100, count: 3 } },
    }),
  );
  await store.loadRegistry();
  assert.equal(await store.renameEnd('desktop', 'operit', { name: 'Operit' }), true);
  const reg = store.getRegistry();
  assert.equal(reg.ends.desktop, undefined);
  assert.equal(reg.ends.operit.name, 'Operit');
  assert.equal(reg.clients.desktop, undefined);
  assert.equal(reg.clients.operit.count, 3);
  const saved = JSON.parse(await fs.readFile(store.REGISTRY_FILE, 'utf8'));
  assert.ok(saved.ends.operit && !saved.ends.desktop, '改名应已落盘');

  await fs.writeFile(
    store.REGISTRY_FILE,
    JSON.stringify({
      ends: { desktop: { id: 'desktop', name: 'desktop', lastSeen: 200, addedAt: 200, nameSource: 'registered' } },
      tools: {},
      clients: {},
    }),
  );
  await store.loadRegistry();
  assert.equal(await store.renameEnd('desktop', 'operit', { name: 'Operit' }), false, '显式注册的端不迁移');
  assert.ok(store.getRegistry().ends.desktop);
});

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
