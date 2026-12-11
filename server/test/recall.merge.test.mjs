import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('P3：召回合并且索引命中优先于笔记字面重复（量纲归一）', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  const transcript = await import('../src/consciousness/transcript.js');
  transcript.appendEvent({ sessionId: 'm1', endId: 'desktop', type: 'user', content: '配下载器用 Motrix 比较稳，本地部署也一样' });
  const notes = await import('../src/memory/notes.js');
  await notes.appendNote('Motrix Motrix Motrix Motrix Motrix Motrix Motrix Motrix 字面重复行', { date: '2026-12-11' });

  const idx = await import('../src/consciousness/index.js');
  await idx.rebuildIndex({ force: true });

  const builtin = await import('../src/engines/builtin.js');
  const hits = await builtin.recall('Motrix', 5);
  assert.ok(hits.length >= 1);
  assert.ok(
    String(hits[0].source || '') === 'sessions' || String(hits[0].date || '').startsWith('session/'),
    `索引命中应排第一，实际第一: ${JSON.stringify(hits[0])}`,
  );
  assert.ok(hits.some((h) => String(h.date || '').startsWith('2026-12-')), '笔记命中仍应保留');
});
