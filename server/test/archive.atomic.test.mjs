import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

async function setup({ coldEvents = 2, coldBytes = 10 } = {}) {
  await loadTempConfig(dataDir);
  const { getConfig } = await import('../src/config.js');
  const cfg = getConfig();
  cfg.consciousness.tidy = {
    deleteBelowTokens: 100,
    deleteIdleHours: 2,
    archiveMidIdleHours: 6,
    archiveHighIdleHours: 24,
    highTokens: 1000,
    protectEnds: ['main'],
    protectedSessionKeys: [],
    coldEvents,
    coldBytes,
  };
  cfg.consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
}

async function seedEvents(sessionId, n) {
  const transcript = await import('../src/consciousness/transcript.js');
  const now = Date.now();
  for (let i = 0; i < n; i += 1) {
    transcript.appendEvent({ sessionId, endId: 'desktop', content: `第${i}条`, at: now - 3600000 });
  }
}

test('冷分片会话在 listArchives 中只出现一条（不重复）', async () => {
  await setup();
  const archive = await import('../src/consciousness/archive.js');
  await seedEvents('sColdList', 4);
  const res = archive.archiveSession({ sessionId: 'sColdList', sessionKey: 'session:sColdList', reason: 'deleted' });
  assert.ok(res.ok);
  assert.ok(res.slices >= 2, `expected shards, got ${res.slices}`);

  const items = archive.listArchives({ limit: 50 }).filter((x) => x.sessionId === 'sColdList');
  assert.equal(items.length, 1, `冷分片会话应只有一条归档记录，实际 ${items.length} 条`);
  assert.equal(items[0].cold, true);
});

test('归档写入失败时回滚：旧冷分片原样保留', async () => {
  await setup();
  const archive = await import('../src/consciousness/archive.js');
  const db = await import('../src/consciousness/db.js');
  await seedEvents('sColdTx', 4);

  const first = archive.archiveSession({ sessionId: 'sColdTx', sessionKey: 'session:sColdTx', reason: 'deleted' });
  assert.ok(first.ok);
  assert.ok(first.slices >= 2);
  const h = db.getDb();
  const before = h
    .prepare('SELECT generation, archive_sha256 AS sha FROM session_transcript_cold_archives WHERE session_id = ? ORDER BY generation')
    .all('sColdTx');
  assert.ok(before.length >= 2);

  h.exec("CREATE TRIGGER t_force_abort BEFORE INSERT ON session_transcript_cold_archives BEGIN SELECT RAISE(ABORT, 'forced'); END;");
  let threw = false;
  try {
    archive.archiveSession({ sessionId: 'sColdTx', sessionKey: 'session:sColdTx', reason: 'deleted' });
  } catch (e) {
    threw = true;
    assert.match(String(e.message), /forced/);
  } finally {
    h.exec('DROP TRIGGER IF EXISTS t_force_abort');
  }
  assert.equal(threw, true, '强制中止应抛出');

  const after = h
    .prepare('SELECT generation, archive_sha256 AS sha FROM session_transcript_cold_archives WHERE session_id = ? ORDER BY generation')
    .all('sColdTx');
  assert.deepEqual(after, before, '归档失败后旧冷分片必须原样保留（事务回滚）');
});
