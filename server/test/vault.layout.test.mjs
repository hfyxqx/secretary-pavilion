import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('知识库一级目录编号迁移：45-派生→50-派生、50-文献→60-文献、90-系统→70-系统，引用同步', async () => {
  await loadTempConfig(dataDir);
  const vault = path.join(dataDir, 'wiki');
  fs.mkdirSync(path.join(vault, '45-派生', 'Synthesis'), { recursive: true });
  fs.writeFileSync(path.join(vault, '45-派生', 'Synthesis', 'a.md'), '---\nuid: u1\n---\n内容');
  fs.mkdirSync(path.join(vault, '50-文献'), { recursive: true });
  fs.writeFileSync(path.join(vault, '50-文献', 'paper.md'), '# 论文');
  fs.writeFileSync(path.join(vault, '50-文献', 'README.md'), '# 50-文献\n- 关联：90-系统/foo\n');
  fs.mkdirSync(path.join(vault, '90-系统', 'Registry'), { recursive: true });
  fs.writeFileSync(
    path.join(vault, '90-系统', 'Registry', 'objects.jsonl'),
    `${JSON.stringify({ uid: 'u1', path: '45-派生/Synthesis/a.md' })}\n${JSON.stringify({ uid: 'u2', path: '50-文献/paper.md' })}\n`,
  );
  fs.mkdirSync(path.join(vault, '00-规则'), { recursive: true });
  fs.writeFileSync(path.join(vault, '00-规则', '分区规则.md'), '文献放 50-文献；派生放 45-派生；系统在 90-系统。\n');
  fs.mkdirSync(path.join(vault, '.obsidian'), { recursive: true });
  fs.writeFileSync(path.join(vault, '.obsidian', 'app.json'), JSON.stringify({ attachmentFolderPath: '90-系统/Attachments' }));
  fs.mkdirSync(path.join(vault, '40-知识', 'html知识点', '子目录'), { recursive: true });
  fs.writeFileSync(path.join(vault, '40-知识', 'html知识点', '旧课程.html'), '<html><title>旧课程</title></html>');
  fs.writeFileSync(path.join(vault, '40-知识', 'html知识点', '子目录', '嵌套.html'), '<h1>嵌套</h1>');

  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  assert.equal(fs.existsSync(path.join(vault, '45-派生')), false);
  assert.equal(fs.existsSync(path.join(vault, '50-文献')), false);
  assert.equal(fs.existsSync(path.join(vault, '90-系统')), false);
  assert.ok(fs.existsSync(path.join(vault, '50-派生', 'Synthesis', 'a.md')));
  assert.ok(fs.existsSync(path.join(vault, '60-文献', 'paper.md')));
  assert.ok(fs.existsSync(path.join(vault, '70-系统', 'Registry', 'objects.jsonl')));

  // HTML 书架目录更名迁移：旧目录整体搬到 html书架，文件原样保留
  assert.equal(fs.existsSync(path.join(vault, '40-知识', 'html知识点')), false);
  assert.ok(fs.existsSync(path.join(vault, '40-知识', 'html书架', '旧课程.html')));
  assert.ok(fs.existsSync(path.join(vault, '40-知识', 'html书架', '子目录', '嵌套.html')));

  const objs = fs
    .readFileSync(path.join(vault, '70-系统', 'Registry', 'objects.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.deepEqual(objs.map((o) => o.path), ['50-派生/Synthesis/a.md', '60-文献/paper.md']);
  const rule = fs.readFileSync(path.join(vault, '00-规则', '分区规则.md'), 'utf8');
  assert.match(rule, /60-文献/);
  assert.match(rule, /50-派生/);
  assert.match(rule, /70-系统/);
  assert.ok(!/45-派生|50-文献|90-系统/.test(rule), rule);
  assert.match(fs.readFileSync(path.join(vault, '60-文献', 'README.md'), 'utf8'), /70-系统\/foo/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(vault, '.obsidian', 'app.json'), 'utf8')).attachmentFolderPath, '70-系统/Attachments');

  // 新增子目录与默认规则
  for (const rel of ['10-素材/技能书架', '40-知识/智能体学习', '40-知识/html书架', '文本', '50-派生/Synthesis', '50-派生/Memory', '30-背景/Inbox']) {
    assert.ok(fs.statSync(path.join(vault, rel)).isDirectory(), `缺少目录 ${rel}`);
  }
  const readme40 = fs.readFileSync(path.join(vault, '40-知识', 'README.md'), 'utf8');
  assert.match(readme40, /智能体学习/);
  assert.match(readme40, /html书架/);

  // 幂等
  await ensureSkeleton();
  assert.ok(fs.existsSync(path.join(vault, '50-派生', 'Synthesis', 'a.md')));
});
