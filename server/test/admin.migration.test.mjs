import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';
import { makeOpenclawWorkspace } from './migrationFixtures.mjs';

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

function fakeReq(method, payload) {
  const handlers = {};
  return {
    method,
    on(ev, cb) {
      handlers[ev] = cb;
      if (ev === 'data' && payload !== undefined) cb(Buffer.from(JSON.stringify(payload)));
      if (ev === 'end') cb();
    },
  };
}

test('migration 路由：sources → plan → apply 全链路', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-route-'));
  const ws = await makeOpenclawWorkspace(home);
  const { migrationRoutes } = await import('../src/routes/migration.js');

  const prev = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = path.join(home, '.openclaw');
  const res1 = fakeRes();
  const hit1 = await migrationRoutes(fakeReq('GET'), res1, new URL('http://x/v1/admin/migration/sources'));
  if (prev === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = prev;
  assert.equal(hit1, true);
  assert.equal(res1.status, 200);
  assert.equal(res1.body.sources[0].agents[0].name, '小墨');

  const res2 = fakeRes();
  const hit2 = await migrationRoutes(fakeReq('POST', { app: 'openclaw', root: ws, agent: 'main' }), res2, new URL('http://x/v1/admin/migration/plan'));
  assert.equal(hit2, true);
  assert.equal(res2.body.ok, true);
  const { planId } = res2.body;

  const res3 = fakeRes();
  const hit3 = await migrationRoutes(fakeReq('POST', { planId, ids: 'all' }), res3, new URL('http://x/v1/admin/migration/apply'));
  assert.equal(hit3, true);
  assert.equal(res3.body.ok, true);

  const hit4 = await migrationRoutes(fakeReq('GET'), fakeRes(), new URL('http://x/v1/admin/overview'));
  assert.equal(hit4, false);

  const res5 = fakeRes();
  await migrationRoutes(fakeReq('POST', { planId, ids: [1, 2] }), res5, new URL('http://x/v1/admin/migration/apply'));
  assert.equal(res5.status, 400);
});
