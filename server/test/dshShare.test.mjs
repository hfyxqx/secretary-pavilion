import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

function decodeShareCode(code) {
  const [b64, sum] = String(code).split('.');
  const raw = inflateRawSync(Buffer.from(b64, 'base64url'));
  const expect = crypto.createHash('sha256').update(raw).digest().subarray(0, 6).toString('base64url');
  assert.equal(sum, expect, 'checksum 必须匹配');
  return JSON.parse(raw.toString('utf8'));
}

test('DSH Go 配置分享：生成官方 profile 分享码、.dshgo 文件和深链', async () => {
  const share = await import('../src/dshShare.js');
  const out = share.buildDshProfileShare({
    baseUrl: 'http://127.0.0.1:18789/v1',
    model: 'secretary-pavilion',
    name: '秘书阁连接',
    now: new Date('2026-12-17T10:00:00.000Z'),
  });
  assert.equal(out.providerRoute, 'custom-secretary-pavilion');
  assert.equal(out.keyRef, 'CUSTOM_SECRETARY_PAVILION_API_KEY');
  assert.equal(out.filename, 'sp-dsh-secretary-pavilion.dshgo');

  const payload = decodeShareCode(out.code);
  assert.equal(payload.v, 1);
  assert.equal(payload.kind, 'profile');
  assert.equal(payload.name, '秘书阁连接');
  assert.equal(payload.created, '2026-12-17T10:00:00.000Z');
  const prov = payload.settings['llm-pi-ai'].providers['custom-secretary-pavilion'];
  assert.equal(prov.displayName, '秘书阁');
  assert.equal(prov.api, 'openai-completions');
  assert.equal(prov.baseURL, 'http://127.0.0.1:18789/v1');
  assert.equal(prov.apiKeyEnv, 'CUSTOM_SECRETARY_PAVILION_API_KEY');
  assert.deepEqual(prov.models, [{ id: 'secretary-pavilion', name: '秘书阁' }]);
  assert.ok(!JSON.stringify(payload).includes('spa_'), '分享配置不内嵌密钥');

  const file = JSON.parse(out.file);
  assert.equal(file.dshgo, 1);
  assert.equal(file.kind, 'profile');
  assert.equal(file.name, '秘书阁连接');
  assert.equal(file.code, out.code);
  assert.match(out.link, /^dshgo:\/\/share\/profile\?p=/);
  assert.equal(new URL(out.link).searchParams.get('p'), out.code);
});

test('DSH Go 配置分享：拒绝非法地址，支持自定义渠道名/模型', async () => {
  const share = await import('../src/dshShare.js');
  assert.throws(() => share.buildDshProfileShare({ baseUrl: '' }), /baseUrl/);
  assert.throws(() => share.buildDshProfileShare({ baseUrl: 'not a url' }), /baseUrl/);
  const out = share.buildDshProfileShare({
    baseUrl: 'http://100.64.1.3:18787/v1/',
    providerName: '我的秘书阁',
    model: 'soul-agent',
  });
  const payload = decodeShareCode(out.code);
  const route = Object.keys(payload.settings['llm-pi-ai'].providers)[0];
  const prov = payload.settings['llm-pi-ai'].providers[route];
  assert.equal(prov.displayName, '我的秘书阁');
  assert.equal(prov.baseURL, 'http://100.64.1.3:18787/v1');
  assert.deepEqual(prov.models, [{ id: 'soul-agent', name: '我的秘书阁' }]);
});
