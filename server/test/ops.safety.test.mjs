import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('运维安全：备份保留生效、路径标识清洗、同毫秒事件不丢', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.consciousness.backup = { everyDays: 3, keep: 1 };
  cfg.consciousness.knowledge.themesPerRun = 0;
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  // 1) 备份保留：keep=1 时连续两次备份只能留 1 份
  const backup = await import('../src/consciousness/backup.js');
  const b1 = await backup.backupNow({ reason: 't1' });
  const b2 = await backup.backupNow({ reason: 't2' });
  assert.equal(b1.ok, true);
  assert.equal(b2.ok, true);
  const backupsRoot = path.join(dataDir, 'backups');
  const kept = fs.readdirSync(backupsRoot).filter((d) => /^\d{4}-\d{2}-\d{2}[-T]/.test(d));
  assert.equal(kept.length, 1, `保留策略应只留 1 份，实际 ${kept.length}: ${kept.join(',')}`);
  assert.ok(b2.removedBackups.length >= 1, '第二次备份应删除旧备份');

  // 2) 路径标识清洗：端标识 / 日期不得越界
  const prompt = await import('../src/prompt.js');
  await prompt.writeKeep('../escape-target', 'secret');
  const promptsDir = path.join(dataDir, 'prompts');
  assert.ok(fs.existsSync(promptsDir));
  assert.ok(!fs.existsSync(path.join(dataDir, 'escape-target.md')), '不得写出 prompts 目录');
  const notes = await import('../src/memory/notes.js');
  assert.equal(await notes.readNote('../../../../etc/passwd'), '');

  const health = await import('../src/consciousness/health.js');
  const report = await health.healthReport({ date: '../../evil' });
  assert.match(String(report.path), /^90-系统\/Health\/\d{4}-\d{2}-\d{2}\.md$/);
  assert.ok(!fs.existsSync(path.join(dataDir, 'wiki', 'evil.md')));
  assert.ok(!fs.existsSync(path.join(dataDir, 'evil.md')));

  // 3) 身份/笔记目录跟随 consciousness.root
  const customRoot = path.join(dataDir, 'custom-root');
  cfg.consciousness.root = customRoot;
  await ensureSkeleton();
  await notes.appendNote('自定义根测试', { date: '2026-11-11' });
  assert.ok(fs.existsSync(path.join(customRoot, 'memory', '2026-11-11.md')), '笔记应写入自定义 root');
  const identity = await import('../src/identity.js');
  await identity.ensureIdentity();
  assert.ok(fs.existsSync(path.join(customRoot, 'SOUL.md')), '核心文档应写入自定义 root');

  // 4) 事件游标：同一毫秒的后续事件不得被跳过
  const eventsMod = await import('../src/consciousness/events.js');
  const eventsDir = path.join(dataDir, 'wiki', '90-系统', 'Events');
  fs.mkdirSync(eventsDir, { recursive: true });
  const today = (await import('../src/util.js')).todayStr();
  const file = path.join(eventsDir, `${today}.jsonl`);
  const ts = Date.now();
  fs.writeFileSync(file, `${JSON.stringify({ ts, uid: 'u1', action: 'write', path: 'a' })}\n`);
  const seen = [];
  const r1 = await eventsMod.consumeEvents({ handler: async (e) => seen.push(e.uid) });
  assert.equal(r1.processed, 1);
  assert.deepEqual(seen, ['u1']);
  // 同毫秒追加第二条
  fs.appendFileSync(file, `${JSON.stringify({ ts, uid: 'u2', action: 'write', path: 'b' })}\n`);
  const r2 = await eventsMod.consumeEvents({ handler: async (e) => seen.push(e.uid) });
  assert.equal(r2.processed, 1, '同毫秒新事件必须被消费');
  assert.deepEqual(seen, ['u1', 'u2']);
  const r3 = await eventsMod.consumeEvents({ handler: async (e) => seen.push(e.uid) });
  assert.equal(r3.processed, 0);
});
