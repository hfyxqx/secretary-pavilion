import path from 'node:path';
import { promises as fs } from 'node:fs';
import { DATA_DIR } from './config.js';
import { atomicWrite, ensureDir, genId, readFileIfExists } from './util.js';

export const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
export const REGISTRY_FILE = path.join(DATA_DIR, 'registry.json');
export const PENDING_FILE = path.join(DATA_DIR, 'pending.json');

export async function initData() {
  await ensureDir(DATA_DIR);
  await ensureDir(SESSIONS_DIR);
}

let registry = { ends: {}, tools: {}, clients: {} };

export async function loadRegistry() {
  const text = await readFileIfExists(REGISTRY_FILE);
  if (text) {
    try {
      registry = JSON.parse(text);
    } catch {
      registry = { ends: {}, tools: {}, clients: {} };
    }
  }
  registry.ends ||= {};
  registry.tools ||= {};
  registry.clients ||= {};
  // 旧数据里 lastRequest 会带消息正文；载入时清掉正文只保留长度（内存里的新鲜快照仍供管理端查看）
  for (const c of Object.values(registry.clients)) {
    const msgs = c?.lastRequest?.messages;
    if (!Array.isArray(msgs)) continue;
    for (const m of msgs) {
      if (m && typeof m === 'object' && 'content' in m) {
        if (m.chars === undefined) m.chars = String(m.content ?? '').length;
        delete m.content;
      }
    }
  }
  // 兼容旧数据：只聊过天、没走过端执行器注册的客户端也补登成设备
  for (const [id, c] of Object.entries(registry.clients)) {
    if (!registry.ends[id]) {
      const seen = Number(c?.lastSeen) || Date.now();
      registry.ends[id] = { id, name: id, lastSeen: seen, addedAt: seen, nameSource: 'default' };
    }
  }
  return registry;
}

export function getRegistry() {
  return registry;
}

async function saveRegistry() {
  // 落盘副本不写最近请求的消息正文（只留 chars），避免 registry.json 泄露聊天内容
  const persisted = JSON.parse(JSON.stringify(registry));
  for (const c of Object.values(persisted.clients || {})) {
    const msgs = c?.lastRequest?.messages;
    if (!Array.isArray(msgs)) continue;
    for (const m of msgs) {
      if (m && typeof m === 'object' && 'content' in m) {
        if (m.chars === undefined) m.chars = String(m.content ?? '').length;
        delete m.content;
      }
    }
  }
  await atomicWrite(REGISTRY_FILE, JSON.stringify(persisted, null, 2));
}

let registryWriteTimer = null;

/** touchClient 高频调用：防抖合并写（500ms 尾窗），registry 非关键数据，短暂延迟可接受。 */
function scheduleRegistryWrite() {
  if (registryWriteTimer) return;
  registryWriteTimer = setTimeout(() => {
    registryWriteTimer = null;
    saveRegistry().catch(() => {});
  }, 500);
  registryWriteTimer.unref?.();
}

export async function registerEnd(id, name) {
  registry.ends ||= {};
  const cur = registry.ends[id];
  const given = String(name || '').trim();
  const now = Date.now();
  registry.ends[id] = {
    ...(cur || {}),
    id,
    name: given || cur?.name || id,
    lastSeen: now,
    addedAt: cur?.addedAt || now,
    nameSource: given ? 'registered' : cur?.nameSource || 'default',
    // 记录对方走过端协议（/v1/end/register|tools），用于判断是否可能领取技能传送
    endProtocolAt: cur?.endProtocolAt || now,
    endProtocolSeenAt: now,
  };
  await saveRegistry();
}

/**
 * 把一个自动登记（非端执行器显式注册）的端改挂到新 id 名下，用于旧数据修正：
 * 例如以前不带 X-End-Id 的 Operit 请求全记在 desktop，现在改回 operit。
 * 端执行器显式注册过的 desktop 不迁移；改名后与原 id 合并保留最近联系时间。
 */
export async function renameEnd(oldId, newId, { name = '' } = {}) {
  registry.ends ||= {};
  registry.tools ||= {};
  registry.clients ||= {};
  if (!oldId || !newId || oldId === newId) return false;
  const oldEnd = registry.ends[oldId];
  const oldClient = registry.clients[oldId];
  if (!oldEnd && !oldClient) return false;
  if (oldEnd?.nameSource === 'registered') return false;
  const now = Date.now();
  const prevEnd = registry.ends[newId];
  const givenName = String(name || '').trim();
  registry.ends[newId] = {
    ...(oldEnd || {}),
    ...(prevEnd || {}),
    id: newId,
    name: givenName || prevEnd?.name || oldEnd?.name || newId,
    lastSeen: Math.max(Number(oldEnd?.lastSeen) || 0, Number(prevEnd?.lastSeen) || 0) || now,
    addedAt: Math.min(Number(oldEnd?.addedAt) || now, Number(prevEnd?.addedAt) || now),
    nameSource: prevEnd?.nameSource === 'registered' ? 'registered' : 'chat',
  };
  if (registry.tools[oldId] && !registry.tools[newId]) {
    registry.tools[newId] = registry.tools[oldId];
    delete registry.tools[oldId];
  }
  if (oldClient) {
    const prevClient = registry.clients[newId];
    registry.clients[newId] = {
      ...oldClient,
      ...(prevClient || {}),
      lastSeen: Math.max(Number(oldClient.lastSeen) || 0, Number(prevClient?.lastSeen) || 0),
      count: (Number(oldClient.count) || 0) + (Number(prevClient?.count) || 0),
      lastRequest: prevClient?.lastRequest || oldClient.lastRequest,
    };
    delete registry.clients[oldId];
  }
  delete registry.ends[oldId];
  await saveRegistry();
  return true;
}

/**
 * 刷新设备最近联系时间；设备不存在时自动登记（对话请求也会走这里）。
 * 传入 name（识别出的 agent 软件名）时：占位名或上次聊天自动识别出的名字可被更新，
 * 端执行器自己注册的名字不覆盖。
 */
export function touchEnd(id, { name = '' } = {}) {
  registry.ends ||= {};
  const now = Date.now();
  const suggested = String(name || '').trim();
  const cur = registry.ends[id];
  if (!cur) {
    registry.ends[id] = {
      id,
      name: suggested || id,
      lastSeen: now,
      addedAt: now,
      nameSource: suggested ? 'chat' : 'default',
    };
    scheduleRegistryWrite();
    return true;
  }
  cur.lastSeen = now;
  const autoName = cur.nameSource !== 'registered' && (cur.nameSource === 'chat' || !cur.nameSource);
  if (suggested && (cur.name === id || !cur.name || autoName) && cur.name !== suggested) {
    cur.name = suggested;
    cur.nameSource = 'chat';
    scheduleRegistryWrite();
  }
  return false;
}

const authFails = new Map();

export function recordAuthFail(endId) {
  const key = endId || 'unknown';
  authFails.set(key, (authFails.get(key) || 0) + 1);
}

export function getAuthFails() {
  return Object.fromEntries(authFails.entries());
}

export function clearAuthFails() {
  authFails.clear();
}

/** 删除一个端的全部登记（设备、客户端、工具）；聊天会话不在注册表里，不受影响。 */
export async function removeEnd(id) {
  registry.ends ||= {};
  registry.tools ||= {};
  registry.clients ||= {};
  let removed = false;
  for (const map of [registry.ends, registry.clients, registry.tools]) {
    if (map[id]) {
      delete map[id];
      removed = true;
    }
  }
  if (removed) await saveRegistry();
  return removed;
}

export function touchClient(id, snapshot) {
  registry.clients ||= {};
  const prev = registry.clients[id] || { count: 0 };
  registry.clients[id] = {
    lastSeen: Date.now(),
    count: (prev.count || 0) + 1,
    ...(snapshot ? { lastRequest: snapshot } : {}),
  };
  scheduleRegistryWrite();
}

export async function setEndTools(id, tools) {
  registry.tools[id] = tools;
  await saveRegistry();
}

export function sanitizeSessionId(id) {
  return String(id || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || genId('s');
}

const sessionCache = new Map();
const SESSION_CACHE_MAX = 100;

/** 有上限的 LRU：命中或写入时移到队尾，超出上限淘汰最久未用的。 */
function cacheSession(id, session) {
  sessionCache.delete(id);
  sessionCache.set(id, session);
  while (sessionCache.size > SESSION_CACHE_MAX) {
    const oldest = sessionCache.keys().next().value;
    sessionCache.delete(oldest);
  }
}

export async function getSession(id) {
  const safe = sanitizeSessionId(id);
  if (sessionCache.has(safe)) {
    const cached = sessionCache.get(safe);
    cacheSession(safe, cached);
    return cached;
  }
  const text = await readFileIfExists(path.join(SESSIONS_DIR, `${safe}.json`));
  if (!text) return null;
  try {
    const session = JSON.parse(text);
    cacheSession(safe, session);
    return session;
  } catch {
    return null;
  }
}

const deferredSaves = new Map();

/**
 * 保存会话。defer=true 时 500ms 尾窗合并写（工具循环中间轮用，末轮仍立即落盘）。
 * 立即写会取消同会话的待执行防抖，避免旧排期覆盖新内容。
 */
export async function saveSession(session, { defer = false } = {}) {
  const id = sanitizeSessionId(session.id);
  session.updatedAt = Date.now();
  cacheSession(id, session);
  if (!defer) {
    const timer = deferredSaves.get(id);
    if (timer) {
      clearTimeout(timer);
      deferredSaves.delete(id);
    }
    await atomicWrite(path.join(SESSIONS_DIR, `${id}.json`), JSON.stringify(session, null, 2));
    return;
  }
  if (deferredSaves.has(id)) return;
  const timer = setTimeout(() => {
    deferredSaves.delete(id);
    saveSession(session).catch(() => {});
  }, 500);
  timer.unref?.();
  deferredSaves.set(id, timer);
}

/** 删除会话 JSON（tidy 删除档 / 手动删除时调用；记忆权威在 transcript_events，见 archive）。 */
export async function removeSessionJson(id) {
  const safe = sanitizeSessionId(id);
  sessionCache.delete(safe);
  try {
    await fs.unlink(path.join(SESSIONS_DIR, `${safe}.json`));
    return true;
  } catch (e) {
    return e.code === 'ENOENT' ? false : Promise.reject(e);
  }
}

export function createSession(id, endId) {
  const now = Date.now();
  return {
    id: sanitizeSessionId(id),
    createdAt: now,
    updatedAt: now,
    ends: { [endId]: { lastAt: now } },
    messages: [],
  };
}

export function addMessage(session, msg) {
  const m = { id: genId('m'), createdAt: Date.now(), ...msg };
  session.messages.push(m);
  if (msg.sourceEnd) {
    session.ends[msg.sourceEnd] ||= {};
    session.ends[msg.sourceEnd].lastAt = Date.now();
  }
  return m;
}

export async function listSessions() {
  let files = [];
  try {
    files = await fs.readdir(SESSIONS_DIR);
  } catch {
    return [];
  }
  const loaded = await Promise.all(
    files
      .filter((f) => f.endsWith('.json'))
      .map(async (f) => {
        const id = f.replace(/\.json$/, '');
        const cached = sessionCache.get(id);
        if (cached) {
          cacheSession(id, cached);
          return cached;
        }
        const text = await readFileIfExists(path.join(SESSIONS_DIR, f));
        if (!text) return null;
        try {
          const session = JSON.parse(text);
          cacheSession(id, session);
          return session;
        } catch {
          return null;
        }
      }),
  );
  const out = [];
  for (const s of loaded) {
    if (!s) continue;
    // 辅助会话（起标题/命令审批等客户端内部调用）不列入正常会话列表；文件保留
    if (s.auxiliary === true) continue;
    const firstUser = (s.messages || []).find((m) => m.role === 'user');
    if (typeof firstUser?.content === 'string' && /^The following command was flagged\b/i.test(firstUser.content.trim())) continue;
    out.push({
      id: s.id,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messageCount: (s.messages || []).length,
      ends: Object.keys(s.ends || {}),
      lastUser: [...(s.messages || [])].reverse().find((m) => m.role === 'user')?.content?.slice(0, 80) || '',
    });
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return out;
}

export async function loadPending() {
  const text = await readFileIfExists(PENDING_FILE);
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export async function savePending(pending) {
  await atomicWrite(PENDING_FILE, JSON.stringify(pending, null, 2));
}
