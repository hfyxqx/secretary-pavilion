import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('DB 不可用时 deleteWithArchive 中止：不删会话 JSON、不报成功', async () => {
  await loadTempConfig(dataDir);
  const store = await import('../src/store.js');
  await store.initData();
  const session = store.createSession('sNoDb', 'desktop', null);
  store.addMessage(session, { role: 'user', content: 'hi' });
  await store.saveSession(session);

  const lifecycle = await import('../src/consciousness/sessionLifecycle.js');
  const out = await lifecycle.deleteWithArchive({ sessionId: 'sNoDb' });
  assert.equal(out.ok, false, '归档失败（DB 不可用）时整体结果必须 ok:false');

  const kept = await store.getSession('sNoDb');
  assert.ok(kept, '归档失败后会话 JSON 不得被删除');
  assert.equal(kept.messages.length, 1);
});
