import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
