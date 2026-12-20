import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

function fakeRes() {
  return {
    status: 0,
    headers: {},
    chunks: [],
    headersSent: false,
    writableEnded: false,
    writeHead(s, h) {
      this.status = s;
      this.headers = h || {};
      this.headersSent = true;
    },
    setHeader() {},
    write(d) {
      this.chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d)));
      return true;
    },
    end(d) {
      if (d !== undefined) this.chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d)));
      this.writableEnded = true;
    },
    on() {},
  };
}

function fakeReq(method, body) {
  const st = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  st.method = method;
  st.headers = { 'content-type': 'application/json' };
  return st;
}

test('HTML/文档书架批量导出：zip 内含所选文件（HTML 连带 .md），越界路径忽略', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const kbHtml = await import('../src/kbHtml.js');
  const kbWord = await import('../src/kbWord.js');
  const { openZipBuffer } = await import('../src/skills/zip.js');

  const htmlDir = kbHtml.htmlKnowledgeDir();
  fs.mkdirSync(htmlDir, { recursive: true });
  fs.writeFileSync(path.join(htmlDir, 'E.html'), '<html>e</html>');
  fs.writeFileSync(path.join(htmlDir, 'E.md'), '# e');
  fs.writeFileSync(path.join(htmlDir, 'Other.html'), '<html>other</html>');
  fs.writeFileSync(path.join(dataDir, 'evil.html'), 'evil');
  const htmlZip = await kbHtml.exportHtmlShelfZip(['40-知识/html书架/E.html', '../../evil.html']);
  assert.ok(htmlZip && htmlZip.buffer.subarray(0, 4).toString('hex') === '504b0304');
  const htmlNames = openZipBuffer(htmlZip.buffer).entries.map((e) => e.path).sort();
  assert.deepEqual(htmlNames, ['E.html', 'E.md']);
  assert.ok(htmlZip.filename.startsWith('html-shelf-'));

  const wordDir = kbWord.wordShelfDir();
  fs.mkdirSync(wordDir, { recursive: true });
  fs.writeFileSync(path.join(wordDir, 'a.pdf'), '%PDF-1.4 a');
  fs.writeFileSync(path.join(wordDir, 'b.txt'), 'b');
  const wordZip = await kbWord.exportWordShelfZip(['文本/a.pdf']);
  assert.deepEqual(openZipBuffer(wordZip.buffer).entries.map((e) => e.path), ['a.pdf']);
  assert.ok(wordZip.filename.startsWith('doc-shelf-'));
});

test('技能书架：批量导出 zip 与批量推送接口', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const store = await import('../src/store.js');
  await store.registerEnd('phone', 'Phone');
  const shelf = await import('../src/skills/shelf.js');
  const { buildZip, openZipBuffer } = await import('../src/skills/zip.js');
  fs.mkdirSync(shelf.shelfRoot(), { recursive: true });
  fs.writeFileSync(
    path.join(shelf.shelfRoot(), 'Demo.zip'),
    buildZip([{ name: 'SKILL.md', data: '---\nname: Demo\n---\n# Demo' }]),
  );
  const { skillsRoutes } = await import('../src/routes/skills.js');

  const expRes = fakeRes();
  await skillsRoutes(fakeReq('POST', { names: ['Demo'] }), expRes, new URL('http://x/v1/admin/skills/export'));
  assert.equal(expRes.status, 200);
  assert.match(String(expRes.headers['Content-Type']), /application\/zip/);
  assert.ok(expRes.headers['Content-Disposition'].includes('skill-shelf-'));
  const names = openZipBuffer(Buffer.concat(expRes.chunks)).entries.map((e) => e.path);
  assert.deepEqual(names, ['Demo.zip']);

  const delRes = fakeRes();
  await skillsRoutes(
    fakeReq('POST', { skills: ['Demo', 'Missing'], end: 'phone' }),
    delRes,
    new URL('http://x/v1/admin/skills/deliver-batch'),
  );
  assert.equal(delRes.status, 200);
  const out = JSON.parse(Buffer.concat(delRes.chunks).toString('utf8'));
  assert.equal(out.ok, true);
  assert.equal(out.results.length, 2);
  assert.equal(out.results[0].ok, true);
  assert.equal(out.results[0].status, 'pending');
  assert.equal(out.results[1].ok, false);
});
