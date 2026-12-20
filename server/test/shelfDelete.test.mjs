import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('HTML 书架删除：先备份并连带删除同名 .md，拒绝越界路径', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const kbHtml = await import('../src/kbHtml.js');
  const dir = kbHtml.htmlKnowledgeDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Lesson.html'), '<html><body>lesson</body></html>');
  fs.writeFileSync(path.join(dir, 'Lesson.md'), '# lesson');
  fs.writeFileSync(path.join(dataDir, 'evil.html'), 'should stay');

  const out = await kbHtml.deleteHtmlShelfItems(['40-知识/html书架/Lesson.html', '../../evil.html']);
  assert.equal(out.deleted.length, 1);
  assert.equal(out.deleted[0].name, 'Lesson.html');
  assert.ok(out.deleted[0].backup.includes('.backups/'));
  assert.ok(out.deleted[0].mdBackup && out.deleted[0].mdBackup.endsWith('.md'));
  assert.equal(out.failed.length, 1);
  assert.ok(!fs.existsSync(path.join(dir, 'Lesson.html')), '原 HTML 应删除');
  assert.ok(!fs.existsSync(path.join(dir, 'Lesson.md')), '同名 .md 应一起删除');
  assert.ok(fs.existsSync(path.join(dataDir, 'evil.html')), '越界路径不得删除');
  const backupDir = path.join(dir, '.backups');
  const backups = fs.readdirSync(backupDir);
  assert.ok(backups.some((f) => f.startsWith('Lesson-') && f.endsWith('.html')), 'HTML 备份应存在');
  assert.ok(backups.some((f) => f.startsWith('Lesson-') && f.endsWith('.md')), 'Markdown 备份应存在');
});

test('文档书架删除：先备份再删除，拒绝越界/不支持类型', async () => {
  await loadTempConfig(dataDir);
  const kbWord = await import('../src/kbWord.js');
  const dir = kbWord.wordShelfDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '课件.pdf'), '%PDF-1.4 test');
  fs.writeFileSync(path.join(dataDir, 'outside.pdf'), 'keep');

  const out = await kbWord.deleteWordShelfItems(['文本/课件.pdf', '文本/../outside.pdf']);
  assert.equal(out.deleted.length, 1);
  assert.ok(out.deleted[0].backup.startsWith('文本/.backups/'));
  assert.equal(out.failed.length, 1);
  assert.ok(!fs.existsSync(path.join(dir, '课件.pdf')));
  assert.ok(fs.existsSync(path.join(dataDir, 'outside.pdf')), '越界路径不得删除');
  const backups = fs.readdirSync(path.join(dir, '.backups'));
  assert.ok(backups.some((f) => f.startsWith('课件.pdf.')), '文档备份应存在');
});
