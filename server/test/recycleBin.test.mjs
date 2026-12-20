import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('回收站：列出清理备份、还原会话与知识库/状态库、彻底删除、自动过期清理（跳过常规全量备份）', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  const store = await import('../src/store.js');
  const transcript = await import('../src/consciousness/transcript.js');
  const vault = await import('../src/consciousness/vault.js');
  const registry = await import('../src/consciousness/registry.js');
  const cleanup = await import('../src/consciousness/sessionCleanup.js');
  const recycle = await import('../src/recycleBin.js');

  const now = Date.now();
  const vaultRoot = path.join(dataDir, 'wiki');
  const session = store.createSession('s_recycle1', 'operit');
  session.messages.push(
    { id: 'm1', role: 'user', content: '待清理并还原的聊天', createdAt: now },
    { id: 'm2', role: 'assistant', content: '收到', createdAt: now + 1 },
  );
  await store.saveSession(session);
  await transcript.appendTurn({
    sessionId: 's_recycle1',
    endId: 'operit',
    userMsg: '待清理并还原的聊天',
    assistantMsg: '收到',
    at: now,
  });
  const rel = await vault.exportSession({
    sessionId: 's_recycle1',
    endId: 'operit',
    events: transcript.eventsFor('s_recycle1'),
    createdAt: now,
  });

  const out = await cleanup.cleanupSessions({ keyword: '待清理并还原', keepPinned: true, dryRun: false });
  assert.equal(out.removed.sessionJson, 1);
  assert.equal(out.removed.kbFiles, 1);
  const backupName = path.basename(out.backupDir);
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions', 's_recycle1.json')), false);
  assert.equal(fs.existsSync(path.join(vaultRoot, rel)), false);
  assert.equal(transcript.hasEvents('s_recycle1'), false);

  // 列表包含这份删除备份；常规全量备份目录（日期开头）不进回收站
  fs.mkdirSync(path.join(dataDir, 'backups', '2026-12-01-00-00-00'), { recursive: true });
  const listed = await recycle.listRecycleBin();
  const item = listed.items.find((it) => it.name === backupName);
  assert.ok(item, '回收站应列出聊天清理备份');
  assert.equal(item.kind, 'session-cleanup');
  assert.equal(item.restorable, true);
  assert.equal(item.sessionCount, 1);
  assert.equal(item.kbFileCount, 1);
  assert.ok(!listed.items.some((it) => it.name === '2026-12-01-00-00-00'), '常规全量备份不进回收站');

  // 还原：会话 JSON、知识库 20-对话 md、SQLite 事件/节点都应回来
  const restored = await recycle.restoreBackup(backupName);
  assert.equal(restored.ok, true);
  assert.equal(restored.restored.sessions, 1);
  assert.equal(restored.restored.kbFiles, 1);
  assert.ok(restored.restored.events >= 2);
  assert.ok(fs.existsSync(path.join(dataDir, 'sessions', 's_recycle1.json')));
  assert.ok(fs.existsSync(path.join(vaultRoot, rel)));
  assert.equal(transcript.hasEvents('s_recycle1'), true);
  assert.ok(transcript.eventsFor('s_recycle1').some((e) => String(e.content).includes('待清理并还原的聊天')));
  const reg = await registry.loadRegistry();
  assert.ok([...reg.values()].some((o) => o.path === rel), '还原后注册表应重新登记导出对象');

  // 自动过期：保留 5 天；手工造一份 10 天前的备份与一份 1 天前的备份
  const oldDir = path.join(dataDir, 'backups', 'session-cleanup-old');
  const freshDir = path.join(dataDir, 'backups', 'session-cleanup-fresh');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.mkdirSync(freshDir, { recursive: true });
  const oldStamp = new Date(now - 10 * 86400000).toISOString();
  const freshStamp = new Date(now - 1 * 86400000).toISOString();
  fs.writeFileSync(path.join(oldDir, 'manifest.json'), JSON.stringify({ kind: 'session-cleanup', createdAt: oldStamp, ids: [] }));
  fs.writeFileSync(path.join(freshDir, 'manifest.json'), JSON.stringify({ kind: 'session-cleanup', createdAt: freshStamp, ids: [] }));
  const setRes = await recycle.setRecycleSettings({ retentionDays: 5 });
  assert.equal(setRes.ok, true);
  assert.ok(setRes.removed.includes('session-cleanup-old'));
  assert.equal(fs.existsSync(oldDir), false);
  assert.equal(fs.existsSync(freshDir), true);
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', '2026-12-01-00-00-00')), true, '常规全量备份不受回收站自动删除影响');

  // 彻底删除单个备份
  const purged = await recycle.purgeBackup(backupName);
  assert.equal(purged.ok, true);
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', backupName)), false);
  // 无效路径被拒绝
  assert.equal((await recycle.purgeBackup('../evil')).ok, false);
  assert.equal((await recycle.purgeBackup('2026-12-01-00-00-00')).ok, false);
  // 保留 0 天 = 不自动删除
  const zero = await recycle.setRecycleSettings({ retentionDays: 0 });
  assert.equal(zero.ok, true);
  const listed2 = await recycle.listRecycleBin();
  assert.equal(listed2.retentionDays, 0);
  assert.ok(listed2.items.some((it) => it.name === 'session-cleanup-fresh'));
  // 设置非法值拒绝
  assert.equal((await recycle.setRecycleSettings({ retentionDays: -1 })).ok, false);
  assert.equal((await recycle.setRecycleSettings({ retentionDays: 'abc' })).ok, false);
});
