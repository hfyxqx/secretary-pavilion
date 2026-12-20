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

test('resetOnboardingData：先备份再清引导状态与全部 agent 接入记录，保留会话/记忆/知识库', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const { updateConfig, getConfig } = await import('../src/config.js');
  const tokens = await import('../src/agentTokens.js');
  const store = await import('../src/store.js');
  const toolsDoc = await import('../src/toolsDoc.js');
  const onboarding = await import('../src/agentOnboarding.js');
  const setupMod = await import('../src/setup.js');

  await updateConfig({
    mcpHands: [
      { id: 'operit', name: 'Operit', url: 'http://10.0.0.9:8767/mcp', token: 't1', enabled: true, tailnetHost: 'sp-operit', tailnetPort: 8767, forwardPort: 19788 },
      { id: 'hermes', name: 'Hermes', url: 'http://127.0.0.1:8765/mcp', token: 't2', enabled: true },
    ],
  });
  for (const id of ['operit', 'hermes']) {
    await tokens.ensureAgentToken({ id, name: id });
    store.touchEnd(id, { name: id });
    store.touchClient(id, { clientModel: 'm', messages: [] });
    await store.setEndTools(id, [{ name: 'x' }]);
  }
  const prompt = await import('../src/prompt.js');
  fs.mkdirSync(prompt.PROMPTS_DIR, { recursive: true });
  for (const id of ['operit', 'hermes']) {
    fs.writeFileSync(
      path.join(prompt.PROMPTS_DIR, `${id}.json`),
      JSON.stringify({ endId: id, history: [{ hash: id, content: 'sys', capturedAt: 1 }] }),
    );
  }
  fs.writeFileSync(path.join(prompt.PROMPTS_DIR, 'unified.md'), '# 统一提示词\n');
  fs.writeFileSync(path.join(prompt.PROMPTS_DIR, 'unified.meta.json'), '{}');
  await toolsDoc.upsertSection({ key: 'end:operit', title: 'Operit（operit）', content: 'operit sys' });
  await toolsDoc.upsertSection({ key: 'end:hermes', title: 'Hermes（hermes）', content: 'hermes sys' });
  await toolsDoc.upsertSection({ key: 'keep:me', title: '保留分节', content: '不要动' });
  fs.writeFileSync(
    path.join(dataDir, 'skill-deliveries.json'),
    JSON.stringify({ version: 1, deliveries: [{ id: 'd1', skill: 's', end: 'operit', status: 'done' }] }),
  );
  fs.writeFileSync(
    path.join(dataDir, 'setup.json'),
    JSON.stringify({ completed: true, steps: { intro: true, connect: true }, updatedAt: 1 }),
  );
  const memFile = path.join(dataDir, 'consciousness', 'MEMORY.md');
  const memBefore = fs.readFileSync(memFile, 'utf8');
  const sessDir = path.join(dataDir, 'sessions');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 's_keep.json'), JSON.stringify({ id: 's_keep', messages: [] }));
  store.recordAuthFail('operit');

  const out = await onboarding.resetOnboardingData();
  assert.equal(out.ok, true);
  assert.match(out.backupDir, /^backups\/reset-/);
  assert.ok(out.removedAgents.includes('operit'));
  const backupAbs = path.join(dataDir, out.backupDir);
  assert.equal(fs.existsSync(path.join(backupAbs, 'setup.json')), true);
  assert.equal(fs.existsSync(path.join(backupAbs, 'agent-tokens.json')), true);
  assert.equal(fs.existsSync(path.join(backupAbs, 'registry.json')), true);
  assert.equal(fs.existsSync(path.join(backupAbs, 'config.json')), true);
  assert.equal(fs.existsSync(path.join(backupAbs, 'tools.md')), true);
  assert.equal(fs.existsSync(path.join(backupAbs, 'prompts', 'operit.json')), true);

  assert.equal((await tokens.listAgentTokens()).length, 0);
  assert.deepEqual(Object.keys(store.getRegistry().ends || {}), []);
  assert.deepEqual(Object.keys(store.getRegistry().clients || {}), []);
  assert.equal((getConfig().mcpHands || []).length, 0);
  assert.equal(fs.existsSync(path.join(prompt.PROMPTS_DIR, 'operit.json')), false);
  assert.equal(fs.existsSync(path.join(prompt.PROMPTS_DIR, 'hermes.json')), false);
  assert.equal(fs.existsSync(path.join(prompt.PROMPTS_DIR, 'unified.md')), false);
  const secs = await toolsDoc.listSections();
  assert.equal(secs.some((s) => s.key.startsWith('end:')), false);
  assert.equal(secs.some((s) => s.key === 'keep:me'), true, '非 end 分节保留');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'skill-deliveries.json'), 'utf8')).deliveries, []);
  assert.equal(fs.existsSync(path.join(dataDir, 'setup.json')), false);
  const fresh = await setupMod.getSetup();
  assert.equal(fresh.completed, false);
  assert.equal(Object.values(fresh.steps).every((v) => v === false), true);
  assert.deepEqual(store.getAuthFails(), {});
  assert.equal(fs.readFileSync(memFile, 'utf8'), memBefore, '记忆文档不动');
  assert.equal(fs.existsSync(path.join(sessDir, 's_keep.json')), true, '聊天会话文件保留');
  const bf = await onboarding.backfillAgentConnections();
  assert.deepEqual(bf.created, []);
  assert.equal((await tokens.listAgentTokens()).length, 0);
});

test('POST /v1/admin/setup/reset 走完整重置并返回备份目录', async () => {
  await loadTempConfig(dataDir);
  const tokens = await import('../src/agentTokens.js');
  const store = await import('../src/store.js');
  await tokens.ensureAgentToken({ id: 'phone', name: 'Phone' });
  store.touchEnd('phone', { name: 'Phone' });
  const { adminRoutes } = await import('../src/routes/admin.js');
  const res = fakeRes();
  const hit = await adminRoutes(fakeReq('POST'), res, new URL('http://x/v1/admin/setup/reset'));
  assert.equal(hit, true);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.match(res.body.backupDir, /^backups\/reset-/);
  assert.deepEqual(Object.keys(store.getRegistry().ends || {}), []);
});
