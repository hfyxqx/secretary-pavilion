import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('知识库浏览：返回子文件夹与全部文件（含非 md），支持逐级打开并拦截越界', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const vault = await import('../src/consciousness/vault.js');
  const root = path.join(dataDir, 'wiki');

  fs.mkdirSync(path.join(root, '40-知识', 'html知识点', '子目录'), { recursive: true });
  fs.writeFileSync(path.join(root, '40-知识', '知识点.md'), '# 知识点');
  fs.writeFileSync(path.join(root, '40-知识', 'html知识点', '课程.html'), '<html><title>课程</title></html>');
  fs.writeFileSync(path.join(root, '40-知识', 'html知识点', '子目录', '嵌套.html'), '<h1>嵌套</h1>');
  fs.writeFileSync(path.join(root, '40-知识', 'html知识点', '.hidden.html'), '<h1>隐藏</h1>');

  const top = await vault.kbList('40-知识');
  assert.ok(top);
  const dirNames = top.dirs.map((d) => d.name);
  assert.ok(dirNames.includes('html知识点'));
  assert.ok(dirNames.includes('智能体学习'));
  const htmlDir = top.dirs.find((d) => d.name === 'html知识点');
  assert.equal(htmlDir.fileCount, 2, '隐藏文件不计入统计');
  assert.ok(top.files.some((f) => f.name === '知识点.md' && f.markdown === true));

  const sub = await vault.kbList('40-知识', '40-知识/html知识点');
  assert.equal(sub.dir, '40-知识/html知识点');
  assert.deepEqual(sub.files.map((f) => [f.name, f.markdown]), [['课程.html', false]]);
  assert.ok(sub.dirs.some((d) => d.name === '子目录' && d.fileCount === 1));

  assert.equal(await vault.kbList('40-知识', '40-知识/../00-规则'), null);
  assert.equal(await vault.kbList('40-知识', '00-规则'), null);
  assert.equal(await vault.kbList('不存在'), null);

  const kbHtml = await import('../src/kbHtml.js');
  const shelf = await kbHtml.listHtmlKnowledge();
  assert.equal(shelf.items.length, 2);
  assert.ok(shelf.items.every((it) => path.isAbsolute(it.fullPath) && fs.existsSync(it.fullPath)));
  assert.ok(shelf.items.some((it) => it.title === '课程' && it.path === '40-知识/html知识点/课程.html'));
  assert.ok(shelf.items.some((it) => it.path === '40-知识/html知识点/子目录/嵌套.html'));
});
