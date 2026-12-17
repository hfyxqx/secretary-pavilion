import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { useTempData } from './helpers.mjs';

const dataDir = useTempData();

test('桥接 Hermes 技能目录：HERMES_HOME 默认目录与配置错配告警', async () => {
  const { resolveConfig } = await import('../../bridge/bridge.mjs');
  const prev = process.env.HERMES_HOME;
  const home = path.join(dataDir, 'hermes-home');
  process.env.HERMES_HOME = home;
  try {
    const def = resolveConfig({ id: 'hermes', agent: 'hermes', host: '127.0.0.1', port: 0 });
    assert.equal(def.skillsDir, path.join(home, 'skills'));
    assert.ok(!def.skillsDirWarning);
    assert.ok(def.roots.some((r) => path.resolve(r) === path.resolve(path.join(home, 'skills'))));
    const wrong = resolveConfig({ id: 'hermes', agent: 'hermes', skillsDir: '~/.hermes/skills' });
    assert.ok(wrong.skillsDirWarning && wrong.skillsDirWarning.includes(path.join(home, 'skills')));
  } finally {
    if (prev === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prev;
  }
});
