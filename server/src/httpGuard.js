import os from 'node:os';

let cachedAddrs = { at: 0, set: new Set() };

function localAddressSet() {
  const now = Date.now();
  if (now - cachedAddrs.at < 30000) return cachedAddrs.set;
  const set = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const n of list || []) {
        if (!n || !n.address) continue;
        const a = String(n.address).toLowerCase();
        set.add(a);
        if (n.family === 'IPv6' || n.family === 6) {
          set.add(`[${a}]`);
          const pct = a.indexOf('%');
          if (pct > 0) set.add(`[${a.slice(0, pct)}]`);
        } else if (a.startsWith('127.')) {
          set.add(a);
        }
      }
    }
  } catch {
    // 取不到网卡时至少保留回环地址
  }
  cachedAddrs = { at: now, set };
  return set;
}

export function hostFromHeader(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const idx = raw.indexOf(']');
    return idx > 0 ? raw.slice(0, idx + 1) : raw;
  }
  const colon = raw.indexOf(':');
  return colon >= 0 ? raw.slice(0, colon) : raw;
}

function hostAllowed(hostname, { cfg, access }) {
  if (!hostname) return false;
  if (localAddressSet().has(hostname)) return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(hostname)) return true;
  if (access) {
    if (access.tsnetActive) {
      const ip = String(access.tsnetIp || '').toLowerCase();
      const dns = String(access.tsnetDns || '').toLowerCase();
      if (ip && hostname === ip) return true;
      if (dns && hostname === dns) return true;
      if (hostname.endsWith('.ts.net')) return true;
    }
    const cf = String(access.cloudflareHost || '').toLowerCase();
    if (cf && hostname === cf) return true;
  }
  const extra = Array.isArray(cfg?.allowedHosts) ? cfg.allowedHosts : [];
  for (const h of extra) {
    const v = String(h || '').trim().toLowerCase();
    if (!v) continue;
    if (v.startsWith('*.')) {
      if (hostname.endsWith(v.slice(1))) return true;
    } else if (hostname === v) return true;
  }
  return false;
}

/**
 * 请求边界守卫（在任何路由之前）：
 * - Host 必须是本机回环/网卡地址、运行中的 tailnet/cloudflared 主机或 config.allowedHosts，防 DNS 重绑定；
 * - 带 Origin 的浏览器请求只允许来源主机也在同一白名单内，否则拒绝（并只对允许来源回显 CORS，不再通配 *）；
 * - 原生客户端与 Electron 主进程 IPC 请求没有 Origin，不受影响。
 */
export function evaluateRequestBoundary(req, opts = {}) {
  const cfg = opts.cfg || {};
  const access = opts.access || null;
  const hostname = hostFromHeader(req.headers?.host || '');
  const remote = String(req.socket?.remoteAddress || '');
  const remoteLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!hostname && !remoteLoopback) {
    return { ok: false, status: 403, error: '缺少 Host 头' };
  }
  if (hostname && !hostAllowed(hostname, { cfg, access })) {
    return { ok: false, status: 403, error: `不受信任的 Host: ${hostname}` };
  }
  let corsOrigin = '';
  const origin = req.headers?.origin;
  if (origin) {
    let u = null;
    try {
      u = new URL(String(origin));
    } catch {
      u = null;
    }
    if (!u || !/^https?:$/.test(u.protocol)) {
      return { ok: false, status: 403, error: '跨源请求被拒绝' };
    }
    if (!hostAllowed(u.hostname.toLowerCase(), { cfg, access })) {
      return { ok: false, status: 403, error: '跨源请求被拒绝' };
    }
    corsOrigin = String(origin);
  }
  return { ok: true, corsOrigin };
}
