import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('单条删除：进回收站备份而不是归档，并同步清理 SQLite/JSON/知识库/索引，可还原', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  const db = await import('../src/consciousness/db.js');
  const store = await import('../src/store.js');
  const transcript = await import('../src/consciousness/transcript.js');
  const vault = await import('../src/consciousness/vault.js');
  const registry = await import('../src/consciousness/registry.js');
  const cleanup = await import('../src/consciousness/sessionCleanup.js');
  const recycle = await import('../src/recycleBin.js');
  const { adminRoutes } = await import('../src/routes/admin.js');

  const now = Date.now();
  const vaultRoot = path.join(dataDir, 'wiki');

  async function makeSession(id, text) {
    const session = store.createSession(id, 'operit');
    session.messages.push(
      { id: `m1_${id}`, role: 'user', content: text, createdAt: now },
      { id: `m2_${id}`, role: 'assistant', content: '收到', createdAt: now + 1 },
    );
    await store.saveSession(session);
    await transcript.appendTurn({ sessionId: id, endId: 'operit', userMsg: text, assistantMsg: '收到', at: now });
    const rel = await vault.exportSession({ sessionId: id, endId: 'operit', events: transcript.eventsFor(id), createdAt: now });
    return rel;
  }

  const rel = await makeSession('s_del1', '要被删除的完整对话');
  const h = db.getDb();
  h.prepare('INSERT INTO memory_index_sources (path, source, hash, mtime, size) VALUES (?,?,?,?,?)').run(
    'sessions:s_del1', 'sessions', 'hashdel', now, 10,
  );

  const out = await cleanup.deleteSessionToRecycle('s_del1');
  assert.equal(out.ok, true);
  assert.equal(out.removed.sessionJson, 1);
  assert.equal(out.removed.kbFiles, 1);
  assert.ok(out.removed.events >= 2);
  assert.ok(out.backupName.startsWith('session-delete-'));
  assert.ok(fs.existsSync(out.backupDir));

  // SQLite 归档表里没有它（不是归档删除）
  assert.equal(h.prepare('SELECT COUNT(*) AS n FROM session_transcript_archives WHERE session_id = ?').get('s_del1').n, 0);
  assert.equal(h.prepare('SELECT COUNT(*) AS n FROM session_transcript_cold_archives WHERE session_id = ?').get('s_del1').n, 0);
  // JSON / 知识库 / 事件 / 索引 都同步清掉
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions', 's_del1.json')), false);
  assert.equal(fs.existsSync(path.join(vaultRoot, rel)), false);
  assert.equal(transcript.hasEvents('s_del1'), false);
  assert.equal(h.prepare('SELECT COUNT(*) AS n FROM memory_index_sources WHERE path = ?').get('sessions:s_del1').n, 0);
  const reg = await registry.loadRegistry();
  assert.ok(![...reg.values()].some((o) => o.path === rel));

  // 回收站里能看到并可还原
  const listed = await recycle.listRecycleBin();
  const item = listed.items.find((it) => it.name === out.backupName);
  assert.ok(item);
  assert.equal(item.kind, 'session-delete');
  assert.equal(item.label, '删除对话');
  assert.equal(item.restorable, true);
  const restored = await recycle.restoreBackup(out.backupName);
  assert.equal(restored.ok, true);
  assert.equal(restored.restored.sessions, 1);
  assert.equal(restored.restored.kbFiles, 1);
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions', 's_del1.json')), true);
  assert.equal(fs.existsSync(path.join(vaultRoot, rel)), true);
  assert.equal(transcript.hasEvents('s_del1'), true);

  // 通过管理接口 DELETE：连没有事件、只有 JSON 的会话也能删除（不再要求先有事件才能归档）
  const jsonOnly = store.createSession('s_del2', 'operit');
  jsonOnly.messages.push({ id: 'm1', role: 'user', content: '只有 JSON 的对话', createdAt: now });
  await store.saveSession(jsonOnly);
  const res = {
    status: 0,
    body: null,
    headers: {},
    headersSent: false,
    writableEnded: false,
    writeHead(s, h2) { this.status = s; this.headers = h2 || {}; this.headersSent = true; },
    setHeader() {},
    end(b) { this.body = JSON.parse(String(b || '{}')); this.writableEnded = true; },
    on() {},
    off() {},
  };
  await adminRoutes({ method: 'DELETE', headers: {}, on() {} }, res, new URL('http://x/v1/admin/sessions/s_del2'));
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.ok(String(res.body.backupName || '').startsWith('session-delete-'));
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions', 's_del2.json')), false);
});
