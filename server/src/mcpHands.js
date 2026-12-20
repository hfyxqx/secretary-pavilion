import os from 'node:os';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, getConfig, updateConfig } from './config.js';
import { createLogger } from './util.js';

const log = createLogger('mcp');

// id -> { spec, status: 'connected'|'connecting'|'offline', tools: [], toolMap: Map, serverInfo, lastError, connectedAt }
const hands = new Map();
let rpcSeq = 1;
let retryTimer = null;
let retryRunning = false;
let refreshTimer = null;
let refreshRunning = false;
const applying = new Set();

function safeId(v) {
  return String(v || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-');
}

/** 桥接实际监听端口以已配置的桥接地址为准（agentTokens 分配可能因历史记录漂移）。 */
function configuredBridgePort(id, fallback = 0) {
  const list = Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands : [];
  const raw = list.find((x) => x && safeId(x.id) === id);
  try {
    const u = new URL(String(raw?.url || ''));
    const p = Number(u.port);
    if (Number.isInteger(p) && p >= 1024 && p <= 65535) return p;
  } catch {
    // ignore malformed url
  }
  return fallback;
}

function handUrl(raw) {
  const u = new URL(String(raw || ''));
  if (!u.pathname || u.pathname === '/') u.pathname = '/mcp';
  return u.toString();
}

function configuredHands() {
  const list = Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || raw.enabled === false) continue;
    const id = safeId(raw.id);
    if (!id || seen.has(id)) continue;
    const urls = [];
    let remoteUrl = '';
    if (String(raw.remoteUrl || '').trim()) {
      try {
        remoteUrl = handUrl(raw.remoteUrl);
      } catch {
        // ignore malformed url
      }
    }
    for (const cand of [remoteUrl, raw.url]) {
      if (!String(cand || '').trim()) continue;
      try {
        const u = handUrl(cand);
        if (!urls.includes(u)) urls.push(u);
      } catch {
        // ignore malformed url
      }
    }
    if (!urls.length) continue;
    seen.add(id);
    out.push({
      id,
      name: String(raw.name || id),
      url: urls[0],
      urls,
      remoteUrl,
      token: String(raw.token || ''),
      timeoutMs: Math.max(1000, Number(raw.timeoutMs) || 0),
      autoApply: raw.autoApply === true,
      lastAutoApply: raw.lastAutoApply && typeof raw.lastAutoApply === 'object' ? raw.lastAutoApply : null,
    });
  }
  return out;
}

function specById(id) {
  return configuredHands().find((s) => s.id === safeId(id)) || null;
}

function rpcTimeout(spec, override) {
  return override || spec.timeoutMs || Math.max(3000, Number(getConfig().toolTimeoutMs) || 60000);
}

function parseSse(text, wantId) {
  let fallback = null;
  let buf = '';
  for (const chunk of String(text || '').split(/\r?\n/)) {
    if (chunk.startsWith('data:')) {
      buf += (buf ? '\n' : '') + chunk.slice(5).trim();
      continue;
    }
    if (chunk.trim() === '' && buf) {
      try {
        const obj = JSON.parse(buf);
        if (obj && typeof obj === 'object' && obj.id === wantId) return obj;
        if (!fallback && obj && typeof obj === 'object') fallback = obj;
      } catch {
        // ignore
      }
      buf = '';
    }
  }
  if (buf) {
    try {
      const obj = JSON.parse(buf);
      if (obj && typeof obj === 'object' && obj.id === wantId) return obj;
      if (!fallback && obj && typeof obj === 'object') fallback = obj;
    } catch {
      // ignore
    }
  }
  return fallback;
}

async function rpc(entry, spec, method, params, { timeoutMs = 8000, notification = false } = {}) {
  const id = notification ? undefined : rpcSeq++;
  const body = { jsonrpc: '2.0', method };
  if (!notification) body.id = id;
  if (params !== undefined) body.params = params;
  const url = entry?.activeUrl || spec.url;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (spec.token) headers.Authorization = `Bearer ${spec.token}`;
  if (entry?.sessionId) headers['Mcp-Session-Id'] = entry.sessionId;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    throw new Error(e.name === 'AbortError' ? `连接超时（${method}）` : `连接失败: ${e.message}`);
  }
  try {
    const sid = res.headers.get('mcp-session-id');
    if (sid && entry) entry.sessionId = sid;
    if (notification && (res.status === 202 || res.ok)) return null;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
    }
    if (res.status === 202) return null;
    const ct = String(res.headers.get('content-type') || '');
    let msg;
    if (ct.includes('text/event-stream')) {
      msg = parseSse(await res.text(), id);
    } else {
      const text = await res.text();
      try {
        const parsed = JSON.parse(text || '{}');
        msg = Array.isArray(parsed) ? parsed.find((x) => x?.id === id) || parsed[0] : parsed;
      } catch {
        throw new Error(`返回不是合法 JSON: ${text.slice(0, 120)}`);
      }
    }
    if (msg?.error) throw new Error(msg.error.message || JSON.stringify(msg.error));
    if (!msg || !('result' in msg)) throw new Error(`MCP 响应缺少 result（${method}）`);
    return msg.result;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBridgeHealth(spec, urlOverride) {
  try {
    const u = new URL(urlOverride || spec.url);
    u.pathname = '/health';
    u.search = '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    let res;
    try {
      res = await fetch(u, {
        headers: spec.token ? { Authorization: `Bearer ${spec.token}` } : {},
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

export async function refreshBridgeHealths() {
  await Promise.all(
    configuredHands().map(async (spec) => {
      const h = hands.get(spec.id);
      if (!h || h.status !== 'connected') return;
      const health = await fetchBridgeHealth(spec, h.activeUrl || spec.url);
      h.bridgeHealth = health;
      if (spec.remoteUrl && h.activeUrl !== spec.remoteUrl && health?.tsnetMobile?.ready === true) {
        await connectHand(spec);
      }
      if (health?.tsnetMobile?.ready === true) {
        void maybeAutoApply(spec.id).catch(() => {});
      }
    }),
  );
}

export async function connectHand(spec) {
  const id = safeId(spec.id);
  const cur = hands.get(id) || { spec };
  cur.spec = spec;
  cur.status = 'connecting';
  cur.lastError = '';
  hands.set(id, cur);
  const urls = Array.isArray(spec.urls) && spec.urls.length ? spec.urls : [spec.url];
  let lastErr = '';

  const attempt = async (url) => {
    const view = { ...cur, activeUrl: url, sessionId: '' };
    const init = await rpc(view, spec, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'secretary-pavilion', version: '1.0.0' },
    }, { timeoutMs: Math.min(4000, rpcTimeout(spec)) });
    await rpc(view, spec, 'notifications/initialized', undefined, { notification: true, timeoutMs: 4000 }).catch(() => {});
    const listed = await rpc(view, spec, 'tools/list', {}, { timeoutMs: 8000 });
    const tools = (Array.isArray(listed?.tools) ? listed.tools : [])
      .filter((t) => t && typeof t.name === 'string' && t.name.trim())
      .map((t) => ({
        name: String(t.name).trim(),
        description: String(t.description || ''),
        inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
      }));
    const health = await fetchBridgeHealth(spec, url);
    cur.activeUrl = url;
    cur.sessionId = view.sessionId || '';
    cur.tools = tools;
    cur.toolMap = new Map(tools.map((t) => [t.name, t]));
    cur.serverInfo = init?.serverInfo || null;
    cur.bridgeHealth = health;
    cur.status = 'connected';
    cur.connectedAt = Date.now();
    cur.lastError = '';
    log.info(`MCP 手 ${id} 已连接（${tools.length} 个工具）${cur.serverInfo?.name ? ` · ${cur.serverInfo.name}` : ''}`);
    // 桥接连上后：先自动装默认技能（书架里有的，走 install_skill 通道），再补发离线期间积压的技能传送
    void import('./skills/deliver.js')
      .then(async (d) => {
        const auto = await d.autoInstallDefaultSkills(id).catch(() => []);
        for (const a of auto) {
          if (a.status === 'done') log.info(`默认技能已随桥接连上自动安装 ${id}/${a.skill}`);
          else if (a.status !== 'pending') log.warn(`默认技能自动安装未成功 ${id}/${a.skill}: ${a.error || a.status}`);
        }
        await d.drainPendingDeliveries().catch(() => []);
      })
      .catch(() => {});
    return { ok: true, tools: tools.length };
  };

  for (const url of urls) {
    try {
      const res = await attempt(url);
      // 第二波远程助手已就绪时，MCP 固定走远程转发地址，不留在局域网
      if (spec.remoteUrl && url !== spec.remoteUrl && cur.bridgeHealth?.tsnetMobile?.ready === true) {
        try {
          return await attempt(spec.remoteUrl);
        } catch {
          // 远程转发暂时不可用，先保留局域网连接
        }
      }
      return res;
    } catch (e) {
      lastErr = e.message;
    }
  }
  cur.status = 'offline';
  cur.tools = [];
  cur.toolMap = new Map();
  cur.bridgeHealth = null;
  cur.lastError = lastErr || '连接失败';
  log.warn(`MCP 手 ${id} 连接失败: ${cur.lastError}`);
  return { ok: false, error: cur.lastError };
}

async function ensureConnected(handId) {
  const id = safeId(handId);
  let entry = hands.get(id);
  if (entry?.status === 'connected') return entry;
  const spec = entry?.spec || specById(id);
  if (!spec) return null;
  await connectHand(spec);
  entry = hands.get(id);
  return entry?.status === 'connected' ? entry : null;
}

let discoverRunning = false;
let lastDiscoverAt = 0;

function lanPrefixes() {
  const nets = os.networkInterfaces();
  const own = new Set();
  const prefixes = new Set();
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (!n || n.family !== 'IPv4' || n.internal || !n.address) continue;
      own.add(n.address);
      const parts = String(n.address).split('.');
      if (parts.length === 4) prefixes.add(`${parts[0]}.${parts[1]}.${parts[2]}.`);
    }
  }
  return { prefixes: [...prefixes], own };
}

function probeLanPort(ip, port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: ip, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

async function scanPortHosts(ips, port, concurrency = 128) {
  const open = [];
  let idx = 0;
  const worker = async () => {
    while (idx < ips.length) {
      const ip = ips[idx++];
      if (await probeLanPort(ip, port)) open.push(ip);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ips.length || 1) }, worker));
  return open;
}

async function fetchBridgeIdentity(ip, port, token) {
  try {
    const r = await fetch(`http://${ip}:${port}/health`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(1200),
    });
    if (!r.ok) return null;
    const j = await r.json();
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

/**
 * 局域网自动发现已装好的 MCP 桥接：按每个 agent 分配的 bridgePort 扫描当前网段，
 * 用 /health 校验 id 与专属口令通过后自动写入 mcpHands 配置并连接。
 */
export async function autoDiscoverHands({ force = false } = {}) {
  if (discoverRunning) return { ok: false, running: true };
  const now = Date.now();
  if (!force && now - lastDiscoverAt < 15000) return { ok: true, skipped: true };
  discoverRunning = true;
  lastDiscoverAt = now;
  try {
    const agentTokens = await import('./agentTokens.js');
    const map = await agentTokens.loadAgentTokens();
    const cfg = getConfig();
    const list = Array.isArray(cfg.mcpHands) ? cfg.mcpHands.slice() : [];
    const configured = new Map(list.map((x) => [safeId(x?.id), x]));
    const targets = [];
    for (const rec of Object.values(map || {})) {
      if (!rec || !rec.id || !rec.token) continue;
      const id = safeId(rec.id);
      if (!id) continue;
      const cur = configured.get(id);
      if (cur && cur.enabled !== false && hands.get(id)?.status === 'connected') continue;
      const port = Number(rec.bridgePort);
      if (!Number.isInteger(port) || port < 1024) continue;
      targets.push({ id, name: rec.name || id, token: rec.token, port, cur });
    }
    if (!targets.length) return { ok: true, found: [] };
    const { prefixes, own } = lanPrefixes();
    if (!prefixes.length) return { ok: true, found: [] };
    const ips = [];
    for (const p of prefixes) {
      for (let i = 1; i < 255; i++) {
        const ip = `${p}${i}`;
        if (!own.has(ip)) ips.push(ip);
      }
    }
    const found = [];
    for (const t of targets) {
      const openIps = await scanPortHosts(ips, t.port);
      for (const ip of openIps) {
        const info = await fetchBridgeIdentity(ip, t.port, t.token);
        if (!info || safeId(info.id) !== t.id) continue;
        const url = `http://${ip}:${t.port}/mcp`;
        if (t.cur) {
          if (String(t.cur.url || '') !== url || t.cur.enabled === false) {
            t.cur.url = url;
            t.cur.enabled = true;
            await updateConfig({ mcpHands: list }).catch(() => {});
            log.info(`自动更新 MCP 桥接地址 ${t.id}: ${url}`);
          }
        } else {
          const entry = { id: t.id, name: t.name, url, token: t.token, enabled: true };
          list.push(entry);
          configured.set(t.id, entry);
          await updateConfig({ mcpHands: list }).catch(() => {});
          log.info(`自动发现 MCP 桥接 ${t.id}: ${url}`);
        }
        found.push({ id: t.id, url });
        break;
      }
    }
    for (const f of found) {
      const spec = specById(f.id);
      if (spec) await connectHand(spec).catch(() => {});
    }
    return { ok: true, found };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  } finally {
    discoverRunning = false;
  }
}

export async function initMcpHs() {
  const specs = configuredHands();
  await Promise.all(specs.map((spec) => connectHand(spec)));
  for (const spec of specs) void maybeAutoApply(spec.id).catch(() => {});
  // 掉线的端每 30 秒后台重连一次；已连接的由调用时失败再退化重连
  if (!retryTimer) {
    retryTimer = setInterval(() => {
      if (retryRunning) return;
      retryRunning = true;
      (async () => {
        for (const spec of configuredHands()) {
          const cur = hands.get(spec.id);
          if (!cur || cur.status === 'offline') {
            await connectHand(spec);
          } else if (spec.remoteUrl && cur.status === 'connected' && cur.activeUrl !== spec.remoteUrl) {
            const health = await fetchBridgeHealth(spec, cur.activeUrl);
            cur.bridgeHealth = health;
            if (health?.tsnetMobile?.ready === true) await connectHand(spec);
          }
          await maybeAutoApply(spec.id).catch(() => {});
        }
        if ([...hands.values()].some((h) => h.status !== 'connected')) {
          await autoDiscoverHands({ force: true }).catch(() => {});
        }
      })()
        .catch(() => {})
        .finally(() => {
          retryRunning = false;
        });
    }, 30000);
    if (retryTimer.unref) retryTimer.unref();
  }
  // 健康与只读探测放到后台低频刷新（60 秒），管理端 GET /v1/admin/mcp-hands 只读缓存
  if (!refreshTimer) {
    refreshTimer = setInterval(() => {
      if (refreshRunning) return;
      refreshRunning = true;
      (async () => {
        await refreshBridgeHealths().catch(() => {});
        await refreshHandProbes().catch(() => {});
      })()
        .catch(() => {})
        .finally(() => {
          refreshRunning = false;
        });
    }, 60000);
    if (refreshTimer.unref) refreshTimer.unref();
  }
  return getMcpHandsStatus();
}

export async function refreshMcpHs() {
  const specs = configuredHands();
  for (const spec of specs) await connectHand(spec);
  for (const spec of specs) void maybeAutoApply(spec.id).catch(() => {});
  return getMcpHandsStatus();
}

export function stopMcpHs() {
  if (retryTimer) clearInterval(retryTimer);
  retryTimer = null;
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  hands.clear();
}

let latestVersionCache = null;

/** 仓库内最新桥接部件版本（读 bridge/bridge.mjs 的 VERSION 常量，进程内只读一次）。 */
export function bridgeLatestVersion() {
  if (latestVersionCache !== null) return latestVersionCache;
  try {
    const content = fs.readFileSync(path.join(REPO_ROOT, 'bridge', 'bridge.mjs'), 'utf8');
    latestVersionCache = /const VERSION = '([^']+)'/.exec(content)?.[1] || '';
  } catch {
    latestVersionCache = '';
  }
  return latestVersionCache;
}

export function getMcpHandsStatus() {
  const specs = configuredHands();
  const configuredIds = new Set(specs.map((s) => s.id));
  return specs.map((spec) => {
    const h = hands.get(spec.id);
    return {
      id: spec.id,
      name: spec.name,
      url: h?.activeUrl || spec.url,
      status: h?.status || 'offline',
      toolCount: h?.tools?.length || 0,
      tools: (h?.tools || []).map((t) => t.name),
      serverInfo: h?.serverInfo || null,
      bridgeVersion: h?.serverInfo?.version || h?.bridgeHealth?.version || '',
      bridgeHealth: h?.bridgeHealth || null,
      tsnetMobile: h?.bridgeHealth?.tsnetMobile || null,
      probe: h?.probe || null,
      autoApply: spec.autoApply,
      lastAutoApply: spec.lastAutoApply,
      lastError: h?.lastError || '',
      connectedAt: h?.connectedAt || null,
    };
  }).concat(
    [...hands.entries()]
      .filter(([id]) => !configuredIds.has(id))
      .map(([id, h]) => ({
        id,
        name: h.spec?.name || id,
        status: h.status,
        toolCount: 0,
        tools: [],
        bridgeVersion: h.serverInfo?.version || h.bridgeHealth?.version || '',
      })),
  );
}

/** OpenAI tools 定义：MCP 手的工具同样用 <手id>__<原工具名> 暴露给模型；allowed 为 null 时全量。 */
/** 让桥接只读探测宿主系统/架构/可写配置（结果存在手状态里，供管理端与第二波选型）。 */
export async function probeEnvironmentViaMcp(endId) {
  const id = safeId(endId);
  const entry = await ensureConnected(id);
  if (!entry) return { ok: false, error: `MCP 手未连接: ${id}` };
  if (!entry.toolMap.has('probe_environment')) {
    return { ok: false, error: `MCP 手 ${id} 的桥接不支持 probe_environment（请更新第一波桥接包）` };
  }
  const out = await callMcpTool(id, 'probe_environment', {}, { timeoutMs: 10000 });
  if (out.ok) entry.probe = out.result;
  return out;
}

export async function refreshHandProbes() {
  await Promise.all(
    configuredHands().map(async (spec) => {
      const h = hands.get(spec.id);
      if (!h || h.status !== 'connected' || !h.toolMap?.has('probe_environment')) return;
      const out = await callMcpTool(spec.id, 'probe_environment', {}, { timeoutMs: 6000 });
      if (out.ok) h.probe = out.result;
    }),
  );
}

/** 第二波：按探测结果选择平台/适配器，让已连接桥接自行下载并启用远程助手。 */
export async function pushHelper(endId, { writeConfig = false, authKey = '' } = {}) {
  const helperAuthKey = String(authKey || '').trim();
  const id = safeId(endId);
  const entry = await ensureConnected(id);
  if (!entry) return { ok: false, error: `MCP 手未连接: ${id}` };
  if (!entry.toolMap.has('install_remote_helper')) {
    return { ok: false, error: `MCP 手 ${id} 的桥接不支持 install_remote_helper（请更新第一波桥接包）` };
  }
  let probe = entry.probe;
  if (!probe) {
    const pr = await probeEnvironmentViaMcp(id);
    if (!pr.ok) return pr;
    probe = pr.result;
  }
  const platformKey = String(probe.platformKey || `${probe.platform || process.platform}-${probe.arch || process.arch}`).trim();
  const mcpSetup = await import('./mcpSetup.js');
  const fs = await import('node:fs');
  const bin = mcpSetup.helperBinaryPath(platformKey);
  if (!bin || !fs.existsSync(bin)) {
    return {
      ok: false,
      error: `没有 ${platformKey} 版远程助手二进制（当前可用: ${mcpSetup.availableHelperPlatforms().join(', ') || '无'}）`,
    };
  }
  const adapter = writeConfig ? String(probe.recommendedAdapter || '').trim() : '';
  if (writeConfig && !adapter) {
    return { ok: false, error: '探测不到可自动改写的配置适配器，只能推送仅隧道版（writeConfig=false）' };
  }
  const remoteHost = await mcpSetup.tailnetRemoteHost();
  if (!remoteHost) {
    return { ok: false, error: '电脑端内置 Tailscale 未就绪，先在管理端「远程访问」启用后再推送远程助手' };
  }
  const cfg = getConfig();
  const remotePort = Number(cfg.port) || 18787;
  const agentTokens = await import('./agentTokens.js');
  await agentTokens.ensureAgentToken({ id });
  const { bridgePort: allocatedBridgePort, mobilePort, forwardPort } = await agentTokens.ensureAgentPorts(id);
  const bridgePort = configuredBridgePort(id, allocatedBridgePort);
  const lan = mcpSetup.lanAddress();
  const hostname = `sp-${id}`.slice(0, 63);
  const helperCode = mcpSetup.issueDownloadCode({ endId: id, platform: platformKey, wave: 'helper' });
  const url = `http://${lan}:${remotePort}/v1/mcp-bridge/helper?code=${encodeURIComponent(helperCode)}`;
  const call = await callMcpTool(
    id,
    'install_remote_helper',
    { url, remoteHost, remotePort, localPort: mobilePort, hostname, adapter, ...(helperAuthKey ? { authKey: helperAuthKey } : {}) },
    { timeoutMs: 120000 },
  );
  if (!call.ok) return call;
  await saveTailnetForward(id, { hostname, bridgePort, forwardPort });
  // 带自动改配置版：登记待下发，等 Tailscale 登录就绪后由 maybeAutoApply 执行，避免刚改完地址还没登录就断联
  const applyPending = Boolean(writeConfig && adapter);
  await patchHandConfig(id, {
    autoApply: applyPending,
    ...(applyPending ? { lastAutoApply: null } : {}),
  }).catch(() => {});
  return {
    ...call,
    result: {
      ...(call.result || {}),
      platformKey,
      adapter,
      writeConfig: Boolean(adapter),
      localPort: mobilePort,
      forwardPort,
      applied: false,
      applyPending,
      applyError: '',
    },
  };
}

/** 移除一手的桥接配置并断开运行态（后台重连随之停止），同步电脑侧转发表。 */
export async function removeHandConfig(endId) {
  const id = safeId(endId);
  if (!id) return false;
  const list = Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands.slice() : [];
  const next = list.filter((x) => !x || safeId(x.id) !== id);
  const changed = next.length !== list.length;
  if (changed) await updateConfig({ mcpHands: next });
  hands.delete(id);
  if (changed) {
    const access = await import('./access.js');
    await access.syncTsnetForwards().catch(() => {});
  }
  return changed;
}

async function patchHandConfig(id, patch) {
  const list = Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands.slice() : [];
  const idx = list.findIndex((x) => x && safeId(x.id) === id);
  if (idx < 0) return null;
  list[idx] = { ...list[idx], ...patch };
  await updateConfig({ mcpHands: list });
  return list[idx];
}

/** 记录该手的 tailnet 反向转发信息，并同步到电脑侧 tsnet 助手的转发表。 */
async function saveTailnetForward(id, { hostname, bridgePort, forwardPort }) {
  const cfg = getConfig();
  const list = Array.isArray(cfg.mcpHands) ? cfg.mcpHands.slice() : [];
  const idx = list.findIndex((x) => x && safeId(x.id) === id);
  if (idx < 0) return;
  list[idx] = {
    ...list[idx],
    tailnetHost: hostname,
    tailnetPort: bridgePort,
    forwardPort,
    remoteUrl: `http://127.0.0.1:${forwardPort}/mcp`,
  };
  await updateConfig({ mcpHands: list });
  const access = await import('./access.js');
  await access.syncTsnetForwards().catch(() => {});
}

export function mcpToolDefs({ allowed = null } = {}) {
  const defs = [];
  for (const spec of configuredHands()) {
    if (allowed && !allowed.has(spec.id)) continue;
    const h = hands.get(spec.id);
    if (h?.status !== 'connected') continue;
    for (const t of h.tools) {
      defs.push({
        type: 'function',
        function: {
          name: `${spec.id}__${t.name}`,
          description: `[执行端: ${spec.id}] ${t.description || ''}`.trim(),
          parameters: t.inputSchema || { type: 'object', properties: {} },
        },
      });
    }
  }
  return defs;
}

export function isMcpHand(id) {
  const h = hands.get(safeId(id));
  return h?.status === 'connected';
}

export function isMcpConfigured(id) {
  return Boolean(specById(id));
}

/** 取某只手当前可用的桥接地址与专属口令（用于桥接直连的原始文件流接口）。 */
export function getHandEndpoint(id) {
  const target = safeId(id);
  const rawList = Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands : [];
  const raw = rawList.find((x) => x && safeId(x.id) === target);
  if (!raw) return null;
  const h = hands.get(target);
  const spec = specById(target);
  let url = h?.activeUrl || spec?.url || raw.remoteUrl || raw.url;
  try {
    url = handUrl(url);
  } catch {
    return null;
  }
  return { url, token: String(raw.token || '') };
}

/** 当前手桥接的能力/版本快照（来自 /health 与 initialize serverInfo）。 */
export function getHandBridgeMeta(id) {
  const target = safeId(id);
  const h = hands.get(target);
  const health = h?.bridgeHealth || null;
  return {
    version: String(h?.serverInfo?.version || health?.version || ''),
    fsRawContained: health?.fsRawContained === true,
    allowArbitraryPaths: health?.allowArbitraryPaths === true,
    configVersion: Number(health?.configVersion) || 0,
    capabilities: health?.capabilities && typeof health.capabilities === 'object' ? health.capabilities : null,
  };
}

/** 该手配置的桥接地址是否在本机（电脑本机跑着的 agent 软件）。 */
export function isLocalConfiguredHand(id) {
  const target = safeId(id);
  const list = Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands : [];
  const raw = list.find((x) => x && safeId(x.id) === target);
  if (!raw) return false;
  try {
    const u = new URL(String(raw.url || raw.remoteUrl || ''));
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

export function hasMcpTool(handId, toolName) {
  const h = hands.get(safeId(handId));
  return h?.status === 'connected' && h.toolMap.has(toolName);
}

function extractText(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  return parts
    .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n');
}

/** 调用某只 MCP 手上的工具，返回与端执行器一致的 { ok:true, result } / { ok:false, error }。 */
export async function callMcpTool(handId, toolName, args = {}, { timeoutMs } = {}) {
  const id = safeId(handId);
  let entry = await ensureConnected(id);
  if (!entry) return { ok: false, error: `MCP 手未连接: ${id}` };
  try {
    const result = await rpc(entry, entry.spec, 'tools/call', { name: toolName, arguments: args }, {
      timeoutMs: rpcTimeout(entry.spec, timeoutMs),
    });
    const text = extractText(result);
    if (result?.isError) return { ok: false, error: text || 'MCP 工具执行失败' };
    if (!text) return { ok: true, result: result ?? null };
    try {
      return { ok: true, result: JSON.parse(text) };
    } catch {
      return { ok: true, result: text };
    }
  } catch (e) {
    // 连接可能断了：标记离线，下次调用会重连
    if (/连接失败|连接超时|HTTP 401|HTTP 5\d\d|fetch failed|ECONNREFUSED/i.test(String(e.message))) {
      entry.status = 'offline';
      entry.bridgeHealth = null;
      entry.lastError = e.message;
    }
    return { ok: false, error: e.message };
  }
}

/** 通过 MCP 桥接把技能文件推进目标手的技能目录。 */
export async function installSkillViaMcp(endId, { skill, files } = {}, { timeoutMs } = {}) {
  const id = safeId(endId);
  const entry = await ensureConnected(id);
  if (!entry) return { ok: false, error: `MCP 手未连接: ${id}` };
  if (!entry.toolMap.has('install_skill')) return { ok: false, error: `MCP 手 ${id} 没有 install_skill 工具` };
  return callMcpTool(id, 'install_skill', { skill, files }, { timeoutMs: timeoutMs || 60000 });
}

/** 让桥接按自身配置改写所属 agent 的模型配置（如 Hermes config.yaml）。 */
export async function applyConnectionViaMcp(endId) {
  const id = safeId(endId);
  const entry = await ensureConnected(id);
  if (!entry) return { ok: false, error: `MCP 手未连接: ${id}` };
  if (!entry.toolMap.has('apply_connection')) {
    return { ok: false, error: `MCP 手 ${id} 的桥接不支持 apply_connection（请重新生成并更新桥接包）` };
  }
  return callMcpTool(id, 'apply_connection', {}, { timeoutMs: 15000 });
}

/** 下发模型配置并记录结果：清掉挂起的自动下发标记，结果写回手配置供管理端展示。 */
export async function applyConnectionWithTracking(endId) {
  const id = safeId(endId);
  if (applying.has(id)) return { ok: false, error: '这只手正在下发配置，请稍后再试' };
  applying.add(id);
  try {
    const out = await applyConnectionViaMcp(id);
    const ok = Boolean(out?.ok && out.result?.ok !== false);
    const error = ok ? '' : String(out?.result?.error || out?.error || '自动改模型配置失败');
    await patchHandConfig(id, {
      autoApply: false,
      lastAutoApply: {
        ok,
        error,
        at: Date.now(),
        ...(ok && out?.result?.baseUrl ? { baseUrl: out.result.baseUrl } : {}),
      },
    }).catch(() => {});
    return out;
  } finally {
    applying.delete(id);
  }
}

/** 推送时登记的自动下发：等 Tailscale 登录就绪（tsnetMobile.ready）后执行一次。 */
export async function maybeAutoApply(endId) {
  const id = safeId(endId);
  const raw = (Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands : []).find((x) => x && safeId(x.id) === id);
  if (!raw || raw.autoApply !== true) return { attempted: false };
  const h = hands.get(id);
  if (!h || h.status !== 'connected' || h.bridgeHealth?.tsnetMobile?.ready !== true) return { attempted: false, pending: true };
  if (applying.has(id)) return { attempted: false, pending: true };
  const out = await applyConnectionWithTracking(id);
  const ok = Boolean(out?.ok && out.result?.ok !== false);
  log.info(`自动下发模型配置 ${id}${ok ? '完成' : `失败: ${out?.result?.error || out?.error || '未知原因'}`}`);
  return { attempted: true, ok };
}

/** 经桥接的 HTTP 控制端点（不走 MCP 工具，桥接部件卸载后仍可用）。 */
async function bridgeControl(endId, pathname, body = {}) {
  const id = safeId(endId);
  const ep = getHandEndpoint(id);
  if (!ep) return { ok: false, error: `找不到手端点配置: ${id}` };
  let url;
  try {
    const u = new URL(ep.url);
    u.pathname = pathname;
    u.search = '';
    url = u;
  } catch {
    return { ok: false, error: `桥接地址无效: ${ep.url}` };
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ep.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text().catch(() => '');
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // ignore
    }
    if (!res.ok || !json?.ok) {
      return { ok: false, error: json?.error || `桥接返回 HTTP ${res.status}${text ? `：${text.slice(0, 160)}` : ''}` };
    }
    return { ok: true, result: json };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 更新远程桥接部件：把本仓库最新的 bridge.mjs 写到目标桥接并恢复全部工具。 */
export async function updateBridgeComponent(endId) {
  const id = safeId(endId);
  let content = '';
  try {
    content = fs.readFileSync(path.join(REPO_ROOT, 'bridge', 'bridge.mjs'), 'utf8');
  } catch (e) {
    return { ok: false, error: `读取本机桥接脚本失败：${e?.message || e}` };
  }
  const fileVersion = bridgeLatestVersion();
  const out = await bridgeControl(id, '/bridge-component/update', { content });
  if (!out.ok) {
    if (/not found/i.test(String(out.error || ''))) {
      return { ok: false, error: '远端桥接版本过旧，没有在线更新接口（not found）；需要手动更新一次桥接部件' };
    }
    return out;
  }
  const spec = specById(id);
  if (spec) await connectHand(spec).catch(() => {});
  const updated = out.result?.updated === true;
  const runningVersion = hands.get(id)?.serverInfo?.version || '';
  const restartRequired =
    out.result?.restartRequired === true ||
    (Boolean(fileVersion) && Boolean(runningVersion) && runningVersion !== fileVersion);
  let message;
  if (updated) {
    message = restartRequired
      ? `更新成功：桥接部件已写入 v${fileVersion || '?'}，重启桥接/客户端插件后生效`
      : `更新成功：桥接部件已是 v${fileVersion || '?'} 并已恢复工具`;
  } else if (restartRequired) {
    message = `桥接部件文件已是最新 v${fileVersion || '?'}，但远端仍在运行旧版 ${runningVersion || '?'}，重启桥接/客户端插件后生效`;
  } else {
    message = `桥接部件已是最新（v${fileVersion || runningVersion || '?'}）并已恢复工具`;
  }
  return {
    ok: true,
    message,
    result: {
      ...(out.result && typeof out.result === 'object' ? out.result : {}),
      updated,
      restartRequired,
      version: fileVersion,
      runningVersion,
    },
    hands: getMcpHandsStatus(),
  };
}

/** 卸载远程桥接部件：只保留远程消息（隧道）与传文件（/fs/raw），关闭 MCP 工具与后续桥接功能。 */
export async function uninstallBridgeComponent(endId) {
  const id = safeId(endId);
  const out = await bridgeControl(id, '/bridge-component/uninstall', {});
  if (!out.ok) return out;
  const spec = specById(id);
  if (spec) await connectHand(spec).catch(() => {});
  return { ok: true, result: out.result, hands: getMcpHandsStatus() };
}

export function mcpHasInstallSkill(endId) {
  const h = hands.get(safeId(endId));
  return Boolean(h?.status === 'connected' && h.toolMap?.has('install_skill'));
}
