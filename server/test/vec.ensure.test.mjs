import { test } from 'node:test';
import assert from 'node:assert/strict';

test('自动准备判定：仅 auto + 缺 dll + Windows + 开关打开 才触发', async () => {
  const { shouldAutoFetch } = await import('../src/consciousness/vecEnsure.js');
  const base = { backend: 'auto', hasDll: false, platform: 'win32', autofetch: true, env: {} };
  assert.equal(shouldAutoFetch(base), true);
  assert.equal(shouldAutoFetch({ ...base, hasDll: true }), false, '已有 dll 不下载');
  assert.equal(shouldAutoFetch({ ...base, backend: 'blob' }), false, '显式 blob 不下载');
  assert.equal(shouldAutoFetch({ ...base, platform: 'linux' }), false, '非 Windows 不下载');
  assert.equal(shouldAutoFetch({ ...base, autofetch: false }), false, '配置关闭不下载');
  assert.equal(shouldAutoFetch({ ...base, env: { SECRETARY_VEC_AUTOFETCH: '0' } }), false, '环境变量关闭不下载');
});

test('ensureVectorExtension：成功后记录时间戳；24h 内不重复下载', async () => {
  const { ensureVectorExtension } = await import('../src/consciousness/vecEnsure.js');
  const kv = new Map();
  let calls = 0;
  const store = { get: (k) => kv.get(k) ?? null, set: (k, v) => kv.set(k, v) };
  const out = await ensureVectorExtension({
    hasDllImpl: async () => calls > 0, // 下载完成后「文件出现」
    kv: store,
    execImpl: async () => {
      calls += 1;
    },
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(calls, 1);
  assert.ok(kv.get('vec.autofetch.lastAt'), '应记录尝试时间');

  const again = await ensureVectorExtension({
    hasDllImpl: async () => false, // 模拟仍未就绪，验证 24h 节流
    kv: store,
    execImpl: async () => {
      calls += 1;
    },
  });
  assert.equal(again.skipped, true, '24h 内不重复下载');
  assert.match(String(again.reason), /throttled/);
  assert.equal(calls, 1);
});

test('ensureVectorExtension：失败不抛出、记录并返回错误', async () => {
  const { ensureVectorExtension } = await import('../src/consciousness/vecEnsure.js');
  const kv = new Map();
  const out = await ensureVectorExtension({
    hasDllImpl: async () => false,
    kv: { get: (k) => kv.get(k) ?? null, set: (k, v) => kv.set(k, v) },
    execImpl: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(out.ok, false);
  assert.match(String(out.error), /boom/);
  assert.ok(kv.get('vec.autofetch.lastAt'), '失败也要记录，避免每次启动狂试');
});
