// 通用多端会话同步：代理保存权威会话，按端能力适配器把聊天记录写入客户端列表。
// 不在代码里写死任何客户端格式/路径；端侧差异全部在桥接配置的 sessionSync.command 适配器里。
import path from 'node:path';
import { DATA_DIR, getConfig } from './config.js';
import { atomicWrite, createLogger, readFileIfExists, sha256 } from './util.js';
import * as store from './store.js';

const log = createLogger('session-sync');

function stateFile() {
  return path.join(DATA_DIR, 'session-sync.json');
}

function normalizeId(v) {
  return String(v || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
}

function cleanId(v) {
  return String(v || '').trim();
}

function emptyState() {
  return { version: 1, bindings: {}, pending: {} };
}

async function loadState() {
  const text = await readFileIfExists(stateFile()).catch(() => null);
  if (!text) return emptyState();
  try {
    const raw = JSON.parse(text);
    const st = emptyState();
    if (raw && typeof raw === 'object') {
      if (raw.bindings && typeof raw.bindings === 'object' && !Array.isArray(raw.bindings)) st.bindings = raw.bindings;
      if (raw.pending && typeof raw.pending === 'object' && !Array.isArray(raw.pending)) st.pending = raw.pending;
    }
    return st;
  } catch {
    return emptyState();
  }
}

let stateChain = Promise.resolve();
async function withState(fn) {
  let result;
  const run = stateChain.then(async () => {
    const st = await loadState();
    result = await fn(st);
    await atomicWrite(stateFile(), JSON.stringify(st, null, 2));
  });
  stateChain = run.catch(() => {});
  await run;
  return result;
}

function bindingOf(st, sessionId, endId) {
  return st.bindings?.[sessionId]?.[endId] || null;
}

function setBinding(st, sessionId, endId, patch) {
  if (!st.bindings) st.bindings = {};
  if (!st.bindings[sessionId] || typeof st.bindings[sessionId] !== 'object') st.bindings[sessionId] = {};
  const prev = st.bindings[sessionId][endId] || {};
  st.bindings[sessionId][endId] = { ...prev, ...patch, endId, updatedAt: Date.now() };
  return st.bindings[sessionId][endId];
}

function addPending(st, endId, sessionId) {
  if (!st.pending) st.pending = {};
  const list = Array.isArray(st.pending[endId]) ? st.pending[endId] : [];
  if (!list.includes(sessionId)) list.push(sessionId);
  st.pending[endId] = list;
}

function removePending(st, endId, sessionId) {
  if (!st.pending?.[endId]) return;
  st.pending[endId] = st.pending[endId].filter((id) => id !== sessionId);
  if (!st.pending[endId].length) delete st.pending[endId];
}

function configuredEnds() {
  const list = Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (!raw || raw.enabled === false) continue;
    const id = normalizeId(raw.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: String(raw.name || id), url: String(raw.url || raw.remoteUrl || '') });
  }
  return out;
}

const capCache = new Map();
const CAP_TTL_MS = 30000;

export function clearSessionSyncCaps(endId = '') {
  if (endId) capCache.delete(normalizeId(endId));
  else capCache.clear();
}

async function bridgeCall(endId, pathname, body = {}, { timeoutMs = 10000 } = {}) {
  const id = normalizeId(endId);
  let mcp = null;
  try {
    mcp = await import('./mcpHands.js');
  } catch {
    mcp = null;
  }
  const ep = mcp?.getHandEndpoint?.(id);
  if (!ep?.url || !ep?.token) return { ok: false, error: `找不到端 ${id} 的桥接地址/密钥` };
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
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text().catch(() => '');
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok || !json || json.ok !== true) {
      return { ok: false, error: String(json?.error || `桥接返回 HTTP ${res.status}${text ? `：${text.slice(0, 160)}` : ''}`) };
    }
    return { ok: true, result: json };
  } catch (e) {
    const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    return { ok: false, error: timedOut ? `桥接请求超时（${timeoutMs}ms）` : e?.message || String(e) };
  }
}

function normalizeCaps(r) {
  const raw = r?.capabilities && typeof r.capabilities === 'object' ? r.capabilities : {};
  const configured = r?.configured === false ? false : true;
  const any = ['write', 'list', 'read', 'update', 'delete'].some((k) => raw[k] === true);
  return {
    ok: r?.ok !== false,
    configured: configured && (r?.configured === true || any),
    adapter: String(r?.adapter || ''),
    capabilities: {
      write: raw.write === true,
      list: raw.list === true,
      read: raw.read === true,
      update: raw.update === true,
      delete: raw.delete === true,
      useProxySessionId: raw.useProxySessionId === true,
      supportsToolCalls: raw.supportsToolCalls === true,
      supportsImages: raw.supportsImages === true,
      maxMessages: Number(raw.maxMessages) || 0,
    },
    error: String(r?.error || ''),
  };
}

export async function getSessionSyncCapabilities(endIdRaw, { refresh = false, timeoutMs = 4000 } = {}) {
  const endId = normalizeId(endIdRaw);
  if (!refresh) {
    const hit = capCache.get(endId);
    if (hit && Date.now() - hit.at < CAP_TTL_MS) return hit.data;
  }
  const out = await bridgeCall(endId, '/session-sync/capabilities', {}, { timeoutMs });
  let data;
  if (!out.ok) {
    data = {
      ok: false,
      configured: false,
      adapter: '',
      capabilities: { write: false, list: false, read: false, update: false, delete: false, useProxySessionId: false },
      error: out.error,
    };
  } else {
    data = normalizeCaps(out.result);
    if (!data.configured) {
      data.capabilities = { write: false, list: false, read: false, update: false, delete: false, useProxySessionId: false };
    }
  }
  capCache.set(endId, { at: Date.now(), data });
  return data;
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return content == null ? '' : JSON.stringify(content);
}

/** 把代理会话整理成与客户端无关的 SyncConversation 结构。 */
export async function buildSyncConversation(sessionId) {
  const session = await store.getSession(sessionId).catch(() => null);
  if (!session) return null;
  const rawMessages = Array.isArray(session.messages) ? session.messages : [];
  const messages = [];
  for (let i = 0; i < rawMessages.length; i += 1) {
    const m = rawMessages[i];
    if (!m || typeof m !== 'object') continue;
    const role = ['user', 'assistant', 'system', 'tool'].includes(m.role) ? m.role : '';
    if (!role) continue;
    const content = messageText(m.content);
    const hasTools = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    if (!content.trim() && !hasTools && !m.tool_call_id) continue;
    const keyBase = m.id ? `${sessionId}:${m.id}` : `${sessionId}:${i}:${role}:${sha256(content).slice(0, 12)}`;
    const msg = {
      syncKey: sha256(keyBase).slice(0, 40),
      seq: messages.length + 1,
      role,
      content,
      createdAt: Number(m.createdAt) || Number(session.createdAt) || 0,
      ...(m.sourceEnd ? { sourceEnd: String(m.sourceEnd) } : {}),
    };
    if (hasTools) {
      msg.tool_calls = m.tool_calls.map((tc) => ({
        id: String(tc?.id || ''),
        type: String(tc?.type || 'function'),
        function: {
          name: String(tc?.function?.name || tc?.name || ''),
          arguments: typeof tc?.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc?.function?.arguments ?? {}),
        },
      }));
    }
    if (m.tool_call_id) msg.tool_call_id = String(m.tool_call_id);
    if (m.name) msg.name = String(m.name);
    messages.push(msg);
  }
  const firstUser = messages.find((m) => m.role === 'user');
  const title = String(session.title || firstUser?.content || `会话 ${sessionId}`).replace(/\s+/g, ' ').trim().slice(0, 80);
  const conversation = {
    proxySessionId: sessionId,
    title,
    createdAt: Number(session.createdAt) || 0,
    updatedAt: Number(session.updatedAt) || Number(session.createdAt) || 0,
    participants: Object.keys(session.ends || {}),
    messages,
  };
  const hash = sha256(JSON.stringify({ title, messages }));
  return { conversation, hash };
}

async function setBindingError(sessionId, endId, error) {
  await withState((st) =>
    setBinding(st, sessionId, endId, {
      localId: bindingOf(st, sessionId, endId)?.localId || '',
      status: 'error',
      error: String(error || '同步失败').slice(0, 500),
      lastAttemptAt: Date.now(),
    }),
  ).catch(() => {});
}

/** 把一条代理会话写入指定端客户端列表；成功记录 localId/lastHash 绑定，重复内容自动跳过。 */
export async function syncSessionToEnd(sessionId, endIdRaw, { fromPending = false, force = false } = {}) {
  const sid = cleanId(sessionId);
  const endId = normalizeId(endIdRaw);
  if (!sid || !endId) return { ok: false, endId, sessionId: sid, error: '缺少会话或端 id' };
  const built = await buildSyncConversation(sid);
  if (!built) return { ok: false, endId, sessionId: sid, error: '会话不存在' };
  const existing = await withState((st) => bindingOf(st, sid, endId));
  const caps = await getSessionSyncCapabilities(endId);
  if (!caps.ok) {
    const error = caps.error || `端 ${endId} 会话同步能力探测失败`;
    return { ok: false, endId, sessionId: sid, error };
  }
  if (!caps.configured) {
    return { ok: false, endId, sessionId: sid, configured: false, error: `端 ${endId} 未配置会话同步适配器（桥接 config.json 的 sessionSync.command）` };
  }
  if (!caps.capabilities.write) {
    return { ok: false, endId, sessionId: sid, configured: true, error: `端 ${endId} 的会话同步适配器不支持写入（capabilities.write=false）` };
  }
  if (!force && existing?.status === 'ok' && existing.lastHash === built.hash && existing.localId) {
    await withState((st) => removePending(st, endId, sid));
    return { ok: true, skipped: true, endId, sessionId: sid, localId: existing.localId, messageCount: built.conversation.messages.length };
  }
  const payload = {
    mode: 'upsert',
    proxySessionId: sid,
    ...(existing?.localId ? { localId: existing.localId } : {}),
    conversation: built.conversation,
  };
  const out = await bridgeCall(endId, '/session-sync/write', payload, { timeoutMs: 60000 });
  if (!out.ok) {
    const error = out.error || '会话写入失败';
    await setBindingError(sid, endId, error);
    return { ok: false, endId, sessionId: sid, error };
  }
  const res = out.result || {};
  const localId = String(res.localId || existing?.localId || (caps.capabilities.useProxySessionId ? sid : '')).trim();
  if (!localId) {
    const error = '会话同步适配器未返回 localId（且未声明 useProxySessionId）';
    await setBindingError(sid, endId, error);
    return { ok: false, endId, sessionId: sid, error };
  }
  await withState((st) => {
    setBinding(st, sid, endId, {
      localId,
      title: built.conversation.title,
      status: 'ok',
      error: '',
      lastHash: built.hash,
      lastSyncedAt: Date.now(),
      messageCount: built.conversation.messages.length,
    });
    removePending(st, endId, sid);
  });
  log.info(
    `会话同步 ${sid} -> ${endId}${res.created ? '（新建）' : '（更新）'} localId=${localId} 消息=${built.conversation.messages.length}`,
  );
  return {
    ok: true,
    endId,
    sessionId: sid,
    localId,
    created: res.created === true,
    updated: res.created !== true,
    messageCount: Number(res.messageCount) || built.conversation.messages.length,
  };
}

/** 推送一条会话到指定端，或所有已配置端。 */
export async function syncSession(sessionId, { endIds = null, force = false, fromPending = false } = {}) {
  const sid = cleanId(sessionId);
  const session = await store.getSession(sid).catch(() => null);
  if (!session) return { ok: false, error: '会话不存在', sessionId: sid, results: [] };
  const ends = Array.isArray(endIds) && endIds.length ? endIds.map(normalizeId).filter(Boolean) : configuredEnds().map((e) => e.id);
  if (!ends.length) return { ok: false, error: '没有可同步的端（先在管理端接入 agent）', sessionId: sid, results: [] };
  const results = await Promise.all(
    [...new Set(ends)].map((endId) => syncSessionToEnd(sid, endId, { fromPending, force }).catch((e) => ({ ok: false, endId, sessionId: sid, error: e?.message || String(e) }))),
  );
  return { ok: results.some((r) => r.ok || r.skipped), sessionId: sid, results };
}

export async function findBoundSessionId(endIdRaw, candidates = []) {
  const endId = normalizeId(endIdRaw);
  const list = (Array.isArray(candidates) ? candidates : [candidates]).map((v) => String(v || '').trim()).filter(Boolean);
  if (!endId || !list.length) return '';
  const st = await loadState();
  for (const [sessionId, byEnd] of Object.entries(st.bindings || {})) {
    const b = byEnd?.[endId];
    if (!b) continue;
    const known = [b.localId, ...(Array.isArray(b.aliases) ? b.aliases : [])].map((x) => String(x || '').trim()).filter(Boolean);
    if (known.some((id) => list.includes(id))) return sessionId;
  }
  return '';
}

export async function getSessionBindings(sessionId) {
  const sid = cleanId(sessionId);
  const st = await loadState();
  return Object.values(st.bindings?.[sid] || {});
}

/** 客户端显式请求带了本地会话 id：先记下观察到的绑定，供后续回写同一会话用。 */
export async function recordObservedLocalId(endIdRaw, localIdRaw, sessionIdRaw) {
  const endId = normalizeId(endIdRaw);
  const localId = cleanId(localIdRaw);
  const sessionId = cleanId(sessionIdRaw);
  if (!endId || !localId || !sessionId || localId === sessionId) return;
  await withState((st) => {
    const prev = bindingOf(st, sessionId, endId);
    if (!prev?.localId) {
      setBinding(st, sessionId, endId, {
        localId,
        status: 'observed',
        error: '',
        lastHash: '',
        lastSyncedAt: 0,
      });
      return;
    }
    if (prev.localId === localId) return;
    const aliases = new Set(Array.isArray(prev.aliases) ? prev.aliases.map(String) : []);
    aliases.add(String(prev.localId));
    aliases.add(localId);
    setBinding(st, sessionId, endId, { aliases: [...aliases] });
  }).catch(() => {});
}

const flushingEnds = new Set();
let flushTimer = null;

export async function flushPendingSync({ endId = '' } = {}) {
  const targets = endId ? [normalizeId(endId)] : configuredEnds().map((e) => e.id);
  await Promise.all(
    targets.map(async (id) => {
      if (!id || flushingEnds.has(id)) return;
      flushingEnds.add(id);
      try {
        const pending = await withState((st) => [...(st.pending?.[id] || [])]);
        for (const sid of pending) {
          const caps = await getSessionSyncCapabilities(id);
          if (caps.ok && (!caps.configured || !caps.capabilities.write)) {
            // 端明确没有可写适配器：清掉自动队列，避免每次重连都重试；需要时手动同步再触发
            await withState((st) => removePending(st, id, sid));
            continue;
          }
          if (!caps.ok) continue; // 暂时不可达，保留待同步
          const res = await syncSessionToEnd(sid, id, { fromPending: true });
          if (res.ok || res.skipped) {
            await withState((st) => removePending(st, id, sid));
          } else if (!res.configured) {
            await withState((st) => removePending(st, id, sid));
          }
        }
      } finally {
        flushingEnds.delete(id);
      }
    }),
  );
}

export async function onHandConnected(endIdRaw) {
  const endId = normalizeId(endIdRaw);
  if (!endId) return;
  clearSessionSyncCaps(endId);
  await flushPendingSync({ endId }).catch(() => {});
}

/** 每轮对话结束后标记：除来源端外的各端加入待同步；来源端若之前同步/观察到本地 id，也允许后续续聊回写到同一会话。 */
export function onSessionUpdated(sessionId, { sourceEnd = '' } = {}) {
  const sid = cleanId(sessionId);
  const src = normalizeId(sourceEnd);
  if (!sid) return;
  void (async () => {
    const ends = configuredEnds().filter((e) => e.id !== src);
    if (!ends.length) return;
    await withState((st) => {
      for (const e of ends) addPending(st, e.id, sid);
    });
  })()
    .then(() => {
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void flushPendingSync().catch(() => {});
      }, 1200);
      flushTimer.unref?.();
    })
    .catch(() => {});
}

export async function getSessionSyncStatus() {
  const ends = configuredEnds();
  const st = await loadState();
  const rows = await Promise.all(
    ends.map(async (e) => {
      const caps = await getSessionSyncCapabilities(e.id);
      let boundSessions = 0;
      for (const byEnd of Object.values(st.bindings || {})) if (byEnd?.[e.id]?.localId) boundSessions += 1;
      return {
        id: e.id,
        name: e.name,
        configured: caps.configured,
        adapter: caps.adapter,
        capabilities: caps.capabilities,
        error: caps.error,
        pending: (st.pending?.[e.id] || []).length,
        boundSessions,
      };
    }),
  );
  return { ok: true, ends: rows };
}

/** 测试/维护用：清空内存缓存（不影响磁盘状态）。 */
export function resetSessionSyncRuntime() {
  capCache.clear();
  flushingEnds.clear();
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
}
