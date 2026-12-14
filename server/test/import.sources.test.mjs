import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function mkAgent(stateDir, agent) {
  const folder = path.join(stateDir, 'agents', agent);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'IDENTITY.md'), `# 名片\nname: 助手-${agent}\n`);
  return folder;
}

test('openclaw：按环境变量探测状态目录，扫出 agents 与名字', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-src-'));
  const state = path.join(home, '.openclaw');
  await mkAgent(state, 'main');
  await mkAgent(state, 'scratch');
  const { detect, scan } = await import('../src/consciousness/import/sources/openclaw.js');

  const found = await detect(home, {});
  assert.equal(found.app, 'openclaw');
  assert.equal(found.root, state);

  const { agents } = await scan(found);
  assert.equal(agents.length, 2);
  const byId = Object.fromEntries(agents.map((a) => [a.id, a]));
  assert.equal(byId.main.name, '助手-main');
  assert.equal(byId.scratch.folder, path.join(state, 'agents', 'scratch'));

  const envHit = await detect(home, { OPENCLAW_STATE_DIR: state });
  assert.equal(envHit.root, state);
});

test('openclaw：workspace 存在且无 agents 时视为单个 main', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-src2-'));
  const state = path.join(home, '.openclaw');
  const ws = path.join(state, 'workspace');
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(path.join(ws, 'IDENTITY.md'), 'name: 小墨\n');
  const { detect, scan } = await import('../src/consciousness/import/sources/openclaw.js');
  const found = await detect(home, {});
  const { agents } = await scan(found);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].id, 'main');
  assert.equal(agents[0].name, '小墨');
  assert.equal(agents[0].folder, ws);
});

test('packed：识别 人格/ 目录并 scan 出单 agent；detectAll 汇总', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-src3-'));
  const packedDir = path.join(home, 'packed-export');
  await fs.mkdir(path.join(packedDir, '人格'), { recursive: true });
  const packed = await import('../src/consciousness/import/sources/packed.js');
  assert.equal(await packed.matchesDir(packedDir), true);
  const { agents } = await packed.scan({ root: packedDir });
  assert.equal(agents.length, 1);
  assert.equal(agents[0].folder, packedDir);

  const state = path.join(home, '.openclaw');
  await fs.mkdir(path.join(state, 'workspace'), { recursive: true });
  const idx = await import('../src/consciousness/import/sources/index.js');
  const all = await idx.detectAll({ home, env: {} });
  assert.equal(all.length, 1);
  assert.equal(all[0].app, 'openclaw');
  assert.equal((await idx.adapterFor(packedDir)).id, 'packed');
  assert.equal((await idx.adapterFor(state)).id, 'openclaw');
});
