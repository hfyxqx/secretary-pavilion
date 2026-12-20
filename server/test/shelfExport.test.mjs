import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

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

function jsonOf(res) {
  return JSON.parse(Buffer.concat(res.chunks).toString('utf8'));
}

test('HTML/文档书架批量导出：返回原格式文件列表（HTML 连带 .md），越界路径忽略', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const kbHtml = await import('../src/kbHtml.js');
  const kbWord = await import('../src/kbWord.js');

  const htmlDir = kbHtml.htmlKnowledgeDir();
  fs.mkdirSync(htmlDir, { recursive: true });
  fs.writeFileSync(path.join(htmlDir, 'E.html'), '<html>e</html>');
  fs.writeFileSync(path.join(htmlDir, 'E.md'), '# e');
  fs.writeFileSync(path.join(htmlDir, 'Other.html'), '<html>other</html>');
  fs.writeFileSync(path.join(dataDir, 'evil.html'), 'evil');

  const htmlOut = await kbHtml.exportHtmlShelfFiles(['40-知识/html书架/E.html', '../../evil.html']);
  assert.ok(htmlOut);
  assert.equal(htmlOut.count, 2);
  const htmlMap = Object.fromEntries(
    htmlOut.files.map((f) => [f.path, Buffer.from(f.dataBase64, 'base64').toString('utf8')]),
  );
  assert.deepEqual(Object.keys(htmlMap).sort(), ['E.html', 'E.md']);
  assert.equal(htmlMap['E.html'], '<html>e</html>');
  assert.equal(htmlMap['E.md'], '# e');

  const wordDir = kbWord.wordShelfDir();
  fs.mkdirSync(wordDir, { recursive: true });
  fs.writeFileSync(path.join(wordDir, 'a.pdf'), '%PDF-1.4 a');
  fs.writeFileSync(path.join(wordDir, 'b.txt'), 'b');
  const wordOut = await kbWord.exportWordShelfFiles(['文本/a.pdf']);
  assert.equal(wordOut.count, 1);
  assert.equal(wordOut.files[0].path, 'a.pdf');
  assert.equal(Buffer.from(wordOut.files[0].dataBase64, 'base64').toString('utf8'), '%PDF-1.4 a');
});

test('技能书架：批量导出原格式 zip 列表、批量推送接口与简介翻译接口', async () => {
  const cfg = await loadTempConfig(dataDir);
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
  const expOut = jsonOf(expRes);
  assert.equal(expOut.ok, true);
  assert.equal(expOut.files.length, 1);
  assert.equal(expOut.files[0].path, 'Demo.zip');
  const zipBuf = Buffer.from(expOut.files[0].dataBase64, 'base64');
  assert.deepEqual(openZipBuffer(zipBuf).entries.map((e) => e.path), ['SKILL.md']);

  const delRes = fakeRes();
  await skillsRoutes(
    fakeReq('POST', { skills: ['Demo', 'Missing'], end: 'phone' }),
    delRes,
    new URL('http://x/v1/admin/skills/deliver-batch'),
  );
  assert.equal(delRes.status, 200);
  const out = jsonOf(delRes);
  assert.equal(out.ok, true);
  assert.equal(out.results.length, 2);
  assert.equal(out.results[0].ok, true);
  assert.equal(out.results[0].status, 'pending');
  assert.equal(out.results[1].ok, false);

  const mock = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '演示技能的中文简介' } }] }));
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  cfg.upstream.apiKey = '';
  try {
    const trRes = fakeRes();
    await skillsRoutes(
      fakeReq('POST', { text: 'Demo skill description', target: 'zh' }),
      trRes,
      new URL('http://x/v1/admin/skills/translate'),
    );
    assert.equal(trRes.status, 200);
    const trOut = jsonOf(trRes);
    assert.equal(trOut.ok, true);
    assert.equal(trOut.text, '演示技能的中文简介');
    assert.equal(mock.calls.length, 1, '翻译应调用默认主 API 一次');
  } finally {
    await mock.close();
  }
});
