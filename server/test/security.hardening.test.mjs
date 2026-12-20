import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

test('限流器：时间窗内超过上限拒绝并给出重试秒数，窗口过后恢复，reset 立即解除', async () => {
  const { createRateLimiter } = await import('../src/rateLimit.js');
  const limiter = createRateLimiter({ windowMs: 60000, max: 3 });
  const t0 = 1000000;
  for (let i = 0; i < 3; i += 1) {
    assert.equal(limiter.check('k', t0).allowed, true);
    limiter.fail('k', t0);
  }
  const blocked = limiter.check('k', t0 + 1000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);
  assert.equal(limiter.check('other', t0 + 1000).allowed, true, '不同 key 互不影响');
  assert.equal(limiter.check('k', t0 + 61000).allowed, true, '窗口过期后恢复');
  limiter.fail('k', t0 + 61000);
  limiter.reset('k');
  assert.equal(limiter.check('k', t0 + 61000).allowed, true);
});

test('zip 解压：声明大小被伪造的压缩条目被拒绝，实际总量受 maxTotalBytes 约束', async () => {
  const { buildZip, openZipBuffer } = await import('../src/skills/zip.js');
  const big = Buffer.alloc(200000, 0x61);
  const zip = buildZip([{ name: 'big.txt', data: big }]);
  // buildZip 单条目：本地头在 0，中央目录在 EOCD 给出的偏移；把两处 uncompressed size 伪造成 50
  const eocd = zip.length - 22;
  const cdOffset = zip.readUInt32LE(eocd + 16);
  zip.writeUInt32LE(50, 22);
  zip.writeUInt32LE(50, cdOffset + 24);
  const reader = openZipBuffer(zip);
  assert.throws(() => reader.read('big.txt'), /大小与声明不符|解压失败/, '伪造声明大小的 zip 不得被解压出来');

  const normal = buildZip([{ name: 'mid.txt', data: Buffer.alloc(1000, 0x62) }]);
  assert.throws(() => openZipBuffer(normal, { maxTotalBytes: 500 }), /过大/);
});

test('agent 口令：默认不暴露也不能执行核心文档写入；跨手工具缺省拒绝', async () => {
  await loadTempConfig(dataDir);
  const { buildToolDefs } = await import('../src/tools.js');
  const agentDefs = buildToolDefs({ endId: 'phone', allowedHands: [], isAgent: true });
  assert.equal(agentDefs.some((d) => d.function?.name === 'proxy__core_write'), false, 'agent 回合隐藏 core_write');
  assert.ok(agentDefs.some((d) => d.function?.name === 'proxy__core_read'), '读取核心文档仍可用');
  const adminDefs = buildToolDefs({ endId: 'phone', allowedHands: [], isAgent: false });
  assert.ok(adminDefs.some((d) => d.function?.name === 'proxy__core_write'));

  const { executeProxyTool } = await import('../src/proxyTools.js');
  const write = await executeProxyTool(
    'proxy__core_write',
    { file: 'SOUL.md', content: 'hacked', mode: 'replace' },
    { endId: 'phone', isAgent: true },
  );
  assert.equal(write.ok, false);

  const transfer = await executeProxyTool(
    'proxy__transfer_file',
    { fromEnd: 'pc', toEnd: 'phone', fromPath: 'a', toPath: 'b' },
    {},
  );
  assert.equal(transfer.ok, false, '没有本轮授权手集合时跨手传文件默认拒绝');
  const status = await executeProxyTool('proxy__transfer_status', {}, {});
  assert.equal(status.ok, false, '没有本轮授权手集合时传文件状态默认拒绝');
});

test('配置加固：原型污染键被过滤，旧顶层 mem0 迁移并清理，脱敏覆盖旧字段', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.mem0 = { baseUrl: 'http://legacy-mem0', apiKey: 'legacy-secret' };
  cfg.memoryProvider = 'file';
  const { updateConfig, getConfig, maskConfig } = await import('../src/config.js');
  const polluted = JSON.parse('{"baseUrl":"http://keep","__proto__":{"polluted":true}}');
  await updateConfig({ upstream: polluted });
  const next = getConfig();
  assert.equal({}.polluted, undefined, '不得污染 Object.prototype');
  assert.equal(next.upstream.polluted, undefined);
  assert.equal(next.upstream.baseUrl, 'http://keep');
  assert.equal(next.mem0, undefined, '旧顶层 mem0 清理');
  assert.equal(next.memoryProvider, undefined, '旧 memoryProvider 清理');
  assert.equal(next.consciousness.mem0.apiKey, 'legacy-secret', '旧 mem0 值迁移进 consciousness.mem0');
  assert.equal(maskConfig({ mem0: { apiKey: 'legacy-secret' } }).mem0.apiKey, '******');
});
