import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { useTempData } from './helpers.mjs';

const dataDir = useTempData();

function tempDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sp-${name}-`));
  return dir;
}

test('apply_connection（Hermes）：改写 model 段为本机代理地址与口令，备份旧文件并保留其它配置', async () => {
  const { resolveConfig, callTool } = await import('../../bridge/bridge.mjs');
  const home = tempDir('hermes-home');
  const cfgPath = path.join(home, 'config.yaml');
  const before = [
    '# Hermes config keep me',
    'model:',
    '  provider: "openrouter"',
    '  base_url: "https://openrouter.ai/api/v1"',
    '  default: "old-model"',
    '',
    'mcp_servers:',
    '  sp-bridge:',
    '    command: node',
    '',
  ].join('\n');
  fs.writeFileSync(cfgPath, before, 'utf8');
  const prevHome = process.env.HERMES_HOME;
  process.env.HERMES_HOME = home;
  try {
    const cfg = resolveConfig(
      {
        id: 'hermes',
        token: 'spa_test_token',
        agent: 'hermes',
        tsnetMobile: { enabled: true, localPort: 18789, remoteHost: '100.64.1.2' },
        connection: { adapter: 'hermes' },
      },
      { baseDir: dataDir },
    );
    const res = await callTool(cfg, 'apply_connection', {});
    assert.equal(res.isError, false, JSON.stringify(res));
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.ok, true);
    assert.equal(payload.adapter, 'hermes');
    assert.equal(payload.path, cfgPath);
    assert.equal(payload.baseUrl, 'http://127.0.0.1:18789/v1');
    assert.ok(!res.content[0].text.includes('spa_test_token'), '工具返回不应回显口令');
    assert.ok(payload.backup && fs.existsSync(payload.backup), '应备份旧配置');
    assert.equal(fs.readFileSync(payload.backup, 'utf8'), before, '备份应是原内容');

    const after = fs.readFileSync(cfgPath, 'utf8');
    assert.match(after, /^# Hermes config keep me$/m);
    assert.match(after, /^  provider: "custom"$/m);
    assert.match(after, /^  base_url: "http:\/\/127\.0\.0\.1:18789\/v1"$/m);
    assert.match(after, /^  api_key: "spa_test_token"$/m);
    assert.match(after, /^  default: "old-model"$/m, '保留原模型名');
    assert.match(after, /^mcp_servers:/m);
    assert.match(after, /^  sp-bridge:/m);
    assert.match(after, /^    command: node$/m);
  } finally {
    if (prevHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHome;
  }
});

test('apply_connection（Hermes）：config.yaml 不存在时创建 model 段并可自定义模型名', async () => {
  const { resolveConfig, callTool } = await import('../../bridge/bridge.mjs');
  const home = tempDir('hermes-new');
  const prevHome = process.env.HERMES_HOME;
  process.env.HERMES_HOME = home;
  try {
    const cfg = resolveConfig(
      {
        id: 'hermes',
        token: 'tok_new',
        agent: 'hermes',
        tsnetMobile: { enabled: true, localPort: 18801, remoteHost: '100.64.1.2' },
        connection: { adapter: 'hermes' },
      },
      { baseDir: dataDir },
    );
    const res = await callTool(cfg, 'apply_connection', { model: 'secretary-model' });
    assert.equal(res.isError, false, JSON.stringify(res));
    const payload = JSON.parse(res.content[0].text);
    const after = fs.readFileSync(payload.path, 'utf8');
    assert.match(after, /^model:$/m);
    assert.match(after, /^  provider: "custom"$/m);
    assert.match(after, /^  base_url: "http:\/\/127\.0\.0\.1:18801\/v1"$/m);
    assert.match(after, /^  api_key: "tok_new"$/m);
    assert.match(after, /^  default: "secretary-model"$/m);
    assert.equal(payload.backup, '', '新建文件无需备份');
  } finally {
    if (prevHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHome;
  }
});

test('apply_connection：未启用手机侧助手或未配置适配器时明确报错', async () => {
  const { resolveConfig, callTool } = await import('../../bridge/bridge.mjs');
  const root = tempDir('hermes-noadapter');
  const prevHome = process.env.HERMES_HOME;
  process.env.HERMES_HOME = root;
  try {
    const noHelper = resolveConfig(
      { id: 'hermes', token: 't', agent: 'hermes', connection: { adapter: 'hermes' } },
      { baseDir: dataDir },
    );
    const r1 = await callTool(noHelper, 'apply_connection', {});
    assert.equal(r1.isError, true);
    assert.match(r1.content[0].text, /tsnet|本机|地址|助手/);

    const noAdapter = resolveConfig(
      {
        id: 'operit',
        token: 't',
        agent: 'operit',
        tsnetMobile: { enabled: true, localPort: 18787, remoteHost: '100.64.1.2' },
      },
      { baseDir: dataDir },
    );
    const r2 = await callTool(noAdapter, 'apply_connection', {});
    assert.equal(r2.isError, true);
    assert.match(r2.content[0].text, /适配器|adapter/);
  } finally {
    if (prevHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHome;
  }
});

test('probe_environment：只读探测系统/可写 Hermes 配置，不泄露配置内容', async () => {
  const { resolveConfig, callTool } = await import('../../bridge/bridge.mjs');
  const home = tempDir('probe-home');
  const cfgPath = path.join(home, 'config.yaml');
  fs.writeFileSync(cfgPath, 'model:\n  api_key: "supersecret-never-return"\n', 'utf8');
  const prevHome = process.env.HERMES_HOME;
  process.env.HERMES_HOME = home;
  try {
    const cfg = resolveConfig({ id: 'hermes', token: 't', agent: 'hermes' }, { baseDir: dataDir });
    const res = await callTool(cfg, 'probe_environment', {});
    assert.equal(res.isError, false, JSON.stringify(res));
    const text = res.content[0].text;
    assert.ok(!text.includes('supersecret-never-return'), '探测不得读取/回显配置内容');
    const p = JSON.parse(text);
    assert.equal(p.platformKey, `${process.platform}-${process.arch}`);
    assert.equal(p.agent, 'hermes');
    const hermes = p.configAdapters.find((a) => a.id === 'hermes');
    assert.ok(hermes && hermes.path === cfgPath);
    assert.equal(hermes.exists, true);
    assert.equal(hermes.writable, true);
    assert.equal(p.recommendedAdapter, 'hermes');
    assert.equal(typeof p.android?.isAndroid, 'boolean');

    const nonAgent = resolveConfig({ id: 'operit', token: 't', agent: 'operit' }, { baseDir: dataDir });
    const p2 = JSON.parse((await callTool(nonAgent, 'probe_environment', {})).content[0].text);
    assert.equal(p2.recommendedAdapter, '', '非 Hermes 且无配置时不推荐配置适配器');
    assert.ok(!(p2.configAdapters || []).some((a) => a.id === 'hermes'), '非 Hermes 客户端不探测 Hermes 配置路径');
    assert.deepEqual(p2.configAdapters, [], '无配置适配器时不应列猜测的 Hermes 路径');
  } finally {
    if (prevHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHome;
  }
});

test('resolveConfig：相对 skillsDir/roots/cwd 按配置文件目录解析，未适配客户端默认 ./skills', async () => {
  const { resolveConfig } = await import('../../bridge/bridge.mjs');
  const base = path.join(dataDir, 'bridge-rel');
  const cfg = resolveConfig(
    { id: 'weird', token: 't', agent: 'weird', skillsDir: './skills', roots: ['.'], cwd: '.' },
    { baseDir: base },
  );
  assert.equal(cfg.skillsDir, path.join(base, 'skills'));
  assert.deepEqual(cfg.roots, [base]);
  assert.equal(cfg.cwd, base);
  const fallback = resolveConfig({ id: 'weird2', token: 't', agent: 'weird' }, { baseDir: base });
  assert.equal(fallback.skillsDir, path.join(base, 'skills'), '未适配客户端默认放配置同级的 skills/');
});

test('install_remote_helper：从代理下载助手、落盘、更新并持久化配置', async () => {
  const http = await import('node:http');
  const payload = Buffer.alloc(70 * 1024, 7);
  const src = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(payload);
  });
  await new Promise((r) => src.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${src.address().port}/helper`;
  const base = tempDir('install-helper');
  const configPath = path.join(base, 'config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({ id: 'phone', name: 'Phone', agent: 'hermes', host: '127.0.0.1', port: 8765, token: 'tok', tsnetMobile: { enabled: false }, connection: { adapter: '' } }),
    'utf8',
  );
  const { createBridgeServer } = await import('../../bridge/bridge.mjs');
  const { handleRpc, tsnetMobile, cfg } = createBridgeServer(
    { id: 'phone', name: 'Phone', agent: 'hermes', host: '127.0.0.1', port: 8765, token: 'tok' },
    { baseDir: base, configPath },
  );
  try {
    const res = await handleRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'install_remote_helper',
        arguments: { url, remoteHost: '100.64.1.2', remotePort: 18787, localPort: 18900, hostname: 'sp-phone', adapter: 'hermes' },
      },
    });
    assert.ok(!res.result.isError, JSON.stringify(res));
    const out = JSON.parse(res.result.content[0].text);
    assert.equal(out.ok, true);
    assert.equal(out.binaryBytes, payload.length);
    assert.equal(out.adapter, 'hermes');
    assert.equal(out.localPort, 18900);
    assert.equal(cfg.tsnetMobile.enabled, true);
    assert.equal(cfg.connection.adapter, 'hermes');
    assert.ok(fs.existsSync(cfg.tsnetMobile.binary), '助手二进制应落盘');
    assert.equal(fs.statSync(cfg.tsnetMobile.binary).size, payload.length);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(saved.tsnetMobile.enabled, true);
    assert.equal(saved.tsnetMobile.remoteHost, '100.64.1.2');
    assert.equal(saved.tsnetMobile.localPort, 18900);
    assert.equal(saved.connection.adapter, 'hermes');

    // 仅隧道版（不传 adapter）不应清空已配好的自动改配置适配器
    const res2 = await handleRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'install_remote_helper',
        arguments: { url, remoteHost: '100.64.1.2', remotePort: 18787, localPort: 18900, hostname: 'sp-phone', adapter: '' },
      },
    });
    assert.ok(!res2.result.isError, JSON.stringify(res2));
    const out2 = JSON.parse(res2.result.content[0].text);
    assert.equal(out2.adapter, 'hermes');
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).connection.adapter, 'hermes');
  } finally {
    tsnetMobile.stop();
    await new Promise((r) => src.close(r));
  }
});

test('自定义配置适配器：agent 自备脚本，probe 推荐 custom 且 apply_connection 通过环境变量传参', async () => {
  const { resolveConfig, callTool } = await import('../../bridge/bridge.mjs');
  const dir = tempDir('custom-adapter');
  const outFile = path.join(dir, 'captured.json');
  const script = path.join(dir, 'adapter.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ url: process.env.SP_BASE_URL, key: process.env.SP_API_KEY, model: process.env.SP_MODEL, env: JSON.parse(process.env.SP_CONNECTION_JSON || '{}') }));\n`,
    'utf8',
  );
  const cfg = resolveConfig(
    {
      id: 'dsh-go',
      token: 'spa_custom_secret',
      agent: 'dsh-go',
      tsnetMobile: { enabled: true, localPort: 18888, remoteHost: '100.64.1.2' },
      connection: { adapter: 'custom', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}` },
    },
    { baseDir: dir },
  );
  const probe = JSON.parse((await callTool(cfg, 'probe_environment', {})).content[0].text);
  assert.equal(probe.recommendedAdapter, 'custom');
  const entry = probe.configAdapters.find((a) => a.id === 'custom');
  assert.ok(entry && entry.writable === true);

  const res = await callTool(cfg, 'apply_connection', { model: 'custom-model' });
  assert.equal(res.isError, false, JSON.stringify(res));
  assert.ok(!res.content[0].text.includes('spa_custom_secret'), '返回不回显口令');
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.adapter, 'custom');
  assert.equal(payload.baseUrl, 'http://127.0.0.1:18888/v1');
  assert.equal(payload.keySet, true);
  const written = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(written.url, 'http://127.0.0.1:18888/v1');
  assert.equal(written.key, 'spa_custom_secret');
  assert.equal(written.model, 'custom-model');
  assert.equal(written.env.baseUrl, 'http://127.0.0.1:18888/v1');
});

test('fs_read_attachment：默认拒绝 roots 外绝对路径；allowArbitraryPaths 开启后校验字节数与 sha256', async () => {
  const { resolveConfig, callTool, toolDefs } = await import('../../bridge/bridge.mjs');
  const dir = tempDir('attachments');
  const file = path.join(dir, 'lesson.html');
  const html = '<!doctype html><html><head><title>课</title></head><body>内容</body></html>';
  fs.writeFileSync(file, html, 'utf8');
  const sha = crypto.createHash('sha256').update(Buffer.from(html, 'utf8')).digest('hex');
  const size = Buffer.byteLength(html);
  const baseOverrides = { id: 'weird', token: 't', agent: 'weird', roots: [path.join(dir, 'only-root')] };
  const restricted = resolveConfig(baseOverrides, { baseDir: dataDir });
  assert.equal(
    (await callTool(restricted, 'fs_read_attachment', { path: file, size, sha256: sha.slice(0, 8) })).isError,
    true,
    '未开启 allowArbitraryPaths 时 roots 外的绝对路径应被拒绝',
  );
  const cfg = resolveConfig({ ...baseOverrides, allowArbitraryPaths: true }, { baseDir: dataDir });
  const names = toolDefs(cfg).map((d) => d.name);
  assert.ok(!names.includes('fs_read_attachment'), '隐藏工具不应出现在 tools/list 给模型');

  const ok = await callTool(cfg, 'fs_read_attachment', { path: file, size, sha256: sha.slice(0, 8) });
  assert.equal(ok.isError, false, JSON.stringify(ok));
  const out = JSON.parse(ok.content[0].text);
  assert.equal(out.content, html);
  assert.equal(out.size, size);
  assert.equal(out.sha256, sha);

  assert.equal((await callTool(cfg, 'fs_read_attachment', { path: file, size, sha256: 'deadbeef' })).isError, true);
  assert.equal((await callTool(cfg, 'fs_read_attachment', { path: file, size: 1, sha256: sha.slice(0, 8) })).isError, true);
  assert.equal((await callTool(cfg, 'fs_read_attachment', { path: file, size })).isError, true);
  assert.equal((await callTool(cfg, 'fs_read_attachment', { path: 'lesson.html', size, sha256: sha.slice(0, 8) })).isError, true);
});

test('fs_read_attachment：通过 attachmentPathMap 读取虚拟路径 .html 且必须带 sha256，映射剩余路径不得越界', async () => {
  const { resolveConfig, callTool, toolDefs } = await import('../../bridge/bridge.mjs');
  const dir = tempDir('attach-map');
  const realDir = path.join(dir, 'real-attachments');
  fs.mkdirSync(realDir, { recursive: true });
  const html = '<!doctype html><html><head><title>课程</title></head><body>内容</body></html>';
  fs.writeFileSync(path.join(realDir, 'lesson.html'), html, 'utf8');
  const sha = crypto.createHash('sha256').update(Buffer.from(html, 'utf8')).digest('hex');
  const size = Buffer.byteLength(html);
  const cfg = resolveConfig(
    {
      id: 'any',
      token: 't',
      agent: 'any',
      roots: [path.join(dir, 'only-root')],
      attachmentPathMap: [{ from: '/virtual/attachments/', to: realDir }],
    },
    { baseDir: dataDir },
  );
  assert.ok(!toolDefs(cfg).map((d) => d.name).includes('fs_read_attachment'), '隐藏工具不应出现在 tools/list');
  const virtual = '/virtual/attachments/lesson.html';
  assert.equal((await callTool(cfg, 'fs_read_attachment', { path: virtual, size })).isError, true, '映射路径也必须带 sha256');
  const ok = await callTool(cfg, 'fs_read_attachment', { path: virtual, size, sha256: sha.slice(0, 8) });
  assert.equal(ok.isError, false, JSON.stringify(ok));
  assert.equal(JSON.parse(ok.content[0].text).content, html);
  assert.equal((await callTool(cfg, 'fs_read_attachment', { path: virtual, size: 1, sha256: sha.slice(0, 8) })).isError, true);
  assert.equal(
    (await callTool(cfg, 'fs_read_attachment', { path: '/virtual/attachments/../real-attachments/lesson.html', size, sha256: sha.slice(0, 8) })).isError,
    true,
    '映射剩余路径含 .. 必须拒绝',
  );
  assert.equal(
    (await callTool(cfg, 'fs_read_attachment', { path: '/virtual/attachments/missing.html', size: 10, sha256: sha.slice(0, 8) })).isError,
    true,
  );
});

test('/fs/raw：GET/HEAD/hash 按 attachmentPathMap 解析虚拟路径（大文件流式取回通路）', async () => {
  const { createBridgeServer } = await import('../../bridge/bridge.mjs');
  const dir = tempDir('raw-map');
  const realDir = path.join(dir, 'real-attachments');
  fs.mkdirSync(realDir, { recursive: true });
  const bytes = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(64 * 1024, 9), Buffer.from('\n%%EOF\n')]);
  fs.writeFileSync(path.join(realDir, 'doc.pdf'), bytes);
  const { server, tsnetMobile } = createBridgeServer(
    {
      id: 'pc',
      token: 'tok_raw',
      agent: 'hermes',
      host: '127.0.0.1',
      port: 0,
      roots: [path.join(dir, 'only-root')],
      attachmentPathMap: [{ from: '/virtual/attachments/', to: realDir }],
    },
    { baseDir: dataDir },
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/fs/raw?path=${encodeURIComponent('/virtual/attachments/doc.pdf')}`;
  const headers = { Authorization: 'Bearer tok_raw' };
  try {
    const head = await fetch(url, { method: 'HEAD', headers });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers.get('content-length')), bytes.length);
    assert.equal(head.headers.get('x-fs-part'), '0');

    const get = await fetch(url, { headers });
    assert.equal(get.status, 200);
    assert.equal(Number(get.headers.get('x-total-size')), bytes.length);
    assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);

    const hash = await fetch(`${url}&hash=1`, { headers });
    const j = await hash.json();
    assert.equal(j.ok, true);
    assert.equal(j.bytes, bytes.length);
    const expect = crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(j.sha256, expect);
  } finally {
    tsnetMobile.stop();
    await new Promise((r) => server.close(r));
  }
});
