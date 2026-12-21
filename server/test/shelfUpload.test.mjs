import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('HTML 书架本地上传：按标题命名入库、同名先备份，非 HTML 拒绝', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const kbHtml = await import('../src/kbHtml.js');
  const dir = kbHtml.htmlKnowledgeDir();
  const html = '<!doctype html><html><head><title>上传课</title></head><body>v1</body></html>';

  const res = await kbHtml.uploadHtmlShelfFiles([
    { filename: 'whatever.html', dataBase64: Buffer.from(html).toString('base64') },
    { filename: 'bad.txt', dataBase64: Buffer.from('x').toString('base64') },
  ]);
  assert.equal(res.saved.length, 1);
  assert.equal(res.failed.length, 1);
  assert.ok(fs.existsSync(path.join(dir, '上传课.html')), '应按 <title> 命名保存');
  assert.equal(fs.readFileSync(path.join(dir, '上传课.html'), 'utf8'), html);

  const res2 = await kbHtml.uploadHtmlShelfFiles([
    { filename: 'other.html', dataBase64: Buffer.from(html.replace('v1', 'v2')).toString('base64') },
  ]);
  assert.equal(res2.saved.length, 1);
  assert.equal(res2.saved[0].replaced, true, '同名上传应覆盖');
  assert.ok(res2.saved[0].backup && res2.saved[0].backup.includes('backups/shelf-old-'), '覆盖前应备份旧版');
  assert.ok(fs.readFileSync(path.join(dir, '上传课.html'), 'utf8').includes('v2'));
});

test('文档书架本地上传：按原文件名入库、同名先备份，不支持类型拒绝', async () => {
  await loadTempConfig(dataDir);
  const kbWord = await import('../src/kbWord.js');
  const dir = kbWord.wordShelfDir();
  const pdf = Buffer.from('%PDF-1.4 v1');

  const res = await kbWord.uploadWordShelfFiles([
    { filename: '讲义.pdf', dataBase64: pdf.toString('base64') },
    { filename: 'bad.exe', dataBase64: Buffer.from('MZ').toString('base64') },
  ]);
  assert.equal(res.saved.length, 1);
  assert.equal(res.failed.length, 1);
  assert.ok(fs.existsSync(path.join(dir, '讲义.pdf')));
  assert.equal(fs.readFileSync(path.join(dir, '讲义.pdf')).toString('utf8'), pdf.toString('utf8'));

  const res2 = await kbWord.uploadWordShelfFiles([
    { filename: '讲义.pdf', dataBase64: Buffer.from('%PDF-1.4 v2').toString('base64') },
  ]);
  assert.equal(res2.saved.length, 1);
  assert.equal(res2.saved[0].replaced, true);
  assert.ok(res2.saved[0].backup && res2.saved[0].backup.includes('backups/shelf-old-'));
  assert.ok(fs.readFileSync(path.join(dir, '讲义.pdf')).toString('utf8').includes('v2'));
});
