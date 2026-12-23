import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('网关 frontmatter：特殊字符按 Obsidian/YAML 规则加引号转义，parseFrontmatter 可原样读回', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const gateway = await import('../src/consciousness/kbGateway.js');
  const registry = await import('../src/consciousness/registry.js');

  const title = '会议: "A #1" 复盘';
  const res = await gateway.writeObject({
    layer: '40-知识',
    name: '引号测试',
    content: '# 正文',
    type: 'note',
    extra: { title, alias: 'a: b', tags: 'a, b', archived: true, messages: 3, needs_review: false },
  });
  const text = fs.readFileSync(path.join(dataDir, 'wiki', res.path), 'utf8');
  assert.match(text, /^title: "会议: \\"A #1\\" 复盘"$/m);
  assert.match(text, /^alias: "a: b"$/m, '含冒号空格的值应加引号');
  assert.match(text, /^tags: a, b$/m, '逗号分隔的普通值保持原样');
  assert.match(text, /^archived: true$/m);
  assert.match(text, /^messages: 3$/m);
  assert.match(text, /^needs_review: false$/m);
  assert.match(text, /^updated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z$/m, 'ISO 时间保持原样（Obsidian 识别为日期）');
  assert.match(text, /^uid: obj_/m, '普通值不加引号');

  const fm = registry.parseFrontmatter(text);
  assert.equal(fm.title, title);
  assert.equal(fm.tags, 'a, b');
  assert.equal(fm.archived, 'true');
  assert.equal(fm.needs_review, 'false');

  const old = registry.parseFrontmatter('---\ntitle: 旧标题\nsources: obj_a,obj_b\n---\n正文');
  assert.equal(old.title, '旧标题');
  assert.equal(old.sources, 'obj_a,obj_b');
});
