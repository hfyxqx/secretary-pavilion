import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

function fakeRes() {
  return {
    status: 0,
    headers: {},
    chunks: [],
    writeHead(s, h) {
      this.status = s;
      this.headers = h || {};
    },
    end(buf) {
      if (buf !== undefined) this.chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)));
    },
    get body() {
      return Buffer.concat(this.chunks);
    },
  };
}


function unzipEntries(buf) {
  const out = new Map();
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const start = off + 30 + nameLen + extraLen;
    const raw = buf.subarray(start, start + compSize);
    out.set(name, method === 8 ? inflateRawSync(raw) : raw);
    off = start + compSize;
  }
  return out;
}

test('桥接安装助手：按已接入端生成教程/提示词/打包 zip，token 稳定且公开下载需 token', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const store = await import('../src/store.js');
  await store.registerEnd('hermes', 'Hermes');

  const setup = await import('../src/mcpSetup.js');
  // 默认情况不受宿主环境影响：模拟未设置 HERMES_HOME 的机器
  const prevHome = process.env.HERMES_HOME;
  const restoreHome = () => {
    if (prevHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHome;
  };
  let guide;
  try {
    delete process.env.HERMES_HOME;
    guide = await setup.buildGuide('hermes');
    assert.equal(guide.ok, true);
    assert.equal(guide.name, 'Hermes');
    assert.equal(guide.agent, 'hermes');
    assert.equal(guide.config.id, 'hermes');
    assert.match(guide.config.token, /^spa_[0-9a-f]+$/, '桥接 token 应与普通连接共用同一个 per-agent 口令');
    assert.equal(guide.config.skillsDir, '~/.hermes/skills');
    assert.deepEqual(guide.config.connection, { adapter: 'hermes', configPath: '' });
    assert.ok(guide.tutorial.length >= 4);
    assert.ok(guide.prompt.includes('bridge.mjs'));
    assert.ok(guide.prompt.includes('sp-bridge.zip'));
    assert.ok(guide.prompt.includes('HERMES_HOME'), 'Hermes 提示词应提醒按 HERMES_HOME 校正技能目录');
    assert.ok(guide.tutorial.some((s) => s.includes('HERMES_HOME')));
    assert.ok(guide.prompt.includes(guide.publicBundleUrl));
    const coreFiles = ['README.txt', 'bridge.mjs', 'config.json'];
    for (const name of coreFiles) assert.ok(guide.files.some((f) => f.path === name), `缺少 ${name}`);
    assert.ok(guide.suggestedUrl.endsWith(':8765/mcp'));

    // token 稳定
    const again = await setup.buildGuide('hermes');
    assert.equal(again.config.token, guide.config.token);

    // HERMES_HOME 存在时，教程/配置直接指向真实的 skills 目录
    process.env.HERMES_HOME = path.join(dataDir, 'hermes-home');
    const withHome = await setup.buildGuide('hermes');
    assert.equal(withHome.config.skillsDir, path.join(dataDir, 'hermes-home', 'skills'));
    assert.ok(withHome.config.roots.includes(path.resolve(dataDir, 'hermes-home')));
  } finally {
    restoreHome();
  }

  // 打包 zip 含三个文件
  const bundle = await setup.buildBundle('hermes');
  assert.equal(bundle.filename, 'sp-bridge-hermes.zip');
  assert.equal(bundle.buffer.subarray(0, 4).toString('hex'), '504b0304');
  for (const name of ['bridge.mjs', 'config.json', 'README.txt']) {
    assert.ok(bundle.buffer.includes(Buffer.from(name)), `zip 缺 ${name}`);
  }

  // 没接入过的端生成失败
  await assert.rejects(() => setup.buildGuide('nobody'), /还没接入/);

  // 公开下载：错 token 403，对 token 200 zip
  const bad = fakeRes();
  await setup.handlePublicBundle({}, bad, new URL(`http://x/v1/mcp-bridge/bundle?end=hermes&token=wrong`));
  assert.equal(bad.status, 403);
  const good = fakeRes();
  await setup.handlePublicBundle(
    {},
    good,
    new URL(`http://x/v1/mcp-bridge/bundle?end=${encodeURIComponent('hermes')}&token=${encodeURIComponent(guide.config.token)}`),
  );
  assert.equal(good.status, 200);
  assert.match(String(good.headers['Content-Type']), /application\/zip/);
  assert.equal(good.body.subarray(0, 4).toString('hex'), '504b0304');

  // 管理端打包
  const adm = fakeRes();
  await setup.handleAdminBundle({}, adm, new URL('http://x/v1/admin/mcp-hands/bundle?endId=hermes'));
  assert.equal(adm.status, 200);
  assert.ok(adm.headers['Content-Disposition'].includes('sp-bridge-hermes.zip'));
});

test('桥接包附带手机侧 tsnet 助手与配置，提示词说明无感连接', async () => {
  await loadTempConfig(dataDir);
  const setup = await import('../src/mcpSetup.js');
  const fakeBin = path.join(dataDir, 'fake-tsnet-mobile');
  fs.writeFileSync(fakeBin, Buffer.from('fake-mobile-tsnet-binary'));
  const prevBin = process.env.SECRETARY_TSNET_MOBILE_BIN;
  const prevRemote = process.env.SECRETARY_TSNET_REMOTE;
  process.env.SECRETARY_TSNET_MOBILE_BIN = fakeBin;
  process.env.SECRETARY_TSNET_REMOTE = '100.64.1.2';
  try {
    const guide = await setup.buildGuide('hermes');
    const tm = guide.config.tsnetMobile;
    assert.equal(tm.enabled, true);
    assert.equal(tm.remoteHost, '100.64.1.2');
    assert.equal(tm.remotePort, 18787);
    assert.equal(tm.localHost, '127.0.0.1');
    assert.equal(tm.localPort, 18787);
    assert.equal(tm.binary, './tsnet-mobile');
    assert.equal(tm.hostname, 'sp-hermes');
    assert.equal(guide.config.connection.adapter, 'hermes');
    assert.ok(guide.files.some((f) => f.path === 'tsnet-mobile'), '应附带手机侧助手二进制');
    assert.ok(guide.prompt.includes('tsnet-mobile'));
    assert.ok(guide.prompt.includes('127.0.0.1:18787'));
    assert.ok(guide.tutorial.some((s) => s.includes('tsnet') || s.includes('Tailscale')));
    const bundle = await setup.buildBundle('hermes');
    const entries = unzipEntries(bundle.buffer);
    assert.ok(entries.has('tsnet-mobile'), 'zip 应包含手机助手文件');
    assert.equal(entries.get('tsnet-mobile').toString('utf8'), 'fake-mobile-tsnet-binary', 'zip 内助手内容应可解压');
    assert.ok(entries.has('bridge.mjs') && entries.has('config.json') && entries.has('README.txt'));

    // 同一台机上再加一个 agent：桥接端口与手机助手本地端口各自独立
    const store = await import('../src/store.js');
    await store.registerEnd('operit', 'Operit');
    const operitGuide = await setup.buildGuide('operit');
    assert.notEqual(operitGuide.config.port, guide.config.port, '每个 agent 的桥接端口应独立');
    assert.notEqual(operitGuide.config.tsnetMobile.localPort, tm.localPort, '每个 agent 的手机助手本地端口应独立');
    assert.equal(operitGuide.config.tsnetMobile.hostname, 'sp-operit');
    assert.ok(operitGuide.prompt.includes(`127.0.0.1:${operitGuide.config.tsnetMobile.localPort}/v1`));

    delete process.env.SECRETARY_TSNET_REMOTE;
    const noRemote = await setup.buildGuide('hermes');
    assert.equal(noRemote.config.tsnetMobile.enabled, false);
    assert.ok(noRemote.prompt.includes('Tailscale'));
  } finally {
    if (prevBin === undefined) delete process.env.SECRETARY_TSNET_MOBILE_BIN;
    else process.env.SECRETARY_TSNET_MOBILE_BIN = prevBin;
    if (prevRemote === undefined) delete process.env.SECRETARY_TSNET_REMOTE;
    else process.env.SECRETARY_TSNET_REMOTE = prevRemote;
  }
});
