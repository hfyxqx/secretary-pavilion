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

test('桥接安装助手：按已接入端生成通用教程/提示词/打包 zip，不含客户端专属适配，token 稳定且公开下载用一次性短码', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const store = await import('../src/store.js');
  await store.registerEnd('hermes', 'Hermes');

  const setup = await import('../src/mcpSetup.js');
  const guide = await setup.buildGuide('hermes');
  assert.equal(guide.ok, true);
  assert.equal(guide.name, 'Hermes');
  assert.equal(guide.agent, 'hermes');
  assert.equal(guide.config.id, 'hermes');
  assert.match(guide.config.token, /^spa_[0-9a-f]+$/, '桥接 token 应与普通连接共用同一个 per-agent 口令');
  assert.equal(guide.config.skillsDir, './skills', '默认目录对所有客户端一致，不写死专属路径');
  assert.deepEqual(guide.config.roots, ['.']);
  assert.equal(guide.config.cwd, '.');
  assert.deepEqual(guide.config.connection, { adapter: '', configPath: '', command: '' }, '第一波不带自动改配置适配器（第二波选型再带）');
  assert.equal(guide.wave, 'mcp');
  assert.equal(guide.config.tsnetMobile.enabled, false, '第一波不带远程助手');
  assert.ok(guide.tutorial.length >= 4);
  assert.ok(guide.prompt.includes('bridge.mjs'));
  assert.ok(guide.prompt.includes('sp-bridge.zip'));
  assert.ok(guide.tutorial.some((s) => s.includes('安装位置由 agent 按当前环境自行决定')));
  assert.ok(guide.prompt.includes('SP_BASE_URL') && guide.prompt.includes('adapter\":\"custom'), '第一波提示词应带自适配契约');
  assert.ok(!/你是运行在/.test(guide.prompt), '提示词不应假定 agent 是客户端内置人格（只接代理时是秘书阁智能体）');
  assert.ok(guide.prompt.includes('当前客户端：Hermes'));
  assert.ok(!/用户|请/.test(guide.prompt), '提示词是用户本人直接粘给对话的，不应出现「用户」「请」');
  // 不对具体客户端做专属适配：教程/提示词/默认值里都不出现某个客户端的配置格式或固定路径
  const guideText = [guide.prompt, guide.tutorial.join('\n'), guide.config.skillsDir, ...guide.config.roots].join('\n');
  assert.ok(!/HERMES_HOME|\.hermes|sdcard|Operit|config\.yaml|mcp_servers/i.test(guideText), '引导与提示词不得包含客户端专属适配信息');
  assert.ok(guide.tutorial.some((s) => s.includes('第二波')));
  assert.ok(guide.prompt.includes(guide.publicBundleUrl));
  assert.ok(guide.prompt.startsWith('[SP-BRIDGE-SETUP]'), '安装提示词应以桥接安装标记开头，代理据此直连模型');
  const coreFiles = ['README.txt', 'bridge.mjs', 'config.json'];
  for (const name of coreFiles) assert.ok(guide.files.some((f) => f.path === name), `缺少 ${name}`);
  assert.ok(guide.suggestedUrl.endsWith(':8765/mcp'));

  // token 稳定
  const again = await setup.buildGuide('hermes');
  assert.equal(again.config.token, guide.config.token);

  // 打包 zip 含三个文件
  const bundle = await setup.buildBundle('hermes');
  assert.equal(bundle.filename, 'sp-bridge-hermes.zip');
  assert.equal(bundle.buffer.subarray(0, 4).toString('hex'), '504b0304');
  for (const name of ['bridge.mjs', 'config.json', 'README.txt']) {
    assert.ok(bundle.buffer.includes(Buffer.from(name)), `zip 缺 ${name}`);
  }

  // 没接入过的端生成失败
  await assert.rejects(() => setup.buildGuide('nobody'), /还没接入/);

  // 公开下载：改为一次性短码；错码 403，对码 200 zip，同一码不能复用
  const bad = fakeRes();
  await setup.handlePublicBundle({}, bad, new URL('http://x/v1/mcp-bridge/bundle?code=wrong'));
  assert.equal(bad.status, 403);
  const bundleCode = setup.issueDownloadCode({ endId: 'hermes', wave: 'bundle' });
  const good = fakeRes();
  await setup.handlePublicBundle({}, good, new URL(`http://x/v1/mcp-bridge/bundle?code=${encodeURIComponent(bundleCode)}`));
  assert.equal(good.status, 200);
  assert.match(String(good.headers['Content-Type']), /application\/zip/);
  assert.equal(good.body.subarray(0, 4).toString('hex'), '504b0304');
  const reuse = fakeRes();
  await setup.handlePublicBundle({}, reuse, new URL(`http://x/v1/mcp-bridge/bundle?code=${encodeURIComponent(bundleCode)}`));
  assert.equal(reuse.status, 403, '一次性短码用过即失效');

  // 管理端打包
  const adm = fakeRes();
  await setup.handleAdminBundle({}, adm, new URL('http://x/v1/admin/mcp-hands/bundle?endId=hermes'));
  assert.equal(adm.status, 200);
  assert.ok(adm.headers['Content-Disposition'].includes('sp-bridge-hermes.zip'));
});

test('两波拆分：第一波只带 MCP，第二波助手包按平台/带不带配置可选，并支持公开下载助手', async () => {
  await loadTempConfig(dataDir);
  const setup = await import('../src/mcpSetup.js');
  const fakeBin = path.join(dataDir, 'fake-tsnet-mobile');
  fs.writeFileSync(fakeBin, Buffer.from('fake-mobile-tsnet-binary'));
  const prevBin = process.env.SECRETARY_TSNET_MOBILE_BIN;
  const prevRemote = process.env.SECRETARY_TSNET_REMOTE;
  process.env.SECRETARY_TSNET_MOBILE_BIN = fakeBin;
  process.env.SECRETARY_TSNET_REMOTE = '100.64.1.2';
  try {
    // 第一波：不带助手、不带配置适配器
    const wave1 = await setup.buildGuide('hermes');
    assert.equal(wave1.wave, 'mcp');
    assert.equal(wave1.config.tsnetMobile.enabled, false);
    assert.equal(wave1.config.connection.adapter, '');
    assert.ok(!wave1.files.some((f) => f.path === 'tsnet-mobile'), '第一波不应带助手二进制');
    const b1 = unzipEntries((await setup.buildBundle('hermes')).buffer);
    assert.ok(!b1.has('tsnet-mobile'), '第一波 zip 不含 tsnet-mobile');

    // 第二波（带自动改配置）：按平台选助手 + connection.adapter
    const helper = await setup.buildHelperBundle('hermes', { platform: 'linux-arm64', writeConfig: true, adapter: 'hermes' });
    const tm = helper.guide.config.tsnetMobile;
    assert.equal(helper.guide.wave, 'helper');
    assert.equal(tm.enabled, true);
    assert.equal(tm.remoteHost, '100.64.1.2');
    assert.equal(tm.remotePort, 18787);
    assert.equal(tm.localHost, '127.0.0.1');
    assert.equal(tm.localPort, 18787);
    assert.equal(tm.binary, './tsnet-mobile');
    assert.equal(tm.hostname, 'sp-hermes');
    assert.equal(helper.guide.config.connection.adapter, 'hermes');
    assert.equal(helper.guide.writeConfig, true);
    assert.equal(helper.guide.platform, 'linux-arm64');
    assert.ok(helper.guide.files.some((f) => f.path === 'tsnet-mobile'), '第二波应附带对应平台助手');
    assert.match(helper.guide.prompt, /带自动改配置/);
    assert.ok(helper.guide.prompt.includes('127.0.0.1:18787'));
    assert.ok(!/你是运行在/.test(helper.guide.prompt), '第二波提示词同样用通用表述');
    assert.ok(!/用户|请/.test(helper.guide.prompt), '第二波提示词也不应出现「用户」「请」');
    assert.ok(helper.guide.tutorial.some((s) => s.includes('Tailscale')));
    assert.ok(helper.guide.tutorial.some((s) => s.includes('自动改配置')));
    const entries = unzipEntries(helper.buffer);
    assert.equal(entries.get('tsnet-mobile').toString('utf8'), 'fake-mobile-tsnet-binary');
    assert.ok(entries.has('bridge.mjs') && entries.has('config.json') && entries.has('README.txt'));

    // 第二波（仅隧道，不带自动改配置）
    const tunnel = await setup.buildGuide('hermes', { wave: 'helper', platform: 'linux-arm64', writeConfig: false });
    assert.equal(tunnel.config.tsnetMobile.enabled, true);
    assert.equal(tunnel.config.connection.adapter, '');
    assert.equal(tunnel.writeConfig, false);
    assert.match(tunnel.bundleFilename, /-tunnel\.zip$/);
    assert.ok(tunnel.tutorial.some((s) => s.includes('仅隧道')));

    // 同一台机上再加一个 agent：桥接端口与手机助手本地端口各自独立
    const store = await import('../src/store.js');
    await store.registerEnd('operit', 'Operit');
    const operitGuide = await setup.buildGuide('operit');
    assert.notEqual(operitGuide.config.port, wave1.config.port, '每个 agent 的桥接端口应独立');
    assert.notEqual(operitGuide.config.tsnetMobile.localPort, tm.localPort, '每个 agent 的手机助手本地端口应独立');
    assert.equal(operitGuide.config.tsnetMobile.hostname, 'sp-operit');
    assert.ok(!/你是运行在/.test(operitGuide.prompt), 'Operit 第一波提示词也不应限定身份');
    assert.ok(operitGuide.prompt.includes('当前客户端：Operit'));
    assert.ok(operitGuide.prompt.includes('<安装目录>/bridge.mjs'), 'Operit 提示词安装路径应按 agent 实际环境替换');
    assert.ok(!operitGuide.prompt.includes('/sdcard/Download/Operit/bridge/bridge.mjs'), '提示词不应写死未探测环境的绝对路径');
    assert.ok(!/用户|请/.test(operitGuide.prompt), 'Operit 提示词不应出现「用户」「请」');
    assert.equal(operitGuide.config.skillsDir, './skills', 'Operit 也不预填客户端专属路径');
    assert.ok(!/Operit 的 MCP 页面|sdcard|config\.yaml/i.test(operitGuide.prompt + operitGuide.tutorial.join('\n')), '不得包含 Operit 专属适配说明');
    assert.ok(!operitGuide.prompt.includes('mcpServers'), '不得内置某个客户端的专属配置 JSON');
    await store.registerEnd('dsh-go', 'DSH Go');
    const dshGuide = await setup.buildGuide('dsh-go');
    assert.ok(!/你是运行在/.test(dshGuide.prompt));
    assert.ok(dshGuide.prompt.includes('当前客户端：DSH Go'));
    assert.ok(dshGuide.prompt.includes('<安装目录>'), '未知软件提示词应让 agent 自己按环境选安装目录');
    assert.equal(dshGuide.config.skillsDir, './skills', '未知软件不猜家目录，默认相对配置文件目录');
    assert.deepEqual(dshGuide.config.roots, ['.']);
    assert.equal(dshGuide.config.cwd, '.');
    assert.ok(!operitGuide.prompt.includes('/sdcard'), 'Operit 提示词也不应写死 sdcard 路径');
    assert.ok(!operitGuide.prompt.includes('~/sp-bridge'), '提示词不应写死 ~/sp-bridge');
    assert.ok(!dshGuide.prompt.includes('在 ~/sp-bridge 运行'), '未测试软件不应假定 Unix 家目录路径');
    assert.ok(!dshGuide.prompt.includes('HERMES_HOME'), '非 Hermes 客户端提示词不应混入 Hermes 专属说明');

    // 电脑端 Tailscale 未就绪：第二波仍可生成但助手不启用
    delete process.env.SECRETARY_TSNET_REMOTE;
    const noRemote = await setup.buildHelperBundle('hermes', { platform: 'linux-arm64' });
    assert.equal(noRemote.guide.config.tsnetMobile.enabled, false);
    assert.ok(noRemote.guide.prompt.includes('Tailscale'));
    assert.ok(noRemote.guide.prompt.startsWith('[SP-BRIDGE-SETUP]'), '第二波安装提示词同样以桥接安装标记开头');

    // 公开助手二进制下载（一次性短码，用途/平台绑定）+ 管理端第二波包下载
    const helperCode = setup.issueDownloadCode({ endId: 'hermes', platform: 'linux-arm64', wave: 'helper' });
    const good = fakeRes();
    await setup.handlePublicHelper({}, good, new URL(`http://x/v1/mcp-bridge/helper?code=${encodeURIComponent(helperCode)}`));
    assert.equal(good.status, 200);
    assert.match(String(good.headers['Content-Type']), /application\/octet-stream/);
    assert.equal(good.body.toString('utf8'), 'fake-mobile-tsnet-binary');
    const bad = fakeRes();
    await setup.handlePublicHelper({}, bad, new URL('http://x/v1/mcp-bridge/helper?code=wrong'));
    assert.equal(bad.status, 403);
    const wrongWave = fakeRes();
    const bundleCode = setup.issueDownloadCode({ endId: 'hermes', wave: 'bundle' });
    await setup.handlePublicHelper({}, wrongWave, new URL(`http://x/v1/mcp-bridge/helper?code=${encodeURIComponent(bundleCode)}`));
    assert.equal(wrongWave.status, 403, 'bundle 短码不能用于下载助手');
    const adm = fakeRes();
    await setup.handleAdminHelperBundle({}, adm, new URL('http://x/v1/admin/mcp-hands/helper-bundle?endId=hermes&platform=linux-arm64&writeConfig=1&adapter=hermes'));
    assert.equal(adm.status, 200);
    assert.match(String(adm.headers['Content-Disposition']), /sp-helper-hermes-linux-arm64-write\.zip/);
    assert.ok(unzipEntries(adm.body).has('tsnet-mobile'));
  } finally {
    if (prevBin === undefined) delete process.env.SECRETARY_TSNET_MOBILE_BIN;
    else process.env.SECRETARY_TSNET_MOBILE_BIN = prevBin;
    if (prevRemote === undefined) delete process.env.SECRETARY_TSNET_REMOTE;
    else process.env.SECRETARY_TSNET_REMOTE = prevRemote;
  }
});

test('桥接引导：默认随客户端启动；仅同设备可手动开启关闭客户端后保持连接', async () => {
  const cfg = await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const store = await import('../src/store.js');
  await store.registerEnd('hermes', 'Hermes');
  await store.registerEnd('phone', 'Phone');
  cfg.mcpHands = [
    { id: 'hermes', name: 'Hermes', url: 'http://127.0.0.1:8765/mcp', token: 'x', enabled: true },
    { id: 'phone', name: 'Phone', url: 'http://10.0.0.68:8765/mcp', token: 'y', enabled: true },
  ];
  const setup = await import('../src/mcpSetup.js');

  const local = await setup.buildGuide('hermes');
  assert.equal(local.standaloneAllowed, true);
  assert.equal(local.standalone, false);
  assert.match(local.prompt, /当前客户端自己的 MCP server/, '使用通用的客户端自注册说明');
  assert.doesNotMatch(local.prompt, /mcp_servers|config\.yaml/, '第一波提示词不含 Hermes 专属配置格式');
  assert.match(local.prompt, /--stdio/);
  assert.match(local.prompt, /不要额外创建开机自启/);
  assert.ok(!local.prompt.includes('并配置开机自启'), '默认不再要求配置开机自启');

  const localStandalone = await setup.buildGuide('hermes', { standalone: true });
  assert.equal(localStandalone.standalone, true);
  assert.match(localStandalone.prompt, /额外配置后台常驻/);

  const remote = await setup.buildGuide('phone');
  assert.equal(remote.standaloneAllowed, false);
  await assert.rejects(() => setup.buildGuide('phone', { standalone: true }), /仅当代理.*同一台设备/);
});
