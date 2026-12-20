import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(s) {
      this.status = s;
    },
    end(b) {
      this.body = JSON.parse(b);
    },
  };
}

function fakeReq(method) {
  const handlers = {};
  return {
    method,
    headers: {},
    on(ev, cb) {
      handlers[ev] = cb;
      if (ev === 'data') cb(Buffer.from('{}'));
      if (ev === 'end') cb();
    },
  };
}

async function writeCapture(endId, content) {
  const prompt = await import('../src/prompt.js');
  fs.mkdirSync(prompt.PROMPTS_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(prompt.PROMPTS_DIR, `${endId}.json`),
    JSON.stringify({
      endId,
      history: [{ hash: `h-${endId}`, content, capturedAt: 1000, software: 'Operit' }],
    }),
  );
}

test('removeAgentConnection：彻底清理一个 agent 的连接与记录，刷新列表不会被 backfill 复活', async () => {
  await loadTempConfig(dataDir);
  fs.mkdirSync(path.join(dataDir, 'prompts'), { recursive: true });
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const { updateConfig, getConfig } = await import('../src/config.js');
  const tokens = await import('../src/agentTokens.js');
  const store = await import('../src/store.js');
  const toolsDoc = await import('../src/toolsDoc.js');
  const mcp = await import('../src/mcpHands.js');
  const onboarding = await import('../src/agentOnboarding.js');

  await updateConfig({
    mcpHands: [
      { id: 'operit', name: 'Operit', url: 'http://10.0.0.9:8767/mcp', token: 'spa_old', enabled: true, tailnetHost: 'sp-operit', tailnetPort: 8767, forwardPort: 19788, remoteUrl: 'http://127.0.0.1:19788/mcp' },
      { id: 'hermes', name: 'Hermes', url: 'http://127.0.0.1:8765/mcp', token: 'spa_h', enabled: true, tailnetHost: 'sp-hermes', tailnetPort: 8765, forwardPort: 19787, remoteUrl: 'http://127.0.0.1:19787/mcp' },
    ],
  });
  const operit = await tokens.ensureAgentToken({ id: 'operit', name: 'Operit' });
  await tokens.ensureAgentPorts('operit');
  await tokens.ensureAgentToken({ id: 'hermes', name: 'Hermes' });
  store.touchEnd('operit', { name: 'Operit' });
  store.touchClient('operit', { clientModel: 'x', messages: [] });
  await store.setEndTools('operit', [{ name: 'read_file' }]);
  await writeCapture('operit', '你是运行在 Operit 中的编程 agent。'.repeat(5));
  await writeCapture('hermes', 'You are Hermes Agent.');
  await toolsDoc.upsertSection({ key: 'end:operit', title: 'Operit（operit）', content: '你是运行在 Operit 中的编程 agent。'.repeat(5) });
  await toolsDoc.upsertSection({ key: 'end:hermes', title: 'Hermes（hermes）', content: 'You are Hermes Agent.' });
  fs.writeFileSync(
    path.join(dataDir, 'skill-deliveries.json'),
    JSON.stringify({
      version: 1,
      deliveries: [
        { id: 'd1', skill: '讲解HTML', end: 'operit', status: 'done' },
        { id: 'd2', skill: '讲解HTML', end: 'hermes', status: 'done' },
      ],
    }),
  );

  const out = await onboarding.removeAgentConnection('operit');
  assert.equal(out.ok, true);
  assert.equal(out.cleaned.token, true);
  assert.equal(out.cleaned.hand, true);
  assert.equal(out.cleaned.end, true);
  assert.equal(out.cleaned.captures, true);
  assert.equal(out.cleaned.toolsSection, true);
  assert.equal(out.cleaned.deliveries, 1);

  // 口令已删
  assert.equal((await tokens.listAgentTokens()).some((t) => t.id === 'operit'), false);
  assert.equal(await tokens.findAgentByToken(operit.token), null);
  // 桥接配置与转发表已清
  assert.equal((getConfig().mcpHands || []).some((h) => h.id === 'operit'), false);
  assert.equal((getConfig().mcpHands || []).some((h) => h.id === 'hermes'), true, '其他手不受影响');
  assert.equal(mcp.isMcpConfigured('operit'), false);
  const forwards = JSON.parse(fs.readFileSync(path.join(dataDir, 'tsnet', 'forwards.json'), 'utf8'));
  assert.deepEqual(forwards, [{ listen: '127.0.0.1:19787', target: 'sp-hermes:8765' }]);
  // 设备登记已清
  const reg = store.getRegistry();
  assert.equal(reg.ends.operit, undefined);
  assert.equal(reg.clients.operit, undefined);
  assert.equal(reg.tools.operit, undefined);
  // 截取与 tools.md 分节已清，其他端保留
  assert.equal(fs.existsSync(path.join(dataDir, 'prompts', 'operit.json')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'prompts', 'hermes.json')), true);
  const sections = await toolsDoc.listSections();
  assert.equal(sections.some((s) => s.key === 'end:operit'), false);
  assert.equal(sections.some((s) => s.key === 'end:hermes'), true);
  // 技能传送记录只删该端的
  const deliveries = JSON.parse(fs.readFileSync(path.join(dataDir, 'skill-deliveries.json'), 'utf8')).deliveries;
  assert.deepEqual(deliveries.map((d) => d.id), ['d2']);
  // 之后再跑一次旧数据补建，不会把 operit 复活
  const bf = await onboarding.backfillAgentConnections();
  assert.equal(bf.created.includes('operit'), false);
  assert.equal((await tokens.listAgentTokens()).some((t) => t.id === 'operit'), false);
});

test('DELETE /v1/admin/agent-connections/:id：删除后列表立即不再出现该 agent', async () => {
  await loadTempConfig(dataDir);
  const { updateConfig } = await import('../src/config.js');
  const tokens = await import('../src/agentTokens.js');
  const store = await import('../src/store.js');
  const toolsDoc = await import('../src/toolsDoc.js');
  const { adminRoutes } = await import('../src/routes/admin.js');

  await updateConfig({
    mcpHands: [{ id: 'phone', name: 'Phone', url: 'http://10.0.0.9:8770/mcp', token: 'spa_phone', enabled: true }],
  });
  await tokens.ensureAgentToken({ id: 'phone', name: 'Phone' });
  store.touchEnd('phone', { name: 'Phone' });
  await writeCapture('phone', '你是运行在 Phone 中。');
  await toolsDoc.upsertSection({ key: 'end:phone', title: 'Phone（phone）', content: '你是运行在 Phone 中。' });

  const del = fakeRes();
  const hit = await adminRoutes(fakeReq('DELETE'), del, new URL('http://x/v1/admin/agent-connections/phone'));
  assert.equal(hit, true);
  assert.equal(del.status, 200);
  assert.equal(del.body.ok, true);
  assert.equal(del.body.cleaned.token, true);
  assert.equal(store.getRegistry().ends.phone, undefined, '设备登记应一并删除');

  const list = fakeRes();
  await adminRoutes(fakeReq('GET'), list, new URL('http://x/v1/admin/agent-connections'));
  assert.equal(list.status, 200);
  const ids = (list.body.connections || []).map((c) => c.id);
  assert.equal(ids.includes('phone'), false, '刷新连接列表不应复活已移除的 agent');
});
