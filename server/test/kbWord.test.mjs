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

const DOCX_BYTES = Buffer.concat([Buffer.from('PK\x03\x04', 'binary'), Buffer.from('fake-docx-body-1234567890')]);
const PDF_BYTES = Buffer.from('%PDF-1.4\nfake pdf body\n%%EOF\n', 'utf8');

let cfg;
async function setup() {
  if (cfg) return;
  cfg = await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
}
before(setup);

test('extractWordAttachments：只认纯文档附件、无文字，支持 data URL/base64/纯文本/占位描述', async () => {
  await setup();
  const kb = await import('../src/kbWord.js');
  const a = kb.extractWordAttachments([
    { type: 'file', file: { filename: '课件.docx', file_data: `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${DOCX_BYTES.toString('base64')}` } },
  ]);
  assert.equal(a.length, 1);
  assert.equal(a[0].filename, '课件.docx');
  assert.deepEqual(a[0].buffer, DOCX_BYTES);

  const b = kb.extractWordAttachments([
    { type: 'document', filename: '论文.pdf', source: { type: 'base64', media_type: 'application/pdf', data: PDF_BYTES.toString('base64') } },
  ]);
  assert.equal(b.length, 1);
  assert.deepEqual(b[0].buffer, PDF_BYTES);

  const c = kb.extractWordAttachments([{ type: 'input_file', filename: '笔记.txt', file_data: '第一行\n第二行' }]);
  assert.equal(c.length, 1);
  assert.equal(c[0].buffer.toString('utf8'), '第一行\n第二行');

  // 本机路径占位描述（Operit/DSH Go 形态）
  const desc = `<attachment filename="讲义.docx" path="/sdcard/Download/讲义.docx" size="${DOCX_BYTES.length}" />`;
  const d = kb.extractWordAttachments([{ type: 'text', text: desc }]);
  assert.equal(d.length, 1);
  assert.equal(d[0].filename, '讲义.docx');
  assert.equal(d[0].remotePath, '/sdcard/Download/讲义.docx');
  assert.equal(d[0].size, DOCX_BYTES.length);

  // 不硬限大小：5GB 的占位描述也应识别（走流式通路）
  const huge = kb.extractWordAttachments([
    { type: 'text', text: `<attachment filename="超大.pdf" path="/sdcard/超大.pdf" size="${5 * 1024 ** 3}"></attachment>` },
  ]);
  assert.equal(huge?.length, 1);
  assert.equal(huge[0].size, 5 * 1024 ** 3);

  // 带文字、纯文字、图片、HTML、不支持扩展名 → 都不拦截
  assert.equal(
    kb.extractWordAttachments([
      { type: 'text', text: '看看这个' },
      { type: 'file', file: { filename: 'x.docx', file_data: `data:application/octet-stream;base64,${DOCX_BYTES.toString('base64')}` } },
    ]),
    null,
  );
  assert.equal(kb.extractWordAttachments([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]), null);
  assert.equal(
    kb.extractWordAttachments([{ type: 'file', file: { filename: 'a.html', file_data: 'data:text/html;base64,PGh0bWw+' } }]),
    null,
  );
  assert.equal(
    kb.extractWordAttachments([{ type: 'file', file: { filename: 'a.png', file_data: 'data:image/png;base64,AAAA' } }]),
    null,
  );
});

test('resolveWordAttachments：占位描述经读取器拿到字节并校验大小', async () => {
  await setup();
  const kb = await import('../src/kbWord.js');
  const atts = kb.extractWordAttachments([
    {
      type: 'text',
      text: `<attachment filename="论文.pdf" path="/tmp/论文.pdf" size="${PDF_BYTES.length}"></attachment>`,
    },
  ]);
  assert.equal(atts.length, 1);
  const ok = await kb.resolveWordAttachments(atts, { endId: 'phone', readRemote: async () => PDF_BYTES });
  assert.equal(ok.length, 1);
  assert.deepEqual(ok[0].buffer, PDF_BYTES);
  const bad = await kb.resolveWordAttachments(atts, { endId: 'phone', readRemote: async () => null });
  assert.equal(bad, null);
});

test('storeWordAttachments：存入知识库根目录 文本/，同名覆盖备份到 .backups，可列表', async () => {
  await setup();
  const kb = await import('../src/kbWord.js');
  const s1 = await kb.storeWordAttachments([{ filename: '第一课.docx', buffer: DOCX_BYTES }]);
  assert.equal(s1[0].name, '第一课.docx');
  assert.equal(s1[0].relPath, '文本/第一课.docx');
  assert.equal(s1[0].replaced, false);
  const full = path.join(kb.wordShelfDir(), '第一课.docx');
  assert.deepEqual(fs.readFileSync(full), DOCX_BYTES);

  const v2 = Buffer.concat([DOCX_BYTES, Buffer.from('-v2')]);
  const s2 = await kb.storeWordAttachments([{ filename: '第一课.docx', buffer: v2 }]);
  assert.equal(s2[0].replaced, true);
  assert.match(s2[0].backup, /^backups\/shelf-old-word-/);
  assert.ok(s2[0].recycleName && fs.existsSync(path.join(dataDir, 'backups', s2[0].recycleName, 'manifest.json')), '旧版应进回收站');
  assert.deepEqual(fs.readFileSync(full), v2);
  

  const s3 = await kb.storeWordAttachments([
    { filename: '资料.pdf', buffer: PDF_BYTES },
    { filename: '资料.pdf', buffer: PDF_BYTES },
  ]);
  assert.deepEqual(s3.map((x) => x.name), ['资料.pdf', '资料-2.pdf']);
  assert.equal(kb.formatWordStoredReply(s3), '已收到文件并存入知识库：文本/资料.pdf\n已收到文件并存入知识库：文本/资料-2.pdf');

  const shelf = await kb.listWordShelf();
  assert.ok(shelf.dir.endsWith('文本'));
  assert.ok(shelf.items.some((it) => it.name === '第一课.docx' && it.ext === 'docx'));
  assert.ok(shelf.items.some((it) => it.name === '资料.pdf' && it.path === '文本/资料.pdf'));
  assert.ok(shelf.items.every((it) => path.isAbsolute(it.fullPath) && fs.existsSync(it.fullPath)));
  assert.equal(shelf.items.some((it) => it.path.includes('.backups')), false);
});

test('resolveWordAttachments：优先走 /fs/raw 流式临时文件，store 直接移动落盘', async () => {
  await setup();
  const kb = await import('../src/kbWord.js');
  const atts = kb.extractWordAttachments([
    { type: 'text', text: `<attachment filename="流式课件.docx" path="/tmp/流式课件.docx" size="${DOCX_BYTES.length}"></attachment>` },
  ]);
  let readRemoteCalled = false;
  let streamArgs = null;
  const dir = kb.wordShelfDir();
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.stream-test.tmp');
  fs.writeFileSync(tmp, DOCX_BYTES);
  const resolved = await kb.resolveWordAttachments(atts, {
    endId: 'phone',
    streamRemote: async (args) => {
      streamArgs = args;
      fs.writeFileSync(tmp, DOCX_BYTES);
      return { tempPath: tmp, bytes: DOCX_BYTES.length, head: DOCX_BYTES.subarray(0, 8) };
    },
    readRemote: async () => {
      readRemoteCalled = true;
      return null;
    },
  });
  assert.equal(streamArgs?.destDir, dir);
  assert.equal(streamArgs?.size, DOCX_BYTES.length);
  assert.equal(readRemoteCalled, false);
  assert.equal(resolved.length, 1);
  assert.ok(fs.existsSync(resolved[0].tempPath));
  const saved = await kb.storeWordAttachments(resolved);
  assert.equal(saved[0].relPath, '文本/流式课件.docx');
  assert.equal(fs.existsSync(tmp), false, '临时文件应被移动走');
  assert.deepEqual(fs.readFileSync(path.join(dir, '流式课件.docx')), DOCX_BYTES);
});

test('handleChat：单发 Word/PDF 附件不调上游模型、不入会话，自动回执（流式/非流式）', async () => {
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
    const kb = await import('../src/kbWord.js');

    const body = (stream, filename, b64) => ({
      model: 'mock-model',
      stream,
      messages: [
        {
          role: 'user',
          content: [{ type: 'file', file: { filename, file_data: `data:application/octet-stream;base64,${b64}` } }],
        },
      ],
    });

    // 非流式
    const r1 = fakeRes();
    await handleChat({ method: 'POST', headers: {} }, r1, body(false, '生物课件.docx', DOCX_BYTES.toString('base64')));
    assert.equal(mock.calls.length, 0, '单发文档附件时不得请求上游模型');
    assert.equal(r1.status, 200);
    const j = JSON.parse(r1.body);
    assert.match(j.choices[0].message.content, /^已收到文件并存入知识库：文本\/生物课件\.docx/);
    assert.deepEqual(fs.readFileSync(path.join(kb.wordShelfDir(), '生物课件.docx')), DOCX_BYTES);
    assert.equal((await store.listSessions()).length, 0, '单发文档附件不应创建会话');

    // 流式
    const r2 = fakeRes();
    await handleChat({ method: 'POST', headers: {} }, r2, body(true, '复习提纲.pdf', PDF_BYTES.toString('base64')));
    assert.equal(mock.calls.length, 0);
    assert.match(r2.body, /"content":"已收到文件并存入知识库：文本\/复习提纲\.pdf"/);
    assert.match(r2.body, /"finish_reason":"stop"/);
    assert.ok(r2.body.trim().endsWith('data: [DONE]'));
    assert.deepEqual(fs.readFileSync(path.join(kb.wordShelfDir(), '复习提纲.pdf')), PDF_BYTES);

    // 带文字 + 文档附件：走正常模型流程
    const mixed = body(false, '第三课.docx', DOCX_BYTES.toString('base64'));
    mixed.messages[0].content.unshift({ type: 'text', text: '帮我看看这个文档' });
    const r3 = fakeRes();
    await handleChat({ method: 'POST', headers: {} }, r3, mixed);
    assert.equal(mock.calls.length, 1, '带文字的消息应照常请求模型');
    assert.equal(JSON.parse(r3.body).choices[0].message.content, '模型回复');
    assert.equal(fs.existsSync(path.join(kb.wordShelfDir(), '第三课.docx')), false);
  } finally {
    await mock.close();
  }
});
