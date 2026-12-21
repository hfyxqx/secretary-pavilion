import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { useTempData } from './helpers.mjs';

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

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `sp-${name}-`));
}

async function post(url, token, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test('桥接 sessionSync：未配置时返回 configured:false；配置自定义适配器命令后按标准协议收发 JSON', async () => {
  const { resolveConfig, startBridge } = await import('../../bridge/bridge.mjs');
  const root = tempDir('sync-root');
  const port = await freePort();

  // 未配置适配器
  const cfg0 = resolveConfig(
    { id: 'sw0', token: 'tok0', agent: 'generic', port, skillsDir: path.join(root, 'skills'), roots: [root] },
    { baseDir: dataDir },
  );
  assert.equal(cfg0.sessionSync.command, '');
  let bridge = await startBridge(cfg0);
  try {
    const base = `http://127.0.0.1:${port}/session-sync`;
    const caps0 = await post(`${base}/capabilities`, 'tok0');
    assert.equal(caps0.json.ok, true);
    assert.equal(caps0.json.configured, false);
    assert.equal(caps0.json.capabilities.write, false);
    const write0 = await post(`${base}/write`, 'tok0', { proxySessionId: 's_1', conversation: { messages: [] } });
    assert.equal(write0.json.ok, false);
    assert.match(write0.json.error, /sessionSync\.command/);
  } finally {
    bridge.tsnetMobile?.stop?.();
    await new Promise((r) => bridge.server.close(r));
  }

  // 配置一个自定义适配器脚本（模拟端侧 agent 自己写的会话同步脚本）
  const adapter = path.join(root, 'adapter.mjs');
  fs.writeFileSync(
    adapter,
    `
let raw = '';
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  const req = JSON.parse(raw || '{}');
  let out = { ok: false, error: 'unknown op' };
  if (req.operation === 'capabilities') {
    out = { ok: true, capabilities: { write: true, list: true, read: true, supportsToolCalls: false } };
  } else if (req.operation === 'write') {
    out = { ok: true, localId: req.localId || 'local-' + req.proxySessionId, created: !req.localId, messageCount: req.conversation.messages.length };
  } else if (req.operation === 'list') {
    out = { ok: true, conversations: [{ localId: 'local-s_1', title: 'A', createdAt: 1, updatedAt: 2, messageCount: 1 }] };
  } else if (req.operation === 'read') {
    out = { ok: true, conversation: { localId: req.localId, title: 'A', messages: [{ role: 'user', content: 'hi' }] } };
  }
  process.stdout.write(JSON.stringify(out));
});
`,
    'utf8',
  );
  const command = `"${process.execPath}" "${adapter}"`;
  const port2 = await freePort();
  const cfg = resolveConfig(
    {
      id: 'sw1',
      token: 'tok1',
      agent: 'generic',
      port: port2,
      skillsDir: path.join(root, 'skills'),
      roots: [root],
      sessionSync: { adapter: 'custom', command, timeoutMs: 5000 },
    },
    { baseDir: dataDir },
  );
  bridge = await startBridge(cfg);
  try {
    const base = `http://127.0.0.1:${port2}/session-sync`;
    const caps = await post(`${base}/capabilities`, 'tok1');
    assert.equal(caps.json.ok, true);
    assert.equal(caps.json.capabilities.write, true);
    assert.equal(caps.json.capabilities.read, true);

    const conv = {
      proxySessionId: 's_1',
      title: '跨端会话',
      createdAt: 1,
      updatedAt: 2,
      messages: [
        { syncKey: 'k1', seq: 1, role: 'user', content: '你好', createdAt: 1 },
        { syncKey: 'k2', seq: 2, role: 'assistant', content: '你好呀', createdAt: 2 },
      ],
    };
    const w = await post(`${base}/write`, 'tok1', { mode: 'upsert', proxySessionId: 's_1', conversation: conv });
    assert.equal(w.json.ok, true);
    assert.equal(w.json.localId, 'local-s_1');
    assert.equal(w.json.created, true);
    assert.equal(w.json.messageCount, 2);

    const w2 = await post(`${base}/write`, 'tok1', { mode: 'upsert', proxySessionId: 's_1', localId: 'local-s_1', conversation: conv });
    assert.equal(w2.json.created, false);
    assert.equal(w2.json.localId, 'local-s_1');

    const list = await post(`${base}/list`, 'tok1');
    assert.equal(list.json.conversations.length, 1);
    const read = await post(`${base}/read`, 'tok1', { localId: 'local-s_1' });
    assert.equal(read.json.conversation.messages[0].content, 'hi');

    const health = await fetch(`http://127.0.0.1:${port2}/health`, {
      headers: { Authorization: 'Bearer tok1' },
    }).then((r) => r.json());
    assert.equal(health.version, '1.3.3');
    assert.equal(health.capabilities.sessionSync, true);
    assert.equal(health.sessionSync.configured, true);
    assert.equal(health.sessionSync.adapter, 'custom');
  } finally {
    bridge.tsnetMobile?.stop?.();
    await new Promise((r) => bridge.server.close(r));
  }
});
