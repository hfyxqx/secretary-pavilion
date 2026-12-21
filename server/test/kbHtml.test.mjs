import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writableEnded: false,
    headersSent: false,
    writeHead(s, h) {
      this.status = s;
      this.headers = h || {};
      this.headersSent = true;
    },
    setHeader() {},
    write(d) {
      this.body += String(d);
      return true;
    },
    end(d) {
      if (d !== undefined) this.body += String(d);
      this.writableEnded = true;
    },
    on() {},
  };
}

const HTML = '<!DOCTYPE html><html><head><title>细胞呼吸 &amp; 光合作用</title></head><body><h1>动物细胞呼吸</h1></body></html>';
const B64 = Buffer.from(HTML, 'utf8').toString('base64');

let cfg;
async function setup() {
  if (cfg) return;
  cfg = await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
}
before(setup);

test('extractHtmlAttachments：只认纯 .html 附件、无文字', async () => {
  await setup();
  const kb = await import('../src/kbHtml.js');
  const a = kb.extractHtmlAttachments([{ type: 'file', file: { filename: '随便.html', file_data: `data:text/html;base64,${B64}` } }]);
  assert.equal(a.length, 1);
  assert.equal(a[0].html, HTML);
  const b = kb.extractHtmlAttachments([{ type: 'input_file', filename: 'lesson.htm', file_data: B64 }]);
  assert.equal(b[0].html, HTML);
  const c = kb.extractHtmlAttachments([
    { type: 'document', filename: 'doc.html', source: { type: 'base64', media_type: 'text/html', data: B64 } },
  ]);
  assert.equal(c[0].html, HTML);
  // 带文字、纯文字、图片、非 html 文件 → 都不拦截
  assert.equal(
    kb.extractHtmlAttachments([
      { type: 'text', text: '看看这个' },
      { type: 'file', file: { filename: 'x.html', file_data: `data:text/html;base64,${B64}` } },
    ]),
    null,
  );
  assert.equal(kb.extractHtmlAttachments([{ type: 'text', text: HTML }]), null);
  assert.equal(kb.extractHtmlAttachments([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]), null);
  assert.equal(kb.extractHtmlAttachments([{ type: 'file', file: { filename: 'a.txt', file_data: 'hello' } }]), null);
});

test('storeHtmlAttachments：按 <title> 命名、同扩展名同名覆盖旧版进回收站，不同扩展名不算更新', async () => {
  await setup();
  const kb = await import('../src/kbHtml.js');
  const att = [{ filename: 'x.html', html: HTML }];
  const s1 = await kb.storeHtmlAttachments(att);
  assert.equal(s1[0].name, '细胞呼吸 & 光合作用.html');
  assert.equal(s1[0].replaced, false);
  const full = path.join(kb.htmlKnowledgeDir(), '细胞呼吸 & 光合作用.html');
  assert.equal(fs.readFileSync(full, 'utf8'), HTML);

  const v2 = HTML.replace('动物细胞呼吸', '第二轮补充');
  const s2 = await kb.storeHtmlAttachments([{ filename: 'x.html', html: v2 }]);
  assert.equal(s2[0].replaced, true);
  assert.match(s2[0].backup, /^backups\/shelf-old-html-/);
  assert.equal(fs.readFileSync(full, 'utf8'), v2);
  const bkDir = path.join(dataDir, 'backups', s2[0].recycleName);
  assert.equal(fs.existsSync(path.join(bkDir, 'manifest.json')), true, '旧版应进回收站');
  const bkFiles = fs.readdirSync(path.join(bkDir, 'files'));
  assert.equal(fs.readFileSync(path.join(bkDir, 'files', bkFiles[0]), 'utf8'), HTML, '旧版应备份留底');

  const s3 = await kb.storeHtmlAttachments([{ filename: '无标题课程.html', html: '<html><body><p>hi</p></body></html>' }]);
  assert.equal(s3[0].name, '无标题课程.html');
  assert.equal(kb.formatHtmlStoredReply(s3), '已收到文件并存入知识库：40-知识/html书架/无标题课程.html');

  // 不同扩展名不算同一文件/更新：.htm 不覆盖 .html
  const s4 = await kb.storeHtmlAttachments([{ filename: '细胞呼吸 & 光合作用.htm', html: HTML }]);
  assert.equal(s4[0].name, '细胞呼吸 & 光合作用.htm');
  assert.equal(s4[0].replaced, false, '.htm 不应覆盖 .html');
  assert.equal(fs.readFileSync(full, 'utf8'), v2, '原 .html 保持不变');
});

test('handleChat：单发 HTML 附件不调上游模型、不入会话，自动回执（流式/非流式）', async () => {
  await setup();
  const mock = await startMockServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '模型回复' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  try {
    const { handleChat } = await import('../src/loop.js');
    const store = await import('../src/store.js');
    const kb = await import('../src/kbHtml.js');

    const body = (stream, title) => ({
      model: 'mock-model',
      stream,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'file',
              file: {
                filename: 'lesson.html',
                file_data: `data:text/html;base64,${Buffer.from(`<html><head><title>${title}</title></head><body><p>正文</p></body></html>`).toString('base64')}`,
              },
            },
          ],
        },
      ],
    });

    // 非流式
    const r1 = fakeRes();
    await handleChat({ method: 'POST', headers: {} }, r1, body(false, '第一课'));
    assert.equal(mock.calls.length, 0, '单发 HTML 时不得请求上游模型');
    assert.equal(r1.status, 200);
    const j = JSON.parse(r1.body);
    assert.match(j.choices[0].message.content, /^已收到文件并存入知识库：40-知识\/html书架\/第一课\.html/);
    assert.equal(fs.readFileSync(path.join(kb.htmlKnowledgeDir(), '第一课.html'), 'utf8').includes('正文'), true);
    assert.equal((await store.listSessions()).length, 0, '单发 HTML 不应创建会话');

    // 流式
    const r2 = fakeRes();
    await handleChat({ method: 'POST', headers: {} }, r2, body(true, '第二课'));
    assert.equal(mock.calls.length, 0);
    assert.match(r2.body, /"content":"已收到文件并存入知识库：40-知识\/html书架\/第二课\.html"/);
    assert.match(r2.body, /"finish_reason":"stop"/);
    assert.ok(r2.body.trim().endsWith('data: [DONE]'));
    assert.equal(fs.existsSync(path.join(kb.htmlKnowledgeDir(), '第二课.html')), true);

    // 带文字 + HTML 附件：走正常模型流程
    const mixed = body(false, '第三课');
    mixed.messages[0].content.unshift({ type: 'text', text: '帮我看看这个 HTML' });
    const r3 = fakeRes();
    await handleChat({ method: 'POST', headers: {} }, r3, mixed);
    assert.equal(mock.calls.length, 1, '带文字的消息应照常请求模型');
    assert.equal(JSON.parse(r3.body).choices[0].message.content, '模型回复');
    assert.equal(fs.existsSync(path.join(kb.htmlKnowledgeDir(), '第三课.html')), false);
  } finally {
    await mock.close();
  }
});

test('DSH 占位块：只发 HTML 附件占位时能识别并解析出远端路径', async () => {
  const kb = await import('../src/kbHtml.js');
  const ph =
    '[File "Tailscale私密连接原理.html" (100362 bytes, sha256:04a2d046): verbatim read-only copy saved at "/root/.dsh/attachments/v1/files/04/04a2d046b825fd48545bbc2301214598bd3077da9c7c79fd77c99ed210a112fd/Tailscale私密连接原理.html". Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it.]';
  const att = kb.extractHtmlAttachments([{ type: 'text', text: ph }]);
  assert.equal(att?.length, 1);
  assert.equal(att[0].filename, 'Tailscale私密连接原理.html');
  assert.equal(att[0].html, null);
  assert.equal(att[0].size, 100362);
  assert.equal(att[0].sha256Prefix, '04a2d046');
  assert.match(att[0].remotePath, /^\/root\/\.dsh\/attachments\//);

  // 夹带文字或非 html 文件时不拦截
  assert.equal(kb.extractHtmlAttachments([{ type: 'text', text: `看下这个\n${ph}` }]), null);
  assert.equal(kb.extractHtmlAttachments([{ type: 'text', text: ph.replace(/\.html/g, '.txt') }]), null);

  // 解析器：按注入的 reader 读出内容，内容不像 HTML 时失败回退
  const resolved = await kb.resolveHtmlAttachments(att, {
    endId: 'dsh-go',
    readRemote: async () => '<!doctype html><html><head><title>测试</title></head><body>ok</body></html>',
  });
  assert.equal(resolved.length, 1);
  assert.match(resolved[0].html, /<title>测试<\/title>/);
  const bad = await kb.resolveHtmlAttachments(att, { endId: 'dsh-go', readRemote: async () => '' });
  assert.equal(bad, null);
});

test('通用附件占位块：XML/方括号描述按结构识别，不绑定具体客户端', async () => {
  const kb = await import('../src/kbHtml.js');
  // 形态 A：任意 XML 标签 + filename/path/size 属性（虚拟路径也照样识别，读取交给桥接映射）
  const xml =
    '<attachment id="/virt/outputs/2026-12-20/attachments/abc/课程.html" filename="课程.html" type="application/octet-stream" path="/virt/outputs/2026-12-20/attachments/abc/课程.html" size="125162"></attachment>';
  const a = kb.extractHtmlAttachments([{ type: 'text', text: xml }]);
  assert.equal(a?.length, 1);
  assert.equal(a[0].filename, '课程.html');
  assert.equal(a[0].html, null);
  assert.equal(a[0].size, 125162);
  assert.equal(a[0].remotePath, '/virt/outputs/2026-12-20/attachments/abc/课程.html');
  // 形态 B：方括号描述块（含 sha256 前缀）
  const br = '[File "Lesson.html" (2048 bytes, sha256:abcdef12): saved at "/tmp/att/Lesson.html"]';
  const b = kb.extractHtmlAttachments([{ type: 'text', text: br }]);
  assert.equal(b?.length, 1);
  assert.equal(b[0].sha256Prefix, 'abcdef12');
  assert.equal(b[0].remotePath, '/tmp/att/Lesson.html');
  // 夹文字、非 html、大小非法不拦截
  assert.equal(kb.extractHtmlAttachments([{ type: 'text', text: '看图\n' + xml }]), null);
  assert.equal(kb.extractHtmlAttachments([{ type: 'text', text: xml.replace(/\.html/g, '.jpg') }]), null);
  assert.equal(kb.extractHtmlAttachments([{ type: 'text', text: xml.replace('size="125162"', 'size="0"') }]), null);
  // 解析器：用注入 reader 读出内容
  const resolved = await kb.resolveHtmlAttachments(a, {
    endId: 'any-client',
    readRemote: async () => '<!doctype html><html><head><title>课程</title></head><body>ok</body></html>',
  });
  assert.equal(resolved.length, 1);
  assert.match(resolved[0].html, /<title>课程<\/title>/);
});

test('标准讲解 HTML：单发入库时抽出双版本 Markdown 为同名 .md 并自动进入索引', async () => {
  await setup();
  const kb = await import('../src/kbHtml.js');
  const mdPayload = '# 面积\n\n## 白话科普版\n\n### 第 1 块 · 面积是什么\n\n就是铺了多少块。\n\n## 严谨版\n\n### 第 1 块 · 面积是什么\n\n平面有界集合的勒贝格测度。';
  const html = `<!doctype html><html><head><title>面积</title><script type="application/json" id="sp-xl-md">${JSON.stringify({ title: '面积', markdown: mdPayload })}</script></head><body><section class="blk" id="blk-1" data-title="面积是什么"></section></body></html>`;
  const s1 = await kb.storeHtmlAttachments([{ filename: 'x.html', html }]);
  assert.equal(s1[0].name, '面积.html');
  assert.equal(s1[0].mdRelPath, '40-知识/html书架/面积.md');
  const mdFull = path.join(kb.htmlKnowledgeDir(), '面积.md');
  const md1 = fs.readFileSync(mdFull, 'utf8');
  assert.match(md1, /^---\nuid: obj_[0-9a-f]+/);
  assert.match(md1, /source: html-explainer/);
  assert.match(md1, /html: 40-知识\/html书架\/面积\.html/);
  assert.ok(md1.includes('## 白话科普版'));
  assert.ok(md1.includes('## 严谨版'));
  assert.ok(md1.includes('平面有界集合的勒贝格测度'));
  const reply = kb.formatHtmlStoredReply(s1);
  assert.ok(reply.includes('已收到文件并存入知识库：40-知识/html书架/面积.html'));
  assert.ok(reply.includes('已提取 Markdown 并存入知识库：40-知识/html书架/面积.md'));

  // 覆盖时保留原 uid，旧 md 进回收站
  const mdPayload2 = mdPayload.replace('铺了多少块', '铺了多少个面积单位');
  const html2 = html.replace(JSON.stringify({ title: '面积', markdown: mdPayload }), JSON.stringify({ title: '面积', markdown: mdPayload2 }));
  const s2 = await kb.storeHtmlAttachments([{ filename: 'x.html', html: html2 }]);
  assert.equal(s2[0].replaced, true);
  assert.match(s2[0].mdBackup, /^backups\/shelf-old-html-/);
  const md2 = fs.readFileSync(mdFull, 'utf8');
  const uid1 = /^uid:\s*(\S+)/m.exec(md1)[1];
  const uid2 = /^uid:\s*(\S+)/m.exec(md2)[1];
  assert.equal(uid2, uid1, '同名覆盖应保留原 uid');
  assert.ok(md2.includes('铺了多少个面积单位'));
  

  // Markdown 是知识库索引源
  const sources = await import('../src/consciousness/indexSources.js');
  const docs = await sources.collectKbDocs({});
  assert.ok(docs.some((d) => d.path === 'kb:40-知识/html书架/面积.md' && d.source === 'kb'), '抽出的 md 应进入知识索引源');
  const idx = await import('../src/consciousness/indexRebuild.js');
  await idx.rebuildIndex({ reason: 'test-html-md' });
  const db = await import('../src/consciousness/db.js');
  const row = db.getDb().prepare("SELECT path FROM memory_index_sources WHERE path = ?").get('kb:40-知识/html书架/面积.md');
  assert.ok(row, '索引应包含 html 书架抽出的 Markdown');

  // 流式临时文件路径同样能抽出 Markdown
  const tmpDir = path.join(dataDir, 'stream-html');
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmp = path.join(tmpDir, 'streaming.html');
  fs.writeFileSync(tmp, html.replace(/面积/g, '流式面积'));
  const sTemp = await kb.storeHtmlAttachments([{ filename: 'streaming.html', tempPath: tmp }]);
  assert.equal(sTemp[0].mdRelPath, '40-知识/html书架/流式面积.md');
  assert.ok(fs.readFileSync(path.join(kb.htmlKnowledgeDir(), '流式面积.md'), 'utf8').includes('## 严谨版'));
  assert.equal(fs.existsSync(tmp), false, '临时 HTML 应已移动到书架');

  // 没有标准载荷的旧 HTML 不产出 md，回执保持原样
  const old = await kb.storeHtmlAttachments([{ filename: '旧.html', html: '<html><head><title>旧</title></head><body>hi</body></html>' }]);
  assert.equal(old[0].mdRelPath, '');
  assert.equal(kb.formatHtmlStoredReply(old), '已收到文件并存入知识库：40-知识/html书架/旧.html');
});
