import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('ensureIdentity：旧 IDENTITY.md 内容并入 SOUL.md 并归档，占位文件直接清理', async () => {
  const cfg = await loadTempConfig(dataDir);
  const identity = await import('../src/identity.js');
  const root = cfg.consciousness.root;
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, 'SOUL.md'), '# 人格\n\n我是小墨。\n');
  await fs.writeFile(path.join(root, 'IDENTITY.md'), '# 身份\n\n- Name: 小墨\n');

  await identity.ensureIdentity();
  const soul = await identity.readDoc('SOUL.md');
  assert.match(soul, /我是小墨/);
  assert.match(soul, /Name: 小墨/);
  const archived = path.join(root, 'archive', 'IDENTITY.md');
  assert.equal(await fs.readFile(archived, 'utf8'), '# 身份\n\n- Name: 小墨\n');
  assert.equal(await fs.stat(path.join(root, 'IDENTITY.md')).catch(() => null), null);
  assert.ok(!identity.CORE_FILES.includes('IDENTITY.md'));
  assert.equal(identity.isCoreFile('IDENTITY.md'), false);

  // 幂等：再跑一遍不重复合并
  await identity.ensureIdentity();
  assert.equal(await identity.readDoc('SOUL.md'), soul);

  // 占位 IDENTITY 直接删除，不归档
  await fs.rm(archived, { force: true });
  await fs.writeFile(path.join(root, 'IDENTITY.md'), '# 身份\n\n（空。由秘书阁在运行时整理。）\n');
  await identity.ensureIdentity();
  assert.equal(await fs.stat(path.join(root, 'IDENTITY.md')).catch(() => null), null);
  assert.equal(await fs.stat(path.join(root, 'archive', 'IDENTITY.md')).catch(() => null), null);
});
