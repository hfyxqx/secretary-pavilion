import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

async function setup() {
  const cfg = await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  return cfg;
}

test('适配器注册表：默认独立 Obsidian，列表带能力说明，未知 id 报错', async () => {
  await setup();
  const adapters = await import('../src/vaultAdapters/index.js');
  const list = adapters.listAdapters();
  assert.ok(list.some((a) => a.id === 'obsidian-isolated' && a.label === '独立 Obsidian'));
  assert.equal(adapters.activeAdapterId(), 'obsidian-isolated');
  assert.throws(() => adapters.getAdapter('nope'), /未知知识库适配器/);
  const ctx = {
    vaultDir: path.join(dataDir, 'wiki'),
    repoRoot: path.join(dataDir, 'repo'),
    dataDir,
    config: {},
  };
  const st = await adapters.getAdapter('obsidian-isolated').status(ctx);
  assert.equal(st.ready, false);
  assert.ok(Array.isArray(st.missing));
});

test('bootstrap 只按当前适配器写知识库编辑器预设（默认写出 .obsidian）', async () => {
  await setup();
  const vaultDir = path.join(dataDir, 'wiki');
  for (const name of ['app.json', 'appearance.json', 'core-plugins.json', 'workspace.json']) {
    assert.ok(fs.existsSync(path.join(vaultDir, '.obsidian', name)), `应生成 .obsidian/${name}`);
  }
  const baseFile = path.join(vaultDir, '70-系统', '视图', '知识库视图.base');
  assert.ok(fs.existsSync(baseFile), '应生成 Obsidian Bases 视图');
  const baseText = fs.readFileSync(baseFile, 'utf8');
  assert.match(baseText, /file\.inFolder\("50-派生"\)/);
  assert.match(baseText, /needs_review == true/);
});

test('Obsidian Bases 视图：已存在（可能被用户改过）时不覆盖，删掉后下次启动补回', async () => {
  await setup();
  const vaultDir = path.join(dataDir, 'wiki');
  const baseFile = path.join(vaultDir, '70-系统', '视图', '知识库视图.base');
  const custom = '# 用户自定义视图\nviews: []\n';
  fs.writeFileSync(baseFile, custom);
  const adapters = await import('../src/vaultAdapters/index.js');
  await adapters.initActiveVault(adapters.adapterContext({ vaultDir }));
  assert.equal(fs.readFileSync(baseFile, 'utf8'), custom, '已有 .base 不应被覆盖');
  fs.rmSync(baseFile);
  await adapters.initActiveVault(adapters.adapterContext({ vaultDir }));
  assert.ok(fs.existsSync(baseFile), '删掉后应补回');
  assert.match(fs.readFileSync(baseFile, 'utf8'), /派生页待审/);
});

test('独立 Obsidian 适配器 status：缺副本时给出准备提示；就绪时返回 ready', async () => {
  await setup();
  const adapters = await import('../src/vaultAdapters/index.js');
  const adapter = adapters.getAdapter('obsidian-isolated');
  const repoRoot = path.join(dataDir, 'fake-repo');
  const ctx = { vaultDir: path.join(dataDir, 'wiki'), repoRoot, dataDir, config: {} };
  const missing = await adapter.status(ctx);
  assert.equal(missing.ready, false);
  assert.ok(missing.missing.some((m) => String(m).includes('Obsidian.exe')));

  const exe = path.join(repoRoot, 'tools', 'obsidian', 'Obsidian.exe');
  const profileJson = path.join(repoRoot, 'data', 'obsidian', 'User', 'AppData', 'Roaming', 'obsidian', 'obsidian.json');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '');
  fs.mkdirSync(path.dirname(profileJson), { recursive: true });
  fs.writeFileSync(profileJson, JSON.stringify({ vaults: { abc: { path: ctx.vaultDir, open: true } } }));
  const ready = await adapter.status(ctx);
  assert.equal(ready.ready, true);
  assert.deepEqual(ready.missing, []);
});

test('独立 Obsidian 适配器 open：用注入的 spawn 验证参数与隔离环境变量', async () => {
  await setup();
  const adapters = await import('../src/vaultAdapters/index.js');
  const adapter = adapters.getAdapter('obsidian-isolated');
  const repoRoot = path.join(dataDir, 'fake-repo');
  const vaultDir = path.join(dataDir, 'wiki');
  const exe = path.join(repoRoot, 'tools', 'obsidian', 'Obsidian.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '');
  let captured = null;
  const spawnImpl = (cmd, args, opts) => {
    captured = { cmd, args, opts };
    return { unref() {}, on() {} };
  };
  const res = await adapter.open({ vaultDir, repoRoot, dataDir, config: {}, spawnImpl });
  assert.equal(res.ok, true);
  assert.equal(captured.cmd, exe);
  assert.deepEqual(captured.args, [vaultDir]);
  const profileRoot = path.join(repoRoot, 'data', 'obsidian', 'User');
  assert.equal(captured.opts.env.USERPROFILE, profileRoot);
  assert.equal(captured.opts.env.APPDATA, path.join(profileRoot, 'AppData', 'Roaming'));
  assert.equal(captured.opts.env.LOCALAPPDATA, path.join(profileRoot, 'AppData', 'Local'));
  assert.equal(captured.opts.env.TEMP, path.join(profileRoot, 'Temp'));
  assert.equal(captured.opts.detached, true);
});

test('独立 Obsidian 适配器 prepare：用注入的 spawn 调用 setup-obsidian.ps1 并汇总结果', async () => {
  await setup();
  const adapters = await import('../src/vaultAdapters/index.js');
  const adapter = adapters.getAdapter('obsidian-isolated');
  const repoRoot = path.join(dataDir, 'fake-repo');
  const script = path.join(repoRoot, 'scripts', 'setup-obsidian.ps1');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '');
  let captured = null;
  const spawnImpl = (cmd, args, opts) => {
    captured = { cmd, args, opts };
    const listeners = {};
    const child = {
      stdout: { on() {} },
      stderr: { on() {} },
      on(evt, cb) {
        listeners[evt] = cb;
        if (evt === 'close') setImmediate(() => cb(0));
        return child;
      },
      unref() {},
    };
    return child;
  };
  const res = await adapter.prepare({ vaultDir: path.join(dataDir, 'wiki'), repoRoot, dataDir, config: {}, spawnImpl });
  assert.equal(res.ok, true);
  assert.match(captured.cmd, /powershell/i);
  assert.ok(captured.args.includes('-File'));
  assert.ok(captured.args.includes(script));
});
