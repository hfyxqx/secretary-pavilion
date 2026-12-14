import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { makeOpenclawWorkspace } from './migrationFixtures.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/import-consciousness.js', import.meta.url));

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, ...env },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.stderr.on('data', (d) => {
      err += d;
    });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

test('--plan：出 plan.json 且不写意识根', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-cli-'));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-cli-home-'));
  const ws = await makeOpenclawWorkspace(home);
  const r = await run(['--source', ws, '--plan'], { INTELLIGENT_PROXY_DATA: dataDir });
  assert.equal(r.code, 0, r.err);
  const dirs = await fs.readdir(path.join(dataDir, 'migrate'));
  assert.ok(dirs.length >= 1);
  const plan = JSON.parse(await fs.readFile(path.join(dataDir, 'migrate', dirs[0], 'plan.json'), 'utf8'));
  assert.ok(plan.items.length > 0);
  assert.ok(!(await fs.stat(path.join(dataDir, 'consciousness', 'SOUL.md')).catch(() => null)), '计划模式不得写意识根');
});

test('--rollback 不存在的 ts 时报错退出', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-cli2-'));
  const r = await run(['--rollback', '1999-01-01T00-00-00-000Z'], { INTELLIGENT_PROXY_DATA: dataDir });
  assert.notEqual(r.code, 0);
});
