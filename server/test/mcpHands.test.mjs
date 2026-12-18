import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

function fakeRes() {
  const listeners = {};
  return {
    status: 0,
    headers: null,
    body: '',
    writableEnded: false,
    headersSent: false,
    writeHead(s, h) {
      this.status = s;
      this.headers = h;
      this.headersSent = true;
    },
    setHeader() {},
    write(chunk) {
      this.body += String(chunk);
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
      this.writableEnded = true;
    },
    on(ev, cb) {
      (listeners[ev] ||= []).push(cb);
    },
  };
}

function sseFrame(res, delta, finish = null) {
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
}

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

test('桥接程序 --stdio：可被 Operit 本地 MCP 插件托管，同时 stdio 应初始化/列工具', async () => {
  const port = await freePort();
  const bridgePath = path.resolve(import.meta.dirname, '../../bridge/bridge.mjs');
  const cfgFile = path.join(dataDir, 'bridge-stdio.json');
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({
      id: 'phone',
      agent: 'operit',
      host: '127.0.0.1',
      port,
      token: 'tok',
      skillsDir: path.join(dataDir, 'stdio-skills'),
      roots: [dataDir],
    }),
  );
  const child = spawn(process.execPath, [bridgePath, '--config', cfgFile, '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    const lines = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`stdio 无响应: ${buf}`)), 6000);
      child.stdout.on('data', (d) => {
        buf += String(d);
        const parts = buf.split('\n').filter(Boolean);
        try {
          const parsed = parts.map((l) => JSON.parse(l));
          if (parsed.some((x) => x.id === 1) && parsed.some((x) => x.id === 2)) {
            clearTimeout(timer);
            resolve(parsed);
          }
        } catch {
          // 还没收全
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`bridge 退出 code=${code}`));
      });
    });
    const init = lines.find((x) => x.id === 1);
    const list = lines.find((x) => x.id === 2);
    assert.ok(init.result.serverInfo.name.includes('bridge'));
    assert.ok(list.result.tools.some((t) => t.name === 'install_skill'));
  } finally {
    child.kill();
    fs.rmSync(cfgFile, { force: true });
  }
});

test('桥接程序 + 秘书阁 MCP client：工具调用走桥接、技能经 install_skill 推进技能目录', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();

  const { startBridge } = await import('../../bridge/bridge.mjs');
  const phoneSkills = path.join(dataDir, 'phone-skills');
  const phoneRoot = path.join(dataDir, 'phone-root');
  fs.mkdirSync(phoneRoot, { recursive: true });
  const bridge = await startBridge({
    id: 'phone',
    name: 'Phone',
    agent: 'operit',
    host: '127.0.0.1',
    port: 0,
    token: 'bridge-secret',
    skillsDir: phoneSkills,
    roots: [phoneRoot],
    allowExec: true,
  });
  const mcpUrl = `http://127.0.0.1:${bridge.port}/mcp`;

  const mcpMod = await import('../src/mcpHands.js');
  const storeMod = await import('../src/store.js');
  const toolsMod = await import('../src/tools.js');
  try {
    // 没有 token 被拒
    const unauth = await fetch(mcpUrl, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    mcpMod.stopMcpHs();
    cfg.mcpHands = [{ id: 'phone', name: 'Phone', url: mcpUrl, token: 'bridge-secret' }];
    const status = await mcpMod.initMcpHs();
    assert.equal(status[0].status, 'connected', JSON.stringify(status));
    assert.ok(status[0].tools.includes('hand_info'));
    assert.ok(status[0].tools.includes('install_skill'));
    assert.ok(status[0].tools.includes('exec'));

    const defs = toolsMod.buildToolDefs();
    assert.ok(defs.some((d) => d.function.name === 'phone__hand_info'));
    assert.ok(defs.some((d) => d.function.name === 'phone__fs_read'));

    // 文件读写：允许根内可以，越界被拒
    const w = await mcpMod.callMcpTool('phone', 'fs_write', { path: 'a/b.txt', content: 'hello mcp' });
    assert.equal(w.ok, true, JSON.stringify(w));
    assert.equal(fs.readFileSync(path.join(phoneRoot, 'a', 'b.txt'), 'utf8'), 'hello mcp');
    const r = await mcpMod.callMcpTool('phone', 'fs_read', { path: 'a/b.txt' });
    assert.equal(r.result.content, 'hello mcp');
    const bad = await mcpMod.callMcpTool('phone', 'fs_read', { path: '../../outside.txt' });
    assert.equal(bad.ok, false);
    const badAbs = await mcpMod.callMcpTool('phone', 'fs_read', { path: path.join(dataDir, 'secret.txt') });
    assert.equal(badAbs.ok, false);

    const ex = await mcpMod.callMcpTool('phone', 'exec', { command: 'echo bridge-ok' });
    assert.equal(ex.ok, true, JSON.stringify(ex));
    assert.equal(ex.result.code, 0);
    assert.ok(String(ex.result.stdout).includes('bridge-ok'));

    // 聊天工具循环：模型调用 phone__fs_list → 代理经 MCP 派给桥接 → 结果回到模型
    let upstreamCalls = 0;
    const mock = await startMockServer(async (req, res, body) => {
      upstreamCalls += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const usedTool = (body.messages || []).some((m) => m.role === 'tool');
      if (!usedTool) {
        sseFrame(res, {
          tool_calls: [
            { index: 0, id: 'call_phone', type: 'function', function: { name: 'phone__fs_list', arguments: '{"path":"."}' } },
          ],
        });
        sseFrame(res, {}, 'tool_calls');
      } else {
        sseFrame(res, { content: '列好了' });
        sseFrame(res, {}, 'stop');
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    cfg.upstream.baseUrl = mock.url;
    cfg.upstream.model = 'mock-model';
    const { handleChat } = await import('../src/loop.js');
    const res1 = fakeRes();
    try {
      await handleChat({ method: 'POST', headers: { 'x-end-id': 'operit' } }, res1, {
        model: 'mock-model',
        stream: true,
        messages: [{ role: 'user', content: '用 phone 看看手机目录' }],
      });
    } finally {
      await mock.close();
    }
    assert.equal(upstreamCalls, 2, '工具调用后应回模型生成最终回复');
    assert.ok(res1.body.includes('列好了'));
    assert.ok(res1.body.includes('"end":"phone"') || res1.body.includes('"type":"tool_start"'));
    const sid = res1.headers?.['X-Session-Id'];
    const session = await storeMod.getSession(sid);
    const toolMsg = session.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_phone');
    assert.ok(toolMsg && toolMsg.content.includes('"ok":true'), `工具结果应成功: ${toolMsg?.content}`);
    assert.ok(toolMsg.content.includes(phoneRoot.replace(/\\/g, '\\\\')) || toolMsg.content.includes('phone-root'));

    // 技能传送：经 MCP install_skill 直接写进手机技能目录，状态 done
    storeMod.registerEnd('phone', 'Phone');
    const cstore = await import('../src/consciousness/store.js');
    const skillDir = path.join(cstore.consciousnessRoot(), 'skills', '传送技能');
    fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# 传送技能\n\ndemo\n');
    fs.writeFileSync(path.join(skillDir, 'scripts', 'run.sh'), 'echo hi\n');
    const deliverMod = await import('../src/skills/deliver.js');
    const out = await deliverMod.createDelivery({ skill: '传送技能', end: 'phone' });
    assert.equal(out.delivery.status, 'done', JSON.stringify(out.delivery));
    assert.equal(out.delivery.via, 'mcp');
    assert.ok(fs.existsSync(path.join(phoneSkills, '传送技能', 'SKILL.md')));
    assert.equal(fs.readFileSync(path.join(phoneSkills, '传送技能', 'scripts', 'run.sh'), 'utf8'), 'echo hi\n');

    // 书架接口应识别该端为 MCP 桥接已连接，可直推
    const skillsRoutesMod = await import('../src/routes/skills.js');
    const shelfRes = fakeRes();
    await skillsRoutesMod.skillsRoutes({ method: 'GET', headers: {} }, shelfRes, new URL('http://x/v1/admin/skills'));
    assert.equal(shelfRes.status, 200, shelfRes.body.slice(0, 200));
    const shelfJson = JSON.parse(shelfRes.body);
    const phoneEnd = (shelfJson.ends || []).find((e) => e.id === 'phone');
    assert.ok(phoneEnd, JSON.stringify(shelfJson.ends));
    assert.equal(phoneEnd.mcpConnected, true);
    assert.equal(phoneEnd.mcpConfigured, true);

    // 离线期间排的技能传送停在 pending；重连成功后自动补发
    const skill2Dir = path.join(cstore.consciousnessRoot(), 'skills', '补发技能');
    fs.mkdirSync(skill2Dir, { recursive: true });
    fs.writeFileSync(path.join(skill2Dir, 'SKILL.md'), '# 补发技能\n\n补发\n');
    mcpMod.stopMcpHs();
    const out2 = await deliverMod.createDelivery({ skill: '补发技能', end: 'phone' });
    assert.equal(out2.delivery.status, 'pending', '手离线时应停在待领取');
    await mcpMod.initMcpHs();
    let autoDone = false;
    for (let i = 0; i < 40; i += 1) {
      const list = await deliverMod.listDeliveries(20);
      const rec = list.find((d) => d.id === out2.delivery.id);
      if (rec?.status === 'done') {
        autoDone = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(autoDone, true, '重连后应自动补发 pending 技能传送');
    assert.ok(fs.existsSync(path.join(phoneSkills, '补发技能', 'SKILL.md')));
  } finally {
    mcpMod.stopMcpHs();
    await new Promise((resolve) => bridge.server.close(resolve));
    cfg.mcpHands = [];
  }
});
