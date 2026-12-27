import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as access from '../access.js';
import { CONFIG_FILE, DATA_DIR, REPO_ROOT, getConfig, maskConfig, resolveUpstreamEntry, updateConfig, upstreamApiKey } from '../config.js';
import * as identity from '../identity.js';
import * as memory from '../memory/engine.js';
import { ENGINE_META, currentProvider, getEngine } from '../engines/index.js';
import * as builtinEngine from '../engines/builtin.js';
import * as archiveEngine from '../consciousness/archive.js';
import * as indexEngine from '../consciousness/index.js';
import * as schedule from '../consciousness/schedule.js';
import * as sessionNodes from '../consciousness/sessionNodes.js';
import * as transcript from '../consciousness/transcript.js';
import * as vaultEngine from '../consciousness/vault.js';
import * as prompt from '../prompt.js';
import { getSetup, updateSetup } from '../setup.js';
import { getAuthFails, getRegistry, getSession, listSessions } from '../store.js';
import { listEndTools } from '../tools.js';
import { createLogger, estimateTokens, lanAddress, readJSON, sendError, sendJSON, sha256 } from '../util.js';
import { createClientSSE } from '../sse.js';
import * as vaultStore from '../consciousness/store.js';

const log = createLogger('admin');

async function effectiveEmbeddingSnapshot() {
  const { embeddingConfig } = await import('../consciousness/embedding.js');
  const c = embeddingConfig();
  return JSON.stringify({ provider: c.provider, model: c.model, dims: c.dims, baseUrl: c.baseUrl });
}

const ALLOWED_CONFIG_KEYS = [
  'host',
  'port',
  'authToken',
  'allowedHosts',
  'upstream',
  'upstreams',
  'defaultUpstreamId',
  'mcpHands',
  'maxRounds',
  'toolTimeoutMs',
  'pollWaitSec',
  'toolResultMaxChars',
  'memoryRecallTopK',
  'unifyDebounceMs',
  'unifyMaxTokens',
  'consciousness',
  'consolidateIntervalMs',
  'contextLimit',
  'recycleBin',
];

const UNSAFE_PATCH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function stripUnsafeKeys(value, depth = 0) {
  if (depth > 8) return undefined;
  if (Array.isArray(value)) return value.map((v) => stripUnsafeKeys(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (UNSAFE_PATCH_KEYS.has(k)) continue;
      const cleaned = stripUnsafeKeys(v, depth + 1);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  }
  return value;
}

function filteredPatch(body) {
  const patch = {};
  for (const k of ALLOWED_CONFIG_KEYS) {
    if (body && Object.prototype.hasOwnProperty.call(body, k)) patch[k] = stripUnsafeKeys(body[k]);
  }
  if (patch.authToken === '******') delete patch.authToken;
  if (patch.upstream?.apiKey === '******') delete patch.upstream.apiKey;
  if (patch.consciousness?.mem0?.apiKey === '******') delete patch.consciousness.mem0.apiKey;
  if (Array.isArray(patch.mcpHands)) {
    const cur = getConfig().mcpHands || [];
    patch.mcpHands = patch.mcpHands.map((h) => {
      if (h && typeof h === 'object' && h.token === '******') {
        const old = cur.find((x) => x && x.id === h.id);
        return { ...h, token: old?.token || '' };
      }
      return h;
    });
  }
  if (Array.isArray(patch.upstreams)) {
    const cur = getConfig().upstreams || [];
    patch.upstreams = patch.upstreams.map((u) => {
      if (u && typeof u === 'object' && u.apiKey === '******') {
        const old = cur.find((x) => x && x.id === u.id);
        return { ...u, apiKey: old?.apiKey || '' };
      }
      return u;
    });
  }
  return patch;
}

const DOC_CONTENT_LIMIT = 8000;

function isPlaceholderText(t) {
  return /（空。由秘书阁在运行时整理。）|（空。由整理流程维护。）|（空。整理日志记录于此。）|（空。由智能体在运行时按自己的方式整理。）|（空。由记忆整理流程自动维护。）|（空。整理过程记录于此。）|（空。由代理记录接入的 agent 软件提示词。）/.test(
    t || '',
  );
}

function toDocStat(file, content, present, placeholder) {
  const text = content || '';
  return {
    file,
    chars: text.length,
    tokens: estimateTokens(text),
    present,
    placeholder: Boolean(placeholder),
    content: text.slice(0, DOC_CONTENT_LIMIT),
    truncated: text.length > DOC_CONTENT_LIMIT,
  };
}

export async function adminRoutes(req, res, url) {
  if (!url.pathname.startsWith('/v1/admin')) return false;

  if (url.pathname.startsWith('/v1/admin/migration/')) {
    const { migrationRoutes } = await import('./migration.js');
    if (await migrationRoutes(req, res, url)) return true;
  }

  if (url.pathname.startsWith('/v1/admin/skills')) {
    const { skillsRoutes } = await import('./skills.js');
    if (await skillsRoutes(req, res, url)) return true;
  }

  if (url.pathname.startsWith('/v1/admin/onboarding/')) {
    const { onboardingRoutes } = await import('./onboarding.js');
    if (await onboardingRoutes(req, res, url)) return true;
  }

  if (url.pathname.startsWith('/v1/admin/upstreams')) {
    const { upstreamsRoutes } = await import('./upstreams.js');
    if (await upstreamsRoutes(req, res, url)) return true;
  }

  if (url.pathname.startsWith('/v1/admin/vault-adapters')) {
    const { vaultAdaptersRoutes } = await import('./vaultAdapters.js');
    if (await vaultAdaptersRoutes(req, res, url)) return true;
  }

  if (url.pathname.startsWith('/v1/admin/recycle-bin')) {
    const { recycleRoutes } = await import('./recycle.js');
    if (await recycleRoutes(req, res, url)) return true;
  }

  if (url.pathname === '/v1/admin/overview' && req.method === 'GET') {
    const registry = getRegistry();
    const now = Date.now();
    const ends = {};
    for (const [id, e] of Object.entries(registry.ends || {})) {
      ends[id] = { name: e.name, lastSeen: e.lastSeen, online: now - (e.lastSeen || 0) < 90000 };
    }
    const sessions = await listSessions();
    sendJSON(res, 200, {
      ok: true,
      uptime: process.uptime(),
      config: maskConfig(getConfig()),
      ends,
      tools: listEndTools(),
      sessionCount: sessions.length,
      recentSessions: sessions.slice(0, 10),
    });
    return true;
  }

  if (url.pathname === '/v1/admin/config' && req.method === 'GET') {
    sendJSON(res, 200, { config: maskConfig(getConfig()) });
    return true;
  }
  if (url.pathname === '/v1/admin/config' && req.method === 'PUT') {
    const body = await readJSON(req).catch(() => ({}));
    const patch = filteredPatch(body);
    const embBefore = await effectiveEmbeddingSnapshot().catch(() => '');
    const cfg = await updateConfig(patch);
    if (Object.prototype.hasOwnProperty.call(patch, 'mcpHands')) {
      const mcp = await import('../mcpHands.js');
      await mcp.refreshMcpHs().catch(() => {});
    }
    const embAfter = await effectiveEmbeddingSnapshot().catch(() => '');
    if (
      patch.consciousness &&
      Object.prototype.hasOwnProperty.call(patch.consciousness, 'embedding') &&
      embAfter !== embBefore &&
      cfg.consciousness?.embedding?.provider !== 'none'
    ) {
      void import('../consciousness/indexRebuild.js')
        .then((idx) => idx.rebuildIndex({ force: true, reason: 'embedding-change' }))
        .then((r) => log.info(`嵌入配置变更，后台重建索引完成 changed=${r.changed ?? 0} vectors=${r.vectors}${r.embedError ? ` embedError=${r.embedError}` : ''}`))
        .catch((e) => log.warn('嵌入配置变更后重建索引失败:', e.message));
    }
    sendJSON(res, 200, { ok: true, config: maskConfig(cfg) });
    return true;
  }

  if (url.pathname === '/v1/admin/agent-connections' && req.method === 'GET') {
    try {
      const onboarding = await import('../agentOnboarding.js');
      await onboarding.backfillAgentConnections();
    } catch {
      // 补建失败不影响读取已有列表
    }
    const agentTokens = await import('../agentTokens.js');
    const list = await agentTokens.listAgentTokens();
    const reg = getRegistry();
    const now = Date.now();
    const cfg = getConfig();
    const baseUrl = `http://${lanAddress()}:${cfg.port}`;
    const connections = list.map((rec) => {
      const end = reg.ends?.[rec.id];
      return {
        ...rec,
        connected: Boolean(end),
        online: Boolean(end && now - (Number(end.lastSeen) || 0) < 90000),
        lastSeen: end?.lastSeen || null,
        registeredName: end?.name || '',
      };
    });
    sendJSON(res, 200, {
      ok: true,
      apiBase: `${baseUrl}/v1`,
      chatEndpoint: `${baseUrl}/v1/chat/completions`,
      localhostApiBase: `http://127.0.0.1:${cfg.port}/v1`,
      connections,
    });
    return true;
  }
  if (url.pathname === '/v1/admin/agent-connections' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    try {
      const agentTokens = await import('../agentTokens.js');
      const rec = await agentTokens.ensureAgentToken({ id: body.id, name: body.name });
      const cfg = getConfig();
      const baseUrl = `http://${lanAddress()}:${cfg.port}`;
      sendJSON(res, 200, {
        ok: true,
        connection: rec,
        apiBase: `${baseUrl}/v1`,
        chatEndpoint: `${baseUrl}/v1/chat/completions`,
        localhostApiBase: `http://127.0.0.1:${cfg.port}/v1`,
      });
    } catch (e) {
      sendError(res, 400, e.message, 'invalid_request_error');
    }
    return true;
  }
  const acConfirm = /^\/v1\/admin\/agent-connections\/([^/]+)\/confirm$/.exec(url.pathname);
  if (acConfirm && req.method === 'POST') {
    try {
      const onboarding = await import('../agentOnboarding.js');
      sendJSON(res, 200, await onboarding.confirmNewAgent(decodeURIComponent(acConfirm[1])));
    } catch (e) {
      sendError(res, 400, e.message, 'invalid_request_error');
    }
    return true;
  }
  const acm = /^\/v1\/admin\/agent-connections\/([^/]+)$/.exec(url.pathname);
  if (acm && req.method === 'DELETE') {
    try {
      const onboarding = await import('../agentOnboarding.js');
      sendJSON(res, 200, await onboarding.removeAgentConnection(decodeURIComponent(acm[1])));
    } catch (e) {
      sendError(res, 400, e.message, 'invalid_request_error');
    }
    return true;
  }

  if (url.pathname === '/v1/admin/mcp-hands' && req.method === 'GET') {
    // 只读缓存状态：发现/探活由后台定时器或显式 /refresh、/probe 触发，轮询本接口不再扫网段或逐手探测
    const mcp = await import('../mcpHands.js');
    const hands = mcp.getMcpHandsStatus();
    const now = Date.now();
    const statusById = new Map(hands.map((h) => [h.id, h]));
    const reg = getRegistry();
    const ends = Object.entries(reg.ends || {}).map(([id, e]) => ({
      id,
      name: e.name || id,
      online: now - (Number(e.lastSeen) || 0) < 90000,
      mcpConfigured: statusById.has(id),
      mcpStatus: statusById.get(id)?.status || '',
      mcpRemoteOnly: statusById.get(id)?.bridgeHealth?.remoteOnly === true,
      bridgeVersion: statusById.get(id)?.bridgeVersion || '',
      tsnetMobile: statusById.get(id)?.tsnetMobile || null,
      probe: statusById.get(id)?.probe || null,
      autoApply: statusById.get(id)?.autoApply === true,
      lastAutoApply: statusById.get(id)?.lastAutoApply || null,
      autoRemote: statusById.get(id)?.autoRemote !== false,
      autoRemoteState: statusById.get(id)?.autoRemoteState || '',
      autoRemoteError: statusById.get(id)?.autoRemoteError || '',
      autoRemoteAt: statusById.get(id)?.autoRemoteAt || 0,
      remoteDisabled: statusById.get(id)?.remoteDisabled === true,
      autoUpdateState: statusById.get(id)?.autoUpdateState || '',
      autoUpdateError: statusById.get(id)?.autoUpdateError || '',
      autoUpdateAt: statusById.get(id)?.autoUpdateAt || 0,
    }));
    sendJSON(res, 200, { ok: true, hands, ends, latestBridgeVersion: mcp.bridgeLatestVersion() });
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/helper-bundle' && req.method === 'GET') {
    try {
      const mcpSetup = await import('../mcpSetup.js');
      await mcpSetup.handleAdminHelperBundle(req, res, url);
    } catch (e) {
      sendError(res, 400, e instanceof Error ? e.message : String(e), 'invalid_request_error');
    }
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/push-helper' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const endId = String(body.endId || '').trim();
    if (!endId) {
      sendError(res, 400, '缺少 endId', 'invalid_request_error');
      return true;
    }
    try {
      const mcp = await import('../mcpHands.js');
      const out = await mcp.pushHelper(endId, { writeConfig: body.writeConfig === true, authKey: body.authKey });
      sendJSON(res, 200, out);
    } catch (e) {
      sendJSON(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/probe' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const endId = String(body.endId || '').trim();
    if (!endId) {
      sendError(res, 400, '缺少 endId', 'invalid_request_error');
      return true;
    }
    try {
      const mcp = await import('../mcpHands.js');
      const out = await mcp.probeEnvironmentViaMcp(endId);
      sendJSON(res, 200, out);
    } catch (e) {
      sendJSON(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/guide' && req.method === 'GET') {
    try {
      const mcpSetup = await import('../mcpSetup.js');
      const wr = url.searchParams.get('withRemote');
      const withRemote = wr === null ? undefined : !/^(0|false|no)$/i.test(wr);
      sendJSON(
        res,
        200,
        await mcpSetup.buildGuide(url.searchParams.get('endId') || '', {
          standalone: url.searchParams.get('standalone') === '1',
          ...(withRemote === undefined ? {} : { withRemote }),
        }),
      );
    } catch (e) {
      sendError(res, 400, e.message, 'invalid_request_error');
    }
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/remote-pref' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const endId = String(body.endId || '').trim();
    if (!endId) {
      sendError(res, 400, '缺少 endId', 'invalid_request_error');
      return true;
    }
    try {
      const mcp = await import('../mcpHands.js');
      sendJSON(res, 200, await mcp.setAutoRemotePref(endId, body.enabled !== false));
    } catch (e) {
      sendJSON(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/bundle' && req.method === 'GET') {
    const mcpSetup = await import('../mcpSetup.js');
    await mcpSetup.handleAdminBundle(req, res, url);
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/arm' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const endId = String(body.endId || '').trim();
    if (!endId) {
      sendError(res, 400, '缺少 endId', 'invalid_request_error');
      return true;
    }
    try {
      const mcp = await import('../mcpHands.js');
      sendJSON(res, 200, await mcp.armHandConnection(endId, body.url));
    } catch (e) {
      sendJSON(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/activate' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    try {
      const mcpSetup = await import('../mcpSetup.js');
      const guide = await mcpSetup.buildGuide(String(body.endId || ''), {
        ...(typeof body.withRemote === 'boolean' ? { withRemote: body.withRemote } : {}),
      });
      const cfg = getConfig();
      const list = Array.isArray(cfg.mcpHands) ? cfg.mcpHands.slice() : [];
      const idx = list.findIndex((x) => x && String(x.id || '').toLowerCase() === guide.endId);
      const prev = idx >= 0 && list[idx] && typeof list[idx] === 'object' ? list[idx] : {};
      const next = {
        ...prev,
        id: guide.endId,
        name: guide.name,
        url: String(body.url || guide.suggestedUrl),
        token: guide.config.token,
        enabled: true,
        autoRemote: typeof body.withRemote === 'boolean' ? body.withRemote : prev.autoRemote !== false,
      };
      if (idx >= 0) list[idx] = next;
      else list.push(next);
      await updateConfig({ mcpHands: list });
      const mcp = await import('../mcpHands.js');
      const hands = await mcp.refreshMcpHs();
      const deliver = await import('../skills/deliver.js');
      const drained = await deliver.drainPendingDeliveries().catch(() => []);
      sendJSON(res, 200, {
        ok: true,
        hand: { id: next.id, name: next.name, url: next.url, enabled: true },
        hands,
        drained,
      });
    } catch (e) {
      sendError(res, 400, e.message, 'invalid_request_error');
    }
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/refresh' && req.method === 'POST') {
    const mcp = await import('../mcpHands.js');
    await mcp.autoDiscoverHands({ force: true }).catch(() => {});
    const hands = await mcp.refreshMcpHs();
    const deliver = await import('../skills/deliver.js');
    const drained = await deliver.drainPendingDeliveries().catch(() => []);
    sendJSON(res, 200, { ok: true, hands, drained });
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/update-bridge' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const endId = String(body.endId || '').trim();
    if (!endId) {
      sendError(res, 400, '缺少 endId', 'invalid_request_error');
      return true;
    }
    try {
      const mcp = await import('../mcpHands.js');
      const out = await mcp.updateBridgeComponent(endId);
      sendJSON(res, 200, out);
    } catch (e) {
      sendJSON(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/uninstall-bridge' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const endId = String(body.endId || '').trim();
    if (!endId) {
      sendError(res, 400, '缺少 endId', 'invalid_request_error');
      return true;
    }
    try {
      const mcp = await import('../mcpHands.js');
      const out = await mcp.uninstallBridgeComponent(endId);
      sendJSON(res, 200, out);
    } catch (e) {
      sendJSON(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/disable-remote' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const endId = String(body.endId || '').trim();
    if (!endId) {
      sendError(res, 400, '缺少 endId', 'invalid_request_error');
      return true;
    }
    try {
      const mcp = await import('../mcpHands.js');
      const out = await mcp.disableRemoteHelper(endId);
      sendJSON(res, 200, out);
    } catch (e) {
      sendJSON(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    return true;
  }
  if (url.pathname === '/v1/admin/mcp-hands/apply-connection' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const endId = String(body.endId || '').trim();
    if (!endId) {
      sendError(res, 400, '缺少 endId', 'invalid_request_error');
      return true;
    }
    try {
      const mcp = await import('../mcpHands.js');
      const out = await mcp.applyConnectionWithTracking(endId);
      sendJSON(res, 200, out);
    } catch (e) {
      sendJSON(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    return true;
  }

  if (url.pathname === '/v1/admin/prompts' && req.method === 'GET') {
    const info = await prompt.promptInfo();
    sendJSON(res, 200, info);
    return true;
  }
  if (url.pathname === '/v1/admin/prompts/unify' && req.method === 'POST') {
    const result = await prompt.unifyNow(true);
    sendJSON(res, 200, { ok: true, result });
    return true;
  }

  const im = /^\/v1\/admin\/identity\/([^/]+)$/.exec(url.pathname);
  if (im) {
    const file = decodeURIComponent(im[1]);
    if (!identity.isCoreFile(file)) {
      sendError(res, 400, `核心文档不在白名单: ${file}`);
      return true;
    }
    if (req.method === 'GET') {
      const content = await identity.readDoc(file);
      sendJSON(res, 200, { file, content, editable: true });
      return true;
    }
    if (req.method === 'PUT') {
      const body = await readJSON(req).catch(() => ({}));
      const content = await identity.writeDoc(file, body.content ?? '', body.mode === 'append' ? 'append' : 'replace');
      sendJSON(res, 200, { ok: true, file, chars: content.length });
      return true;
    }
  }
  if (url.pathname === '/v1/admin/identity' && req.method === 'GET') {
    sendJSON(res, 200, {
      stats: await identity.stats(),
      environment: identity.ENV_DESCRIPTION,
      engine: {
        provider: currentProvider(),
        label: currentProvider() === 'mem0' ? 'Mem0（人格仍由本地文档提供）' : '内置（默认自带整套机制）',
        editable: true,
      },
    });
    return true;
  }

  // ---- 会话清理（SQLite + 会话 JSON + 知识库导出 + 注册表 + 检索索引同步） ----
  if (url.pathname === '/v1/admin/sessions/cleanup' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    try {
      const cleanup = await import('../consciousness/sessionCleanup.js');
      const out = await cleanup.cleanupSessions({
        keyword: typeof body.keyword === 'string' ? body.keyword : '',
        keepPinned: body.keepPinned !== false,
        dryRun: body.dryRun !== false,
      });
      sendJSON(res, 200, out);
    } catch (e) {
      sendError(res, 500, e instanceof Error ? e.message : String(e), 'cleanup_failed');
    }
    return true;
  }

  // ---- 多端会话同步（通用契约：端侧 sessionSync 适配器） ----
  if (url.pathname === '/v1/admin/session-sync' && req.method === 'GET') {
    const ss = await import('../sessionSync.js');
    sendJSON(res, 200, await ss.getSessionSyncStatus());
    return true;
  }
  if (url.pathname === '/v1/admin/session-sync/flush' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const ss = await import('../sessionSync.js');
    await ss.flushPendingSync({ ...(body.endId ? { endId: String(body.endId) } : {}) });
    sendJSON(res, 200, { ok: true, ...(await ss.getSessionSyncStatus()) });
    return true;
  }
  if (url.pathname === '/v1/admin/session-sync/backfill' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const ss = await import('../sessionSync.js');
    const endIds = Array.isArray(body.endIds) && body.endIds.length
      ? body.endIds.map((x) => String(x))
      : body.endId
        ? [String(body.endId)]
        : null;
    const out = await ss.backfillUnsyncedSessions({ endIds, limit: Number(body.limit) || 20 });
    sendJSON(res, 200, out);
    return true;
  }
  const sessSync = /^\/v1\/admin\/sessions\/([^/]+)\/sync$/.exec(url.pathname);
  if (sessSync && (req.method === 'POST' || req.method === 'GET')) {
    const sid = decodeURIComponent(sessSync[1]);
    const ss = await import('../sessionSync.js');
    if (req.method === 'GET') {
      const session = await getSession(sid).catch(() => null);
      if (!session) {
        sendError(res, 404, '会话不存在', 'not_found');
        return true;
      }
      sendJSON(res, 200, { ok: true, sessionId: sid, bindings: await ss.getSessionBindings(sid) });
      return true;
    }
    const body = await readJSON(req).catch(() => ({}));
    const endIds = Array.isArray(body.endIds) && body.endIds.length
      ? body.endIds.map((x) => String(x))
      : body.endId
        ? [String(body.endId)]
        : null;
    const out = await ss.syncSession(sid, { endIds, force: body.force === true });
    sendJSON(res, 200, out);
    return true;
  }

  // ---- 会话归档管理（清单 A 层） ----
  const sessAction = /^\/v1\/admin\/sessions\/([^/]+)\/(archive|restore|pin)$/.exec(url.pathname);
  if (sessAction && req.method === 'POST') {
    const sid = decodeURIComponent(sessAction[1]);
    const action = sessAction[2];
    const body = await readJSON(req).catch(() => ({}));
    const node = sessionNodes.nodeBySessionId(sid);
    if (action === 'pin') {
      if (!node) {
        sendError(res, 404, '会话节点不存在', 'not_found');
        return true;
      }
      sessionNodes.pinNode(node.session_key, Boolean(body.pinned));
      sendJSON(res, 200, { ok: true, pinned: Boolean(body.pinned) });
      return true;
    }
    if (action === 'restore') {
      const out = await archiveEngine.restoreSession(sid);
      sendJSON(res, out.ok ? 200 : 400, out);
      return true;
    }
    // archive
    const events = transcript.eventsFor(sid);
    if (!events.length) {
      sendError(res, 400, '会话没有可归档的事件', 'invalid_request_error');
      return true;
    }
    const stored = await getSession(sid).catch(() => null);
    const endId = node?.end_id || Object.keys(stored?.ends || {})[0];
    const sessionKey = node?.session_key || sessionNodes.sessionKeyFor({ sessionId: sid, endId });
    await import('../consciousness/sessionMemory.js')
      .then((m) => m.extractMemoriesForSession({ sessionId: sid, endId, events, at: Date.now() }))
      .catch(() => {});
    const exported = await vaultEngine.exportSession({
      sessionId: sid,
      endId,
      events,
      createdAt: events[0]?.createdAt,
    });
    const result = archiveEngine.archiveSession({ sessionId: sid, sessionKey, reason: 'archived' });
    sessionNodes.markNodeArchived(sessionKey);
    sendJSON(res, 200, { ok: true, path: exported, ...result });
    return true;
  }
  const sessDelete = /^\/v1\/admin\/sessions\/([^/]+)$/.exec(url.pathname);
  if (sessDelete && req.method === 'DELETE') {
    const sid = decodeURIComponent(sessDelete[1]);
    try {
      const cleanup = await import('../consciousness/sessionCleanup.js');
      const out = await cleanup.deleteSessionToRecycle(sid);
      if (!out.ok) {
        if (out.notFound) sendError(res, 404, out.error || '会话不存在', 'not_found');
        else sendJSON(res, 200, { ok: false, error: out.error || 'delete-failed' });
        return true;
      }
      sendJSON(res, 200, out);
    } catch (e) {
      sendError(res, 500, e instanceof Error ? e.message : String(e), 'delete_failed');
    }
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/archives' && req.method === 'GET') {
    const reason = url.searchParams.get('reason') || '';
    const limit = Number(url.searchParams.get('limit')) || 50;
    sendJSON(res, 200, { items: archiveEngine.listArchives({ reason, limit }) });
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/archives/restore' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const out = await archiveEngine.restoreSession(String(body.sessionId || ''));
    sendJSON(res, out.ok ? 200 : 400, out);
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/health' && req.method === 'GET') {
    const generate = url.searchParams.get('generate') === '1';
    if (generate) {
      const healthMod = await import('../consciousness/health.js');
      const out = await healthMod.healthReport({ date: url.searchParams.get('date') || undefined });
      sendJSON(res, 200, out);
      return true;
    }
    const storeMod = await import('../consciousness/store.js');
    const healthDir = path.join(storeMod.vaultRoot(), '70-系统', 'Health');
    const files = (await fs.readdir(healthDir).catch(() => []))
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .sort();
    const latest = files[files.length - 1] || null;
    const dates = files.map((f) => f.replace(/\.md$/, ''));
    const requested = String(url.searchParams.get('date') || '').trim();
    let selected = latest;
    if (requested) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(requested) || !files.includes(`${requested}.md`)) {
        sendError(res, 404, `没有 ${requested} 的健康报告`, 'not_found');
        return true;
      }
      selected = `${requested}.md`;
    }
    const content = selected ? await fs.readFile(path.join(healthDir, selected), 'utf8').catch(() => '') : '';
    sendJSON(res, 200, { latest, date: selected ? selected.replace(/\.md$/, '') : null, dates, content });
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/kb/objects' && req.method === 'GET') {
    const registryMod = await import('../consciousness/registry.js');
    const map = await registryMod.loadRegistry();
    sendJSON(res, 200, { items: [...map.values()] });
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/recall' && req.method === 'GET') {
    const q = url.searchParams.get('q') || '';
    const topK = Number(url.searchParams.get('topK')) || 8;
    const { recallSearch, openOriginal } = await import('../consciousness/indexSearch.js');
    const out = await recallSearch(q, { topK });
    if (url.searchParams.get('open') === '1' && out.hits[0]) {
      out.original = await openOriginal(out.hits[0]);
    }
    sendJSON(res, 200, out);
    return true;
  }

  if (url.pathname === '/v1/admin/consciousness' && req.method === 'GET') {
    const cfg = getConfig();
    const persona = await getEngine().persona();
    const preview = [persona['SOUL.md']]
      .filter((x) => x && x.trim() && !isPlaceholderText(x))
      .join('\n\n')
      .slice(0, 1600);
    sendJSON(res, 200, {
      engines: ENGINE_META,
      provider: currentProvider(),
      config: maskConfig(cfg).consciousness,
      info: await getEngine().info(),
      preview,
      maintenance: {
        consolidateSupported: Boolean(getEngine().consolidate),
        recallTopK: Number(cfg.memoryRecallTopK) || 5,
        schedule: schedule.status(),
      },
      paths: {
        repoRoot: REPO_ROOT,
        configFile: CONFIG_FILE,
        dataDir: DATA_DIR,
        logsDir: path.join(REPO_ROOT, 'logs'),
        root: vaultStore.consciousnessRoot(),
        vault: vaultStore.vaultRoot(),
        db: vaultStore.dbFile(),
      },
    });
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/test' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const provider = String(body.provider || 'builtin');
    try {
      if (provider === 'layer') {
        sendJSON(res, 200, { ok: false, error: 'layer 模式已移除：意识机制默认内置（data/consciousness + data/wiki）' });
      } else if (provider === 'mem0') {
        const baseUrl = String(body.baseUrl || getConfig().consciousness?.mem0?.baseUrl || '').trim();
        const all = await identity.readAll();
        const docs = identity.CORE_FILES.map((f) => toDocStat(f, all[f], true, isPlaceholderText(all[f])));
        let ready = false;
        let error = '';
        let httpStatus = 0;
        if (!baseUrl) {
          error = '还没填写 Mem0 地址';
        } else if (!/^https?:\/\//i.test(baseUrl)) {
          error = 'Mem0 地址需要以 http:// 或 https:// 开头';
        } else {
          try {
            const probeRes = await fetch(baseUrl, { method: 'GET', signal: AbortSignal.timeout(4000) });
            httpStatus = probeRes.status;
            ready = true;
            try {
              await probeRes.body?.cancel?.();
            } catch {
              // ignore
            }
          } catch (e) {
            error = e?.name === 'TimeoutError' || e?.name === 'AbortError'
              ? '连接 Mem0 超时（4 秒）：请确认地址可达、服务已启动'
              : `连接不上 Mem0：${e?.message || String(e)}`;
          }
        }
        sendJSON(res, 200, {
          ok: true,
          info: {
            id: 'mem0',
            label: 'Mem0 记忆服务',
            ready,
            ...(error ? { error } : {}),
            details: { baseUrl, ...(httpStatus ? { httpStatus } : {}) },
          },
          docs,
          environment: identity.ENV_DESCRIPTION,
        });
      } else {
        const all = await identity.readAll();
        const docs = identity.CORE_FILES.map((f) => toDocStat(f, all[f], true, isPlaceholderText(all[f])));
        sendJSON(res, 200, { ok: true, info: await builtinEngine.info(), docs, environment: identity.ENV_DESCRIPTION });
      }
    } catch (e) {
      sendJSON(res, 200, { ok: false, error: e.message });
    }
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/maintenance' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const task = String(body.task || '');
    try {
      const result = await schedule.runTask(task);
      sendJSON(res, 200, { ok: true, task, result });
    } catch (e) {
      sendError(res, 400, e.message);
    }
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/docs/normalize' && req.method === 'GET') {
    try {
      const docNormalize = await import('../consciousness/docNormalize.js');
      sendJSON(res, 200, await docNormalize.previewNormalization());
    } catch (e) {
      sendError(res, 400, e.message);
    }
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/docs/normalize' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    try {
      const docNormalize = await import('../consciousness/docNormalize.js');
      const out = body?.apply === false ? await docNormalize.previewNormalization() : await docNormalize.applyNormalization();
      sendJSON(res, 200, out);
    } catch (e) {
      sendError(res, 400, e.message);
    }
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/rebuild-index' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const force = Boolean(body.full || body.force) || url.searchParams.get('force') === '1';
    const result = await indexEngine.rebuildIndex({ force, reason: force ? 'manual-full' : 'manual' });
    sendJSON(res, 200, { ok: true, result });
    return true;
  }
  if (url.pathname === '/v1/admin/embedding/status' && req.method === 'GET') {
    const embedLocal = await import('../consciousness/embedLocal.js');
    const embedding = await import('../consciousness/embedding.js');
    sendJSON(res, 200, { ok: true, ...embedLocal.embeddingRuntimeStatus(), active: embedding.embeddingStatus() });
    return true;
  }
  if (url.pathname === '/v1/admin/embedding/install' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    try {
      const embedLocal = await import('../consciousness/embedLocal.js');
      const install = embedLocal.startEmbedInstall(String(body.model || 'zh'));
      sendJSON(res, 200, { ok: true, install });
    } catch (e) {
      sendError(res, 400, e.message, 'invalid_request_error');
    }
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/status' && req.method === 'GET') {
    sendJSON(res, 200, { ...schedule.status(), info: await getEngine().info() });
    return true;
  }

  if (url.pathname === '/v1/admin/consciousness/projects' && req.method === 'GET') {
    const provider = currentProvider();
    sendJSON(res, 200, { provider, items: await builtinEngine.listProjects() });
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/project' && req.method === 'GET') {
    const name = url.searchParams.get('name') || '';
    const out = await builtinEngine.readProject(name);
    if (!out) {
      sendError(res, 404, '项目档案不存在', 'not_found');
      return true;
    }
    sendJSON(res, 200, out);
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/kb' && req.method === 'GET') {
    const provider = currentProvider();
    sendJSON(res, 200, { provider, vault: vaultStore.vaultRoot(), layers: await builtinEngine.kbTree() });
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/kb/list' && req.method === 'GET') {
    const layerName = url.searchParams.get('layer') || '';
    const dir = url.searchParams.get('dir') || '';
    const listing = await builtinEngine.kbList(layerName, dir);
    if (!listing) {
      sendError(res, 400, '无效的知识库层或目录', 'invalid_request_error');
      return true;
    }
    sendJSON(res, 200, listing);
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/kb/html' && req.method === 'GET') {
    const kbHtml = await import('../kbHtml.js');
    const out = await kbHtml.listHtmlKnowledge();
    sendJSON(res, 200, { ok: true, ...out });
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/kb/word' && req.method === 'GET') {
    const kbWord = await import('../kbWord.js');
    const out = await kbWord.listWordShelf();
    sendJSON(res, 200, { ok: true, ...out });
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/kb/html/delete' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const names = Array.isArray(body.names) ? body.names.map((n) => String(n || '')).slice(0, 500) : [];
    if (!names.length) {
      sendError(res, 400, '缺少要删除的文件', 'invalid_request_error');
      return true;
    }
    const kbHtml = await import('../kbHtml.js');
    sendJSON(res, 200, await kbHtml.deleteHtmlShelfItems(names));
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/kb/html/upload' && req.method === 'POST') {
    const body = await readJSON(req, 200 * 1024 * 1024).catch(() => null);
    if (!body) {
      sendError(res, 413, '上传内容过大或格式不正确', 'invalid_request_error');
      return true;
    }
    const files = Array.isArray(body.files) ? body.files : [];
    if (!files.length) {
      sendError(res, 400, '缺少要上传的文件', 'invalid_request_error');
      return true;
    }
    const kbHtml = await import('../kbHtml.js');
    sendJSON(res, 200, await kbHtml.uploadHtmlShelfFiles(files));
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/kb/html/export' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const names = Array.isArray(body.names) ? body.names.map((n) => String(n || '')).slice(0, 500) : [];
    if (!names.length) {
      sendError(res, 400, '缺少要导出的文件', 'invalid_request_error');
      return true;
    }
    const kbHtml = await import('../kbHtml.js');
    const out = await kbHtml.exportHtmlShelfFiles(names);
    if (!out) {
      sendError(res, 404, '没有可导出的文件', 'not_found');
      return true;
    }
    sendJSON(res, 200, { ok: true, ...out });
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/kb/word/delete' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const names = Array.isArray(body.names) ? body.names.map((n) => String(n || '')).slice(0, 500) : [];
    if (!names.length) {
      sendError(res, 400, '缺少要删除的文件', 'invalid_request_error');
      return true;
    }
    const kbWord = await import('../kbWord.js');
    sendJSON(res, 200, await kbWord.deleteWordShelfItems(names));
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/kb/word/upload' && req.method === 'POST') {
    const body = await readJSON(req, 200 * 1024 * 1024).catch(() => null);
    if (!body) {
      sendError(res, 413, '上传内容过大或格式不正确', 'invalid_request_error');
      return true;
    }
    const files = Array.isArray(body.files) ? body.files : [];
    if (!files.length) {
      sendError(res, 400, '缺少要上传的文件', 'invalid_request_error');
      return true;
    }
    const kbWord = await import('../kbWord.js');
    sendJSON(res, 200, await kbWord.uploadWordShelfFiles(files));
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/kb/word/export' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const names = Array.isArray(body.names) ? body.names.map((n) => String(n || '')).slice(0, 500) : [];
    if (!names.length) {
      sendError(res, 400, '缺少要导出的文件', 'invalid_request_error');
      return true;
    }
    const kbWord = await import('../kbWord.js');
    const out = await kbWord.exportWordShelfFiles(names);
    if (!out) {
      sendError(res, 404, '没有可导出的文件', 'not_found');
      return true;
    }
    sendJSON(res, 200, { ok: true, ...out });
    return true;
  }
  if (url.pathname === '/v1/admin/consciousness/kb/file' && req.method === 'GET') {
    const p = url.searchParams.get('path') || '';
    const out = await builtinEngine.kbRead(p);
    if (!out) {
      sendError(res, 404, '文件不存在或不可读', 'not_found');
      return true;
    }
    sendJSON(res, 200, out);
    return true;
  }

  if (url.pathname === '/v1/admin/memory/notes' && req.method === 'GET') {
    sendJSON(res, 200, { dates: await memory.notesDates() });
    return true;
  }
  const nm = /^\/v1\/admin\/memory\/notes\/([^/]+)$/.exec(url.pathname);
  if (nm && req.method === 'GET') {
    const date = decodeURIComponent(nm[1]);
    sendJSON(res, 200, { date, content: await memory.noteText(date) });
    return true;
  }
  if (url.pathname === '/v1/admin/memory/search' && req.method === 'GET') {
    const q = url.searchParams.get('q') || '';
    const limit = Number(url.searchParams.get('limit')) || 10;
    sendJSON(res, 200, { query: q, hits: await memory.search(q, limit) });
    return true;
  }
  if (url.pathname === '/v1/admin/memory/consolidate' && req.method === 'POST') {
    const result = await memory.consolidate();
    sendJSON(res, 200, { ok: true, result });
    return true;
  }
  if (url.pathname === '/v1/admin/memory/remember' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const file = body.file === 'USER.md' ? 'USER.md' : 'MEMORY.md';
    const { appendMemory } = await import('../consciousness/memoryWrite.js');
    const result = await appendMemory({ file, text: String(body.text || ''), entry: 'manual' });
    sendJSON(res, result.ok ? 200 : 400, result);
    return true;
  }

  // ---- 引导向导 ----
  if (url.pathname === '/v1/admin/setup/client-config' && req.method === 'GET') {
    const cfg = getConfig();
    const ip = lanAddress();
    sendJSON(res, 200, {
      baseUrl: `http://${ip}:${cfg.port}`,
      chatEndpoint: `http://${ip}:${cfg.port}/v1/chat/completions`,
      token: cfg.authToken || '',
    });
    return true;
  }

  if (url.pathname === '/v1/admin/setup/probe' && req.method === 'POST') {
    const cfg = getConfig();
    const ip = lanAddress();
    const target = `http://${ip}:${cfg.port}/v1/models`;
    try {
      const probeRes = await fetch(target, {
        headers: cfg.authToken ? { Authorization: `Bearer ${cfg.authToken}` } : {},
        signal: AbortSignal.timeout(5000),
      });
      const text = await probeRes.text().catch(() => '');
      sendJSON(res, 200, { ok: probeRes.ok, status: probeRes.status, url: target, body: text.slice(0, 200) });
    } catch (e) {
      sendJSON(res, 200, { ok: false, url: target, error: e.message });
    }
    return true;
  }

  if (url.pathname === '/v1/admin/setup' && req.method === 'GET') {
    const setup = await getSetup();
    const registry = getRegistry();
    const now = Date.now();
    const ends = {};
    for (const [id, e] of Object.entries(registry.ends || {})) {
      ends[id] = { name: e.name, online: now - (e.lastSeen || 0) < 90000, lastSeen: e.lastSeen };
    }
    const keeps = await prompt.latestKeeps();
    const info = await prompt.promptInfo();
    sendJSON(res, 200, {
      setup,
      ends,
      clients: registry.clients || {},
      authFails: getAuthFails(),
      captureEnds: Object.fromEntries(
        Object.entries(info.captures || {}).map(([end, rec]) => [
          end,
          { hash: rec.hash, capturedAt: rec.capturedAt, length: String(rec.content || '').length },
        ]),
      ),
      keepEnds: Object.keys(keeps),
      unifiedReady: Boolean(info.unified && info.unified.trim()),
    });
    return true;
  }

  if (url.pathname === '/v1/admin/setup' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const next = await updateSetup({ steps: body.steps || {}, ...(typeof body.completed === 'boolean' ? { completed: body.completed } : {}) });
    sendJSON(res, 200, { ok: true, setup: next });
    return true;
  }

  if (url.pathname === '/v1/admin/setup/reset' && req.method === 'POST') {
    try {
      const onboarding = await import('../agentOnboarding.js');
      sendJSON(res, 200, await onboarding.resetOnboardingData());
    } catch (e) {
      sendError(res, 400, e instanceof Error ? e.message : String(e), 'invalid_request_error');
    }
    return true;
  }

  if (url.pathname === '/v1/admin/llm/test' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const cfg = getConfig();
    let saved = null;
    if (body.id) {
      saved = resolveUpstreamEntry(String(body.id));
      if (!saved) {
        sendJSON(res, 200, { ok: false, error: `找不到上游配置: ${body.id}` });
        return true;
      }
    } else {
      saved = resolveUpstreamEntry() || cfg.upstream;
    }
    const savedBase = String(saved?.baseUrl || cfg.upstream.baseUrl || '').replace(/\/+$/, '');
    const explicitBase = String(body.baseUrl || '').replace(/\/+$/, '');
    const base = explicitBase || savedBase;
    const model = body.model || saved?.model || cfg.upstream.model;
    if (!base) {
      sendJSON(res, 200, { ok: false, error: '请先填写模型接口地址' });
      return true;
    }
    try {
      const parsedBase = new URL(base);
      if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
        sendJSON(res, 200, { ok: false, error: '模型接口地址只支持 http/https' });
        return true;
      }
    } catch {
      sendJSON(res, 200, { ok: false, error: '模型接口地址格式不正确' });
      return true;
    }
    // 已保存的 API Key 只用于它原本对应的上游地址；测试自定义地址必须本次显式提供 Key（或明确 noKey）
    const sameBase = base === savedBase;
    let key = '';
    if (typeof body.apiKey === 'string' && body.apiKey) key = body.apiKey;
    else if (sameBase) key = upstreamApiKey(saved || undefined);
    else if (body.noKey === true) key = '';
    else {
      sendJSON(res, 200, {
        ok: false,
        error: '测试自定义地址需在本次测试中填写 API Key（未填写时不会发送已保存的密钥）',
      });
      return true;
    }
    const BLOCKED_HEADERS = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'cookie']);
    const rawExtra = body.extraHeaders && typeof body.extraHeaders === 'object' ? body.extraHeaders : saved?.extraHeaders || {};
    const extraHeaders = {};
    let headerCount = 0;
    for (const [k, v] of Object.entries(rawExtra)) {
      const name = String(k || '').trim();
      if (!name || BLOCKED_HEADERS.has(name.toLowerCase())) continue;
      if (headerCount >= 20) break;
      extraHeaders[name] = String(v ?? '').slice(0, 1024);
      headerCount += 1;
    }
    const redact = (s) => {
      const text = String(s ?? '');
      const safe = key ? text.split(key).join('***') : text;
      return safe.slice(0, 200);
    };
    const t0 = Date.now();
    try {
      const testHeaders = {
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...extraHeaders,
      };
      if (/opencode/i.test(base) && !testHeaders['x-opencode-session']) {
        testHeaders['x-opencode-session'] = `ses_${crypto.createHash('sha256').update('secretary-pavilion:test').digest('hex').slice(0, 32)}`;
      }
      const upstreamRes = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: testHeaders,
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'ping' }],
          stream: false,
          max_tokens: 8,
        }),
        signal: AbortSignal.timeout(15000),
      });
      const latencyMs = Date.now() - t0;
      if (!upstreamRes.ok) {
        const text = await upstreamRes.text().catch(() => '');
        sendJSON(res, 200, { ok: false, latencyMs, error: `服务返回 ${upstreamRes.status}: ${redact(text)}` });
        return true;
      }
      const json = await upstreamRes.json().catch(() => null);
      const sample = redact(json?.choices?.[0]?.message?.content ?? '');
      sendJSON(res, 200, { ok: true, latencyMs, sample });
    } catch (e) {
      const rawMsg = e.name === 'TimeoutError' || e.name === 'AbortError' ? '连接超时（15 秒）' : String(e.message || e);
      sendJSON(res, 200, {
        ok: false,
        latencyMs: Date.now() - t0,
        error: redact(rawMsg),
      });
    }
    return true;
  }

  if (url.pathname === '/v1/admin/prompts/analyze' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    if (!body.end) {
      sendError(res, 400, '缺少 end');
      return true;
    }
    const result = await prompt.analyzeSegmentation(body.end);
    sendJSON(res, 200, result);
    return true;
  }

  if (url.pathname === '/v1/admin/prompts/keep' && req.method === 'GET') {
    const end = url.searchParams.get('end');
    if (!end) {
      sendError(res, 400, '缺少 end');
      return true;
    }
    sendJSON(res, 200, { end, content: await prompt.readKeep(end) });
    return true;
  }
  if (url.pathname === '/v1/admin/prompts/keep' && req.method === 'PUT') {
    const body = await readJSON(req).catch(() => ({}));
    if (!body.end) {
      sendError(res, 400, '缺少 end');
      return true;
    }
    await prompt.writeKeep(body.end, body.content ?? '');
    sendJSON(res, 200, { ok: true });
    return true;
  }

  if (url.pathname === '/v1/admin/prompts/replacement' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    if (!body.end) {
      sendError(res, 400, '缺少 end');
      return true;
    }
    const result = await prompt.generateReplacement(body.end);
    sendJSON(res, 200, result);
    return true;
  }

  // ---- 远程访问 ----
  if (url.pathname === '/v1/admin/access' && req.method === 'GET') {
    sendJSON(res, 200, await access.accessStatus());
    return true;
  }
  if (url.pathname === '/v1/admin/access/token/generate' && req.method === 'POST') {
    const token = await access.generateToken();
    sendJSON(res, 200, { ok: true, token });
    return true;
  }
  if (url.pathname === '/v1/admin/access/tsnet/enable' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    try {
      const out = await access.enableTsnet({ authKey: body.authKey });
      sendJSON(res, 200, out);
    } catch (e) {
      sendJSON(res, e.code === 'NEED_TOKEN' ? 400 : 500, { ok: false, code: e.code || 'ERROR', error: e.message });
    }
    return true;
  }
  if (url.pathname === '/v1/admin/access/tsnet/disable' && req.method === 'POST') {
    sendJSON(res, 200, await access.disableTsnet());
    return true;
  }
  if (url.pathname === '/v1/admin/access/cloudflared/start' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    try {
      const out = await access.startTunnel({ mode: body.mode === 'named' ? 'named' : 'quick', token: body.token });
      sendJSON(res, 200, out);
    } catch (e) {
      sendJSON(res, e.code === 'NEED_TOKEN' ? 400 : 500, { ok: false, code: e.code || 'ERROR', error: e.message });
    }
    return true;
  }
  if (url.pathname === '/v1/admin/access/cloudflared/stop' && req.method === 'POST') {
    sendJSON(res, 200, await access.stopTunnel());
    return true;
  }

  const lrm = /^\/v1\/admin\/clients\/([^/]+)\/last-request$/.exec(url.pathname);
  if (lrm && req.method === 'GET') {
    const end = decodeURIComponent(lrm[1]);
    const rec = getRegistry().clients?.[end];
    if (!rec?.lastRequest) {
      sendError(res, 404, '还没有收到该端的请求', 'not_found');
      return true;
    }
    sendJSON(res, 200, { end, ...rec.lastRequest });
    return true;
  }

  sendError(res, 404, `未知管理接口: ${req.method} ${url.pathname}`, 'not_found');
  return true;
}
