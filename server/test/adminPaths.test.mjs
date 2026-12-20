import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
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

test('管理端路径接口：返回按安装位置 / 环境变量解析后的真实目录', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const { adminRoutes } = await import('../src/routes/admin.js');

  const res = fakeRes();
  const hit = await adminRoutes(fakeReq('GET'), res, new URL('http://x/v1/admin/consciousness'));
  assert.equal(hit, true);
  assert.equal(res.status, 200);
  const p = res.body.paths;
  assert.ok(p, '应返回 paths');
  assert.equal(p.dataDir, dataDir);
  assert.equal(p.configFile, path.join(dataDir, 'config.json'));
  assert.equal(p.vault, path.join(dataDir, 'wiki'));
  assert.equal(p.root, path.join(dataDir, 'consciousness'));
  assert.equal(p.db, path.join(dataDir, 'state', 'consciousness.sqlite'));
  assert.ok(path.basename(p.logsDir) === 'logs');
  assert.ok(path.isAbsolute(p.repoRoot));

  const kb = fakeRes();
  await adminRoutes(fakeReq('GET'), kb, new URL('http://x/v1/admin/consciousness/kb'));
  assert.equal(kb.status, 200);
  assert.equal(kb.body.vault, path.join(dataDir, 'wiki'));
});
