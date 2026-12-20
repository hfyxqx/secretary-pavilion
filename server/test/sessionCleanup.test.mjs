import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('聊天记录清理：SQLite、会话 JSON、知识库导出、注册表与检索索引同步删除，且先备份', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  const db = await import('../src/consciousness/db.js');
  const store = await import('../src/store.js');
  const transcript = await import('../src/consciousness/transcript.js');
  const nodes = await import('../src/consciousness/sessionNodes.js');
  const vault = await import('../src/consciousness/vault.js');
  const archive = await import('../src/consciousness/archive.js');
  const registry = await import('../src/consciousness/registry.js');
  const cleanup = await import('../src/consciousness/sessionCleanup.js');

  const now = Date.now();
  const vaultRoot = path.join(dataDir, 'wiki');

  async function makeSession(id, text, { pinned = false } = {}) {
    const session = store.createSession(id, 'operit');
    session.messages.push(
      { id: `m1_${id}`, role: 'user', content: text, createdAt: now },
      { id: `m2_${id}`, role: 'assistant', content: '好的，已收到', createdAt: now + 1 },
    );
    await store.saveSession(session);
    await transcript.appendTurn({ sessionId: id, endId: 'operit', userMsg: text, assistantMsg: '好的，已收到', at: now });
    if (pinned) nodes.pinNode(nodes.nodeBySessionId(id).session_key, true);
    const rel = await vault.exportSession({ sessionId: id, endId: 'operit', events: transcript.eventsFor(id), createdAt: now });
    return { session, rel: `${rel}` };
  }

  const target = await makeSession('s_clean1', '帮我安装并常驻桥接程序 清理测试目标');
  const keep = await makeSession('s_keep2', '另一段普通聊天 保留测试');
  const pinned = await makeSession('s_pin3', '帮我安装并常驻桥接程序 清理测试目标（固定）', { pinned: true });
  // 给目标会话造一条 SQLite 归档与检索索引源
  archive.archiveSession({ sessionId: 's_clean1', sessionKey: 'session:s_clean1', reason: 'archived', at: now });
  const h = db.getDb();
  h.prepare('INSERT INTO memory_index_sources (path, source, hash, mtime, size) VALUES (?,?,?,?,?)').run(
    'sessions:s_clean1', 'sessions', 'hash1', now, 10,
  );
  h.prepare('INSERT INTO memory_index_sources (path, source, hash, mtime, size) VALUES (?,?,?,?,?)').run(
    `kb:${target.rel}`, 'kb', 'hash2', now, 10,
  );

  // 预览：匹配目标（关键词命中），跳过固定会话，不动数据
  const preview = await cleanup.cleanupSessions({ keyword: '清理测试目标', keepPinned: true, dryRun: true });
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.matched, 1);
  assert.equal(preview.skippedPinned, 1);
  assert.equal(preview.kbFiles, 1);
  assert.deepEqual(preview.ids, ['s_clean1']);
  assert.ok(fs.existsSync(path.join(dataDir, 'sessions', 's_clean1.json')));

  const out = await cleanup.cleanupSessions({ keyword: '清理测试目标', keepPinned: true, dryRun: false });
  assert.equal(out.ok, true);
  assert.equal(out.matched, 1);
  assert.equal(out.removed.sessionJson, 1);
  assert.ok(out.removed.events >= 2);
  assert.ok(out.removed.archives >= 1);
  assert.equal(out.removed.kbFiles, 1);
  assert.ok(out.removed.indexSources >= 2);
  assert.ok(out.backupDir && fs.existsSync(out.backupDir));

  // 备份包含 SQLite 全库、会话 JSON 与知识库 md
  assert.ok(fs.existsSync(path.join(out.backupDir, 'consciousness.sqlite')));
  assert.ok(fs.existsSync(path.join(out.backupDir, 'sessions', 's_clean1.json')));
  assert.ok(fs.existsSync(path.join(out.backupDir, '20-对话', path.basename(target.rel))));
  assert.ok(fs.existsSync(path.join(out.backupDir, 'manifest.json')));

  // 目标的 SQLite / JSON / 知识库 / 注册表 / 索引均已同步清除
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions', 's_clean1.json')), false);
  assert.equal(transcript.hasEvents('s_clean1'), false);
  assert.equal(nodes.nodeBySessionId('s_clean1'), null);
  assert.equal(h.prepare('SELECT COUNT(*) AS n FROM session_transcript_archives WHERE session_id = ?').get('s_clean1').n, 0);
  assert.equal(h.prepare('SELECT COUNT(*) AS n FROM session_transcript_cold_archives WHERE session_id = ?').get('s_clean1').n, 0);
  assert.equal(fs.existsSync(path.join(vaultRoot, target.rel)), false);
  const reg = await registry.loadRegistry();
  assert.ok(![...reg.values()].some((o) => o.session_id === 's_clean1'), '注册表不应残留已删对话对象');
  assert.equal(
    h.prepare('SELECT COUNT(*) AS n FROM memory_index_sources WHERE path = ? OR path = ?').get('sessions:s_clean1', `kb:${target.rel}`).n,
    0,
    '检索索引源应同步删除',
  );

  // 保留的普通会话与固定会话不受影响
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions', 's_keep2.json')), true);
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions', 's_pin3.json')), true);
  assert.equal(transcript.hasEvents('s_keep2'), true);
  assert.equal(transcript.hasEvents('s_pin3'), true);
  assert.equal(fs.existsSync(path.join(vaultRoot, keep.rel)), true);
  assert.equal(fs.existsSync(path.join(vaultRoot, pinned.rel)), true);

  // 生成的清理接口路由可用（通过 adminRoutes 调用预览，确认不执行删除）
  const { adminRoutes } = await import('../src/routes/admin.js');
  const fakeRes = {
    status: 0,
    body: null,
    writeHead(s) { this.status = s; },
    end(b) { this.body = JSON.parse(b); },
  };
  const fakeReq = (method) => {
    const handlers = {};
    return {
      method,
      headers: {},
      on(ev, cb) {
        handlers[ev] = cb;
        if (ev === 'data') cb(Buffer.from(JSON.stringify({ keyword: '保留测试', keepPinned: true, dryRun: true })));
        if (ev === 'end') cb();
      },
    };
  };
  await adminRoutes(fakeReq('POST'), fakeRes, new URL('http://x/v1/admin/sessions/cleanup'));
  assert.equal(fakeRes.status, 200);
  assert.equal(fakeRes.body.ok, true);
  assert.equal(fakeRes.body.matched, 1);
  assert.ok(fs.existsSync(path.join(dataDir, 'sessions', 's_keep2.json')));
});
