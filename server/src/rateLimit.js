// 轻量内存限流：按 key 记录时间窗内次数，用于失败鉴权与公开下载接口，零依赖。
export function createRateLimiter({ windowMs = 60000, max = 10, maxKeys = 5000 } = {}) {
  const buckets = new Map();

  function prune(now) {
    if (buckets.size <= maxKeys) return;
    for (const [k, v] of buckets) {
      if (!v || v.resetAt <= now) buckets.delete(k);
    }
    while (buckets.size > maxKeys) {
      const first = buckets.keys().next().value;
      buckets.delete(first);
    }
  }

  return {
    check(key, now = Date.now()) {
      const b = buckets.get(key);
      if (!b || b.resetAt <= now) return { allowed: true, retryAfterSec: 0 };
      if (b.count >= max) return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
      return { allowed: true, retryAfterSec: 0 };
    },
    fail(key, now = Date.now()) {
      const b = buckets.get(key);
      if (!b || b.resetAt <= now) buckets.set(key, { count: 1, resetAt: now + windowMs });
      else b.count += 1;
      prune(now);
    },
    reset(key) {
      buckets.delete(key);
    },
    get size() {
      return buckets.size;
    },
  };
}
