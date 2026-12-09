import crypto from 'node:crypto';
import os from 'node:os';
import * as access from '../access.js';
import { getConfig, maskConfig, updateConfig, upstreamApiKey } from '../config.js';
import * as identity from '../identity.js';
import * as memory from '../memory/engine.js';
import * as notes from '../memory/notes.js';
import * as prompt from '../prompt.js';
import { getSetup, updateSetup } from '../setup.js';
import { getAuthFails, getRegistry, listSessions } from '../store.js';
import { listEndTools } from '../tools.js';
import { readJSON, sendError, sendJSON } from '../util.js';

const ALLOWED_CONFIG_KEYS = [
  'host',
  'port',
  'authToken',
  'upstream',
  'maxRounds',
  'toolTimeoutMs',
  'pollWaitSec',
  'toolResultMaxChars',
  'memoryRecallTopK',
  'unifyDebounceMs',
  'unifyMaxTokens',
  'memoryProvider',
  'mem0',
  'consolidateIntervalMs',
  'contextLimit',
];

function lanAddress() {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) return n.address;
    }
  }
  return '127.0.0.1';
}

function filteredPatch(body) {
  const patch = {};
  for (const k of ALLOWED_CONFIG_KEYS) {
    if (body && Object.prototype.hasOwnProperty.call(body, k)) patch[k] = body[k];
  }
  if (patch.authToken === '******') delete patch.authToken;
  if (patch.upstream?.apiKey === '******') delete patch.upstream.apiKey;
  if (patch.mem0?.apiKey === '******') delete patch.mem0.apiKey;
  return patch;
}

export async function adminRoutes(req, res, url) {
  if (!url.pathname.startsWith('/v1/admin')) return false;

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
    const cfg = await updateConfig(filteredPatch(body));
    sendJSON(res, 200, { ok: true, config: maskConfig(cfg) });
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
      sendJSON(res, 200, { file, content: await identity.readDoc(file) });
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
    sendJSON(res, 200, { stats: await identity.stats() });
    return true;
  }

  if (url.pathname === '/v1/admin/memory/notes' && req.method === 'GET') {
    sendJSON(res, 200, { dates: await notes.listDates() });
    return true;
  }
  const nm = /^\/v1\/admin\/memory\/notes\/([^/]+)$/.exec(url.pathname);
  if (nm && req.method === 'GET') {
    const date = decodeURIComponent(nm[1]);
    sendJSON(res, 200, { date, content: await notes.readNote(date) });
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
    const captures = await prompt.latestCaptures();
    const keeps = await prompt.latestKeeps();
    const info = await prompt.promptInfo();
    sendJSON(res, 200, {
      setup,
      ends,
      clients: registry.clients || {},
      authFails: getAuthFails(),
      captureEnds: Object.fromEntries(
        Object.entries(captures).map(([end, rec]) => [
          end,
          { hash: rec.hash, capturedAt: rec.capturedAt, length: rec.content.length },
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

  if (url.pathname === '/v1/admin/llm/test' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const cfg = getConfig();
    const base = String(body.baseUrl || cfg.upstream.baseUrl || '').replace(/\/+$/, '');
    const model = body.model || cfg.upstream.model;
    const key = body.apiKey || upstreamApiKey();
    if (!base) {
      sendJSON(res, 200, { ok: false, error: '请先填写模型接口地址' });
      return true;
    }
    const t0 = Date.now();
    try {
      const testHeaders = {
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...(getConfig().upstream?.extraHeaders || {}),
      };
      if (/opencode/i.test(base) && !testHeaders['x-opencode-session']) {
        testHeaders['x-opencode-session'] = `ses_${crypto.createHash('sha256').update('xiaomo:test').digest('hex').slice(0, 32)}`;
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
        sendJSON(res, 200, { ok: false, latencyMs, error: `服务返回 ${upstreamRes.status}: ${text.slice(0, 200)}` });
        return true;
      }
      const json = await upstreamRes.json().catch(() => null);
      const sample = String(json?.choices?.[0]?.message?.content ?? '').slice(0, 100);
      sendJSON(res, 200, { ok: true, latencyMs, sample });
    } catch (e) {
      sendJSON(res, 200, {
        ok: false,
        latencyMs: Date.now() - t0,
        error: e.name === 'TimeoutError' || e.name === 'AbortError' ? '连接超时（15 秒）' : e.message,
      });
    }
    return true;
  }

  if (url.pathname === '/v1/admin/prompts/analyze/stream' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    if (!body.end) {
      sendError(res, 400, '缺少 end');
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const emit = (evt) => {
      if (!res.writableEnded) res.write(`:evt ${JSON.stringify(evt)}\n\n`);
    };
    try {
      await prompt.analyzeSegmentationStreaming(body.end, emit);
    } catch (e) {
      emit({ type: 'error', error: e.message });
    } finally {
      if (!res.writableEnded) res.end();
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
