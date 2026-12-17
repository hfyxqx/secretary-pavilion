import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

async function setup() {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  const cfg = getConfig();
  cfg.consciousness.tidy = {
    policy: 'legacy',
    allowDelete: true,
    deleteBelowTokens: 100,
    deleteIdleHours: 2,
    archiveMidIdleHours: 6,
    archiveHighIdleHours: 24,
    highTokens: 1000,
    protectEnds: ['main'],
    protectedSessionKeys: [],
    coldEvents: 50000,
    coldBytes: 8 * 1024 * 1024,
  };
  cfg.consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  return { cfg };
}

test('归档→删除→判死→恢复；归档未删不算死；sha 篡改拒绝恢复', async () => {
  await setup();
  const db = await import('../src/consciousness/db.js');
  const transcript = await import('../src/consciousness/transcript.js');
  const archive = await import('../src/consciousness/archive.js');
  const tidy = await import('../src/consciousness/tidy.js');
  const now = Date.now();
  const H = 3600000;

  // A：小会话闲置 3h → 删除档
  transcript.appendEvent({ sessionId: 'sA', endId: 'desktop', content: '短', at: now - 3 * H });
  // B：中会话 150 token 闲置 7h → 归档档
  transcript.appendEvent({ sessionId: 'sB', endId: 'desktop', content: '字'.repeat(150), at: now - 7 * H });
  // C：大会话 1500 token 闲置 25h → 归档档
  transcript.appendEvent({ sessionId: 'sC', endId: 'desktop', content: '字'.repeat(1500), at: now - 25 * H });
  // D：cron 小会话闲置 30h → 只归档不删
  transcript.appendEvent({ sessionId: 'sD', endId: 'cron', kind: 'cron', content: '定时任务', at: now - 30 * H });
  // E：pinned 小会话 → 保护
  transcript.appendEvent({ sessionId: 'sE', endId: 'desktop', content: '置顶', at: now - 5 * H });
  const sessionNodes = await import('../src/consciousness/sessionNodes.js');
  const nodeE = sessionNodes.nodeBySessionId('sE');
  sessionNodes.pinNode(nodeE.session_key, true);
  // F：main 小会话 → 保护
  transcript.appendEvent({ sessionId: 'sF', endId: 'main', content: '主', at: now - 5 * H });
  // G：伪装成普通端的自动任务会话（首条 [cron:）→ 只归档不删（P8 兜底判据）
  transcript.appendEvent({ sessionId: 'sG', endId: 'desktop', content: '[cron: nightly] 自动任务内容', at: now - 30 * H });

  const out = await tidy.tidy({ now });
  const deletedIds = out.deleted.map((x) => x.sessionId);
  const archivedIds = out.archived.map((x) => x.sessionId);
  assert.ok(deletedIds.includes('sA'));
  assert.ok(archivedIds.includes('sB'));
  assert.ok(archivedIds.includes('sC'));
  assert.ok(archivedIds.includes('sD'), 'cron 会话只归档不删');
  assert.ok(!deletedIds.includes('sD'));
  assert.ok(archivedIds.includes('sG'), '首条含 [cron: 的会话应识别为自动任务，只归档');
  assert.ok(!deletedIds.includes('sG'));
  assert.ok(out.protected.some((x) => x.sessionId === 'sE'));
  assert.ok(out.protected.some((x) => x.sessionId === 'sF'));

  // A 已被删除：事件空、判死、归档 reason=deleted
  assert.equal(transcript.eventsFor('sA').length, 0);
  assert.equal(transcript.isDeadSession('sA'), true, '删除后应判死');
  const rowA = db.getDb().prepare('SELECT reason, encoding FROM session_transcript_archives WHERE session_id = ?').get('sA');
  assert.equal(rowA.reason, 'deleted');

  // B 归档但事件保留：不算死
  assert.ok(transcript.eventsFor('sB').length > 0);
  assert.equal(transcript.isDeadSession('sB'), false, '只归档没删除不算死');

  // 恢复 A
  const restored = await archive.restoreSession('sA');
  assert.equal(restored.ok, true);
  assert.ok(transcript.eventsFor('sA').length > 0);
  assert.equal(transcript.isDeadSession('sA'), false);

  // 篡改 sha → 拒绝恢复
  db.getDb().prepare('UPDATE session_transcript_archives SET sha256 = ? WHERE session_id = ?').run('deadbeef', 'sB');
  const bad = await archive.restoreSession('sB');
  assert.equal(bad.ok, false);
  assert.match(String(bad.error), /sha256/);
});

test('默认策略：所有普通会话闲置 30 天只归档、不删除；固定/主会话保护', async () => {
  await setup();
  const { getConfig } = await import('../src/config.js');
  const cfg = getConfig();
  cfg.consciousness.tidy.policy = 'archive-30d';
  cfg.consciousness.tidy.archiveAfterDays = 30;
  cfg.consciousness.tidy.allowDelete = false;
  const transcript = await import('../src/consciousness/transcript.js');
  const sessionNodes = await import('../src/consciousness/sessionNodes.js');
  const tidy = await import('../src/consciousness/tidy.js');
  const now = Date.now();
  const D = 24 * 3600000;

  transcript.appendEvent({ sessionId: 'oldSmall', endId: 'desktop', content: '短', at: now - 35 * D });
  transcript.appendEvent({ sessionId: 'young', endId: 'desktop', content: '短', at: now - 29 * D });
  transcript.appendEvent({ sessionId: 'pinnedOld', endId: 'desktop', content: '短', at: now - 40 * D });
  const pinned = sessionNodes.nodeBySessionId('pinnedOld');
  sessionNodes.pinNode(pinned.session_key, true);
  transcript.appendEvent({ sessionId: 'mainOld', endId: 'main', content: '主', at: now - 40 * D });

  const out = await tidy.tidy({ now });
  assert.equal(out.policy, 'archive-30d');
  assert.deepEqual(out.deleted, []);
  assert.ok(out.archived.some((x) => x.sessionId === 'oldSmall'), '超过 30 天应归档');
  assert.ok(!out.archived.some((x) => x.sessionId === 'young'), '未满 30 天不动');
  assert.ok(out.protected.some((x) => x.sessionId === 'pinnedOld'));
  assert.ok(out.protected.some((x) => x.sessionId === 'mainOld'));
  assert.equal(transcript.eventsFor('oldSmall').length, 1, '归档不删除原文');
});

test('legacy 策略不允许删除时，删除档改为归档', async () => {
  await setup();
  const { getConfig } = await import('../src/config.js');
  getConfig().consciousness.tidy.allowDelete = false;
  const transcript = await import('../src/consciousness/transcript.js');
  const tidy = await import('../src/consciousness/tidy.js');
  const now = Date.now();
  transcript.appendEvent({ sessionId: 'smallNoDelete', endId: 'desktop', content: '短', at: now - 3 * 3600000 });
  const out = await tidy.tidy({ now });
  assert.deepEqual(out.deleted, []);
  assert.ok(out.archived.some((x) => x.sessionId === 'smallNoDelete'));
  assert.equal(transcript.eventsFor('smallNoDelete').length, 1);
});

test('冷归档分片与多代恢复', async () => {
  await setup();
  const { getConfig } = await import('../src/config.js');
  getConfig().consciousness.tidy.coldEvents = 2;
  getConfig().consciousness.tidy.coldBytes = 10;
  const transcript = await import('../src/consciousness/transcript.js');
  const archive = await import('../src/consciousness/archive.js');
  const db = await import('../src/consciousness/db.js');
  const now = Date.now();
  for (let i = 0; i < 4; i += 1) {
    transcript.appendEvent({ sessionId: 'sCold', endId: 'desktop', content: `第${i}条`, at: now - 3 * 3600000 });
  }
  const res = archive.archiveSession({ sessionId: 'sCold', sessionKey: 'end:desktop:chat', reason: 'deleted' });
  assert.ok(res.slices >= 2, `expected shards, got ${res.slices}`);
  archive.removeEvents('sCold');
  assert.equal(transcript.isDeadSession('sCold'), true);
  const restored = await archive.restoreSession('sCold');
  assert.equal(restored.ok, true);
  assert.equal(transcript.eventsFor('sCold').length, 4);
  const markers = db.getDb().prepare('SELECT COUNT(*) AS n FROM session_transcript_archives WHERE session_id = ?').get('sCold');
  assert.equal(Number(markers.n), 1, '冷归档保留一条索引行');
});
