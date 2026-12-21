import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('内置基线与代理工具：指导 agent 调 proxy__bridge_setup 获取最新安装说明（单句口语即可）', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const store = await import('../src/store.js');
  await store.registerEnd('hermes', 'Hermes');

  const { BASELINE_PROMPT } = await import('../src/baselinePrompt.js');
  assert.ok(BASELINE_PROMPT.includes('proxy__bridge_setup'), '内置基线应告诉 agent 去哪查最新说明');
  assert.ok(!BASELINE_PROMPT.includes('主人'), '内置基线不得使用“主人”称呼');
  assert.ok(
    BASELINE_PROMPT.includes('称呼正在对话的人') &&
      BASELINE_PROMPT.includes('先看 USER.md 里的称呼') &&
      BASELINE_PROMPT.includes('完全没有相关定义时才在思考里暂用“用户”代指'),
    '基线应规定称呼优先按 USER.md，其次按对方身份/用途，最后才用“用户”代指',
  );
  assert.ok(BASELINE_PROMPT.includes('一次登录'), '基线应说明远程连接只需一次登录');
  assert.ok(
    BASELINE_PROMPT.includes('按所发 mode 和返回的 steps 顺序直接执行') &&
      BASELINE_PROMPT.includes('不要先检查现有桥接') &&
      BASELINE_PROMPT.includes('清理旧版备份'),
    '基线应要求 msgX 直接按 steps 换装，不做额外检查，并在成功后清理旧版',
  );

  const { buildToolDefs } = await import('../src/tools.js');
  const defs = buildToolDefs({ endId: 'hermes', allowedHands: [], isAgent: true });
  assert.ok(defs.some((d) => d.function?.name === 'proxy__bridge_setup'), '代理工具列表应始终暴露安装说明查询');

  const { executeProxyTool } = await import('../src/proxyTools.js');
  const out = await executeProxyTool('proxy__bridge_setup', {}, { endId: 'hermes', isAgent: true });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.endId, 'hermes');
  assert.equal(out.withRemote, true);
  assert.equal(out.config.token, undefined, '不直接回显口令');
  assert.ok(out.bundleUrl.includes('/v1/mcp-bridge/bundle?code='), '返回当前端一次性桥接包地址');
  assert.ok(out.suggestedUrl.endsWith(':8765/mcp'));
  const steps = out.steps.join('\n');
  assert.ok(steps.includes('bridge.mjs') && steps.includes('SP_BASE_URL') && steps.includes('adapter":"custom'));
  assert.ok(steps.includes('自动') && steps.includes('Tailscale 登录'));
  assert.ok(!steps.includes('你是运行在'));

  const onlyBridge = await executeProxyTool('proxy__bridge_setup', { withRemote: false }, { endId: 'hermes', isAgent: true });
  assert.equal(onlyBridge.withRemote, false);
  assert.ok(onlyBridge.steps.join('\n').includes('本模式只装桥接'));
  assert.equal(onlyBridge.spoken, '帮我把秘书阁的桥接装上，不用远程连接');

  // msg01/msg02/msg1/msg2/msg3：msg1 只桥接 / msg2 只远程 / msg3 两波一次解决 / msg01 桥接+常驻无远程 / msg02 桥接+常驻+远程
  const m1 = await executeProxyTool('proxy__bridge_setup', { mode: 'msg1' }, { endId: 'hermes', isAgent: true });
  assert.equal(m1.mode, 'msg1');
  assert.equal(m1.spoken, 'msg1');
  assert.equal(m1.withRemote, false);
  assert.ok(m1.steps.join('\n').includes('本模式只装桥接'));
  assert.ok(!m1.steps.join('\n').includes('后台运行并开机自启'), 'msg1 不得混入常驻/自启说明');
  assert.ok(!m1.steps.join('\n').includes('A. 无 root'));
  let handRec = ((await import('../src/config.js')).getConfig().mcpHands || []).find((x) => x.id === 'hermes');
  assert.equal(handRec?.autoRemote, false);

  const m2 = await executeProxyTool('proxy__bridge_setup', { mode: 'msg2' }, { endId: 'hermes', isAgent: true });
  assert.equal(m2.mode, 'msg2');
  assert.equal(m2.spoken, 'msg2');
  assert.equal(m2.remoteOnly, true);
  assert.ok(m2.steps.join('\n').includes('只装远程连接'));
  handRec = ((await import('../src/config.js')).getConfig().mcpHands || []).find((x) => x.id === 'hermes');
  assert.equal(handRec?.remoteOnlyAfter, true);

  const m3 = await executeProxyTool('proxy__bridge_setup', { mode: 'msg3' }, { endId: 'hermes', isAgent: true });
  assert.equal(m3.mode, 'msg3');
  assert.equal(m3.spoken, 'msg3');
  assert.equal(m3.withRemote, true);
  assert.equal(m3.remoteOnly, false);
  assert.ok(!m3.steps.join('\n').includes('后台运行并开机自启'), 'msg3 不得混入常驻/自启说明');
  assert.ok(!m3.steps.join('\n').includes('A. 无 root'));
  assert.ok(m3.steps.join('\n').includes('本模式不是常驻'));

  const m01 = await executeProxyTool('proxy__bridge_setup', { mode: 'msg01' }, { endId: 'hermes', isAgent: true });
  assert.equal(m01.mode, 'msg01');
  assert.equal(m01.spoken, 'msg01');
  assert.equal(m01.standalone, true);
  assert.equal(m01.withRemote, false, 'msg01 只装桥接+常驻，不装远程');
  const steps01 = m01.steps.join('\n');
  assert.ok(steps01.includes('已开启常驻桥接'));
  assert.ok(steps01.includes('Windows') && steps01.includes('安卓'), '常驻说明应同时覆盖 Windows 与安卓');

  const m02 = await executeProxyTool('proxy__bridge_setup', { mode: 'msg02' }, { endId: 'hermes', isAgent: true });
  assert.equal(m02.mode, 'msg02');
  assert.equal(m02.spoken, 'msg02');
  assert.equal(m02.standalone, true);
  assert.equal(m02.withRemote, true, 'msg02 桥接+常驻+远程');
  assert.ok(m02.steps.join('\n').includes('已开启常驻桥接'));

  const mcpHands = await import('../src/mcpHands.js');
  await store.registerEnd('pref', 'Pref');
  const pref = await mcpHands.setAutoRemotePref('pref', false);
  assert.equal(pref.autoRemote, false);
  const mcpSetup = await import('../src/mcpSetup.js');
  const prefGuide = await mcpSetup.buildGuide('pref');
  assert.equal(prefGuide.withRemote, false, '管理端禁用远程的偏好应在生成引导时生效');
});

test('组合安装自动远程：连上探测后自动推送远程助手一次，重连不重复；管理端禁用则不推', async () => {
  const cfg = await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const { startBridge } = await import('../../bridge/bridge.mjs');
  const mcpMod = await import('../src/mcpHands.js');

  const prevRemote = process.env.SECRETARY_TSNET_REMOTE;
  process.env.SECRETARY_TSNET_REMOTE = '100.64.1.2';
  const phoneRoot = path.join(dataDir, 'auto-remote-phone');
  fs.mkdirSync(phoneRoot, { recursive: true });
  const bridge = await startBridge({
    id: 'phone',
    name: 'Phone',
    agent: 'operit',
    host: '127.0.0.1',
    port: await freePort(),
    token: 'bridge-auto-remote',
    skillsDir: path.join(dataDir, 'auto-remote-skills'),
    roots: [phoneRoot],
    connection: { adapter: '', configPath: '', command: '' },
  }, { baseDir: phoneRoot });
  const mcpUrl = `http://127.0.0.1:${bridge.port}/mcp`;
  const helperUrlHit = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = String(typeof input === 'string' ? input : input?.url || '');
    if (u.includes('/v1/mcp-bridge/helper?code=')) {
      helperUrlHit.push(u);
      return new Response(Buffer.alloc(70 * 1024, 7), { status: 200 });
    }
    return origFetch(input, init);
  };
  try {
    cfg.mcpHands = [{ id: 'phone', name: 'Phone', url: mcpUrl, token: 'bridge-auto-remote', enabled: true }];
    mcpMod.stopMcpHs();
    await mcpMod.initMcpHs();
    let st = null;
    for (let i = 0; i < 40; i += 1) {
      st = mcpMod.getMcpHandsStatus().find((h) => h.id === 'phone');
      if (st?.autoRemoteState === 'pushed') break;
      await wait(100);
    }
    assert.equal(st?.status, 'connected');
    assert.equal(st?.autoRemote, true);
    assert.equal(st?.autoRemoteState, 'pushed', JSON.stringify(st));
    assert.equal(helperUrlHit.length, 1, '桥接连上后应自动下载并安装远程助手一次');
    assert.equal(bridge.tsnetMobile?.status?.().enabled, true, '推送后桥接侧 tsnetMobile 应启用');

    // 重连不重复推送
    mcpMod.stopMcpHs();
    await mcpMod.initMcpHs();
    await wait(300);
    assert.equal(helperUrlHit.length, 1, '已是 pushed 状态，重连不再重复推送');

    // 管理端禁用远程：不推远程助手
    mcpMod.stopMcpHs();
    helperUrlHit.length = 0;
    (await import('../src/config.js')).getConfig().mcpHands = [
      { id: 'phone', name: 'Phone', url: mcpUrl, token: 'bridge-auto-remote', enabled: true, autoRemote: false },
    ];
    await mcpMod.initMcpHs();
    await wait(400);
    const stOff = mcpMod.getMcpHandsStatus().find((h) => h.id === 'phone');
    assert.equal(stOff?.autoRemote, false);
    assert.equal(helperUrlHit.length, 0, '管理端关闭组合远程后不应自动推送');
  } finally {
    globalThis.fetch = origFetch;
    if (prevRemote === undefined) delete process.env.SECRETARY_TSNET_REMOTE;
    else process.env.SECRETARY_TSNET_REMOTE = prevRemote;
    mcpMod.stopMcpHs();
    bridge.tsnetMobile?.stop?.();
    await new Promise((resolve) => bridge.server.close(resolve));
    (await import('../src/config.js')).getConfig().mcpHands = [];
  }
});

test('组合安装自动远程：电脑端 Tailscale 未就绪时保持待推送，不下载', async () => {
  const cfg = await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const { startBridge } = await import('../../bridge/bridge.mjs');
  const mcpMod = await import('../src/mcpHands.js');
  const prevRemote = process.env.SECRETARY_TSNET_REMOTE;
  delete process.env.SECRETARY_TSNET_REMOTE;
  const phoneRoot = path.join(dataDir, 'pending-remote-phone');
  fs.mkdirSync(phoneRoot, { recursive: true });
  const bridge = await startBridge({
    id: 'phone2',
    name: 'Phone2',
    agent: 'operit',
    host: '127.0.0.1',
    port: await freePort(),
    token: 'bridge-pending',
    skillsDir: path.join(dataDir, 'pending-skills'),
    roots: [phoneRoot],
  }, { baseDir: phoneRoot });
  const origFetch = globalThis.fetch;
  let helperHits = 0;
  globalThis.fetch = async (input, init) => {
    const u = String(typeof input === 'string' ? input : input?.url || '');
    if (u.includes('/v1/mcp-bridge/helper?code=')) {
      helperHits += 1;
      return new Response(Buffer.alloc(70 * 1024, 7), { status: 200 });
    }
    return origFetch(input, init);
  };
  try {
    cfg.mcpHands = [{ id: 'phone2', name: 'Phone2', url: `http://127.0.0.1:${bridge.port}/mcp`, token: 'bridge-pending', enabled: true }];
    mcpMod.stopMcpHs();
    await mcpMod.initMcpHs();
    let st = null;
    for (let i = 0; i < 30; i += 1) {
      st = mcpMod.getMcpHandsStatus().find((h) => h.id === 'phone2');
      if (st?.autoRemoteState === 'pending') break;
      await wait(100);
    }
    assert.equal(st?.autoRemoteState, 'pending', JSON.stringify(st));
    assert.match(String(st?.autoRemoteError || ''), /Tailscale/);
    assert.equal(helperHits, 0);
  } finally {
    globalThis.fetch = origFetch;
    if (prevRemote === undefined) delete process.env.SECRETARY_TSNET_REMOTE;
    else process.env.SECRETARY_TSNET_REMOTE = prevRemote;
    mcpMod.stopMcpHs();
    bridge.tsnetMobile?.stop?.();
    await new Promise((resolve) => bridge.server.close(resolve));
    (await import('../src/config.js')).getConfig().mcpHands = [];
  }
});
