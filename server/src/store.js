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
  return registry;
}

export function getRegistry() {
  return registry;
}

async function saveRegistry() {
  await atomicWrite(REGISTRY_FILE, JSON.stringify(registry, null, 2));
}

export async function registerEnd(id, name) {
  registry.ends[id] = { id, name: name || id, lastSeen: Date.now() };
  await saveRegistry();
}

export function touchEnd(id) {
  if (registry.ends[id]) registry.ends[id].lastSeen = Date.now();
}

const authFails = new Map();

export function recordAuthFail(endId) {
  const key = endId || 'unknown';
  authFails.set(key, (authFails.get(key) || 0) + 1);
}

export function getAuthFails() {
  return Object.fromEntries(authFails.entries());
}

export function touchClient(id, snapshot) {
  registry.clients ||= {};
  const prev = registry.clients[id] || { count: 0 };
  registry.clients[id] = {
    lastSeen: Date.now(),
    count: (prev.count || 0) + 1,
    ...(snapshot ? { lastRequest: snapshot } : {}),
  };
  saveRegistry().catch(() => {});
}

export async function setEndTools(id, tools) {
  registry.tools[id] = tools;
  await saveRegistry();
}

export function sanitizeSessionId(id) {
  return String(id || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || genId('s');
}

const sessionCache = new Map();

export async function getSession(id) {
  const safe = sanitizeSessionId(id);
  if (sessionCache.has(safe)) return sessionCache.get(safe);
  const text = await readFileIfExists(path.join(SESSIONS_DIR, `${safe}.json`));
  if (!text) return null;
  try {
    const session = JSON.parse(text);
    sessionCache.set(safe, session);
    return session;
  } catch {
    return null;
  }
}

export async function saveSession(session) {
  session.updatedAt = Date.now();
  sessionCache.set(sanitizeSessionId(session.id), session);
  await atomicWrite(
    path.join(SESSIONS_DIR, `${sanitizeSessionId(session.id)}.json`),
    JSON.stringify(session, null, 2),
  );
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

export function createSession(id, endId, fingerprint) {
  const now = Date.now();
  return {
    id: sanitizeSessionId(id),
    createdAt: now,
    updatedAt: now,
    fingerprint: fingerprint || null,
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
  const out = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const text = await readFileIfExists(path.join(SESSIONS_DIR, f));
    if (!text) continue;
    try {
      const s = JSON.parse(text);
      out.push({
        id: s.id,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        messageCount: (s.messages || []).length,
        ends: Object.keys(s.ends || {}),
        lastUser: [...(s.messages || [])].reverse().find((m) => m.role === 'user')?.content?.slice(0, 80) || '',
      });
    } catch {
      // skip broken files
    }
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return out;
}

export async function findSessionByFingerprint(fp) {
  if (!fp) return null;
  let files = [];
  try {
    files = await fs.readdir(SESSIONS_DIR);
  } catch {
    return null;
  }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const cached = sessionCache.get(f.replace(/\.json$/, ''));
    const s = cached || (await getSession(f.replace(/\.json$/, '')));
    if (s && s.fingerprint === fp) return s;
  }
  return null;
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
