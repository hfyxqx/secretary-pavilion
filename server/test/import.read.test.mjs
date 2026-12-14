import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-read-'));

test('路径拒绝：文件名/父目录/realpath 三判定', async () => {
  const { refusalForPath } = await import('../src/consciousness/import/read.js');
  assert.ok(refusalForPath(path.join(dir, '.env.local')));
  assert.ok(refusalForPath(path.join(dir, 'openclaw.json')));
  assert.ok(refusalForPath(path.join(dir, 'my.sqlite')));
  assert.ok(refusalForPath(path.join(dir, 'api_token_notes.md')));
  assert.ok(refusalForPath(path.join(dir, 'credentials', 'x.md')));
  assert.ok(refusalForPath(path.join(dir, 'Sessions', 'a.md')));
  assert.equal(refusalForPath(path.join(dir, 'SOUL.md')), null);

  // 软链绕道：名字干净、指向 credentials/ 也必须拦（建链失败则跳过）
  const credDir = path.join(dir, 'credentials');
  await fs.mkdir(credDir, { recursive: true });
  await fs.writeFile(path.join(credDir, 'x.md'), 'sk-aaaaaaaaaaaaaaaa\n');
  const link = path.join(dir, 'harmless.md');
  try {
    await fs.symlink(path.join(credDir, 'x.md'), link);
    const { readForImport } = await import('../src/consciousness/import/read.js');
    const out = await readForImport(link);
    assert.equal(out.ok, false);
  } catch (e) {
    if (!['EPERM', 'EACCES', 'UNKNOWN'].includes(e.code)) throw e;
  }
});

test('逐行脱敏：密钥词/形状/URL query/PEM 块', async () => {
  const { redactText } = await import('../src/consciousness/import/read.js');
  const src = [
    '正常第一行',
    'api_key: abc123def456',
    'Bearer abcdefghijklmnop',
    'OPENAI_API_KEY=sk-test1234567890abcd',
    '访问 https://mcp.example.com/sse?token=secret123 获取',
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEA...',
    '-----END RSA PRIVATE KEY-----',
    '正常最后一行',
  ].join('\n');
  const out = redactText(src);
  assert.ok(out.text.includes('正常第一行') && out.text.includes('正常最后一行'));
  assert.ok(!out.text.includes('abc123def456'));
  assert.ok(!out.text.includes('sk-test1234567890abcd'));
  assert.ok(!out.text.includes('secret123'));
  assert.ok(out.text.includes('https://mcp.example.com/sse?…'));
  assert.ok(out.text.includes('[line left out: it looked like it held a secret]'));
  assert.ok(out.text.includes('(4 lines left out'));
  assert.equal(out.linesLeftOut, 4);
});

test('readForImport：超 512KB 拒读，正常文件出脱敏文本', async () => {
  const { readForImport, READ_MAX_BYTES } = await import('../src/consciousness/import/read.js');
  const big = path.join(dir, 'big.md');
  await fs.writeFile(big, 'x'.repeat(READ_MAX_BYTES + 1));
  const out1 = await readForImport(big);
  assert.equal(out1.ok, false);

  const okFile = path.join(dir, 'SOUL.md');
  await fs.writeFile(okFile, '我是人格\npassword is hunter2\n');
  const out2 = await readForImport(okFile);
  assert.equal(out2.ok, true);
  assert.ok(out2.text.includes('我是人格'));
  assert.ok(!out2.text.includes('hunter2'));
});
