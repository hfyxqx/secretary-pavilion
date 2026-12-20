// 普通连接（聊天接入）的 per-agent 口令：一个 agent 一个令牌，用口令直接识别端身份
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';
import { atomicWrite, readFileIfExists, sha256Equal } from './util.js';

const TOKENS_FILE = () => path.join(DATA_DIR, 'agent-tokens.json');
let chain = Promise.resolve();

function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function cleanAgentId(v) {
  return String(v || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

export async function loadAgentTokens() {
  const text = await readFileIfExists(TOKENS_FILE()).catch(() => null);
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function saveAgentTokens(map) {
  await atomicWrite(TOKENS_FILE(), `${JSON.stringify(map, null, 2)}\n`);
}

/** 给一个 agent 生成/复用专属口令（同一个 id 稳定不变）。 */
export async function ensureAgentToken({ id, name = '' } = {}) {
  return withLock(async () => {
    const agentId = cleanAgentId(id);
    if (!agentId) throw new Error('缺少 agent id');
    const map = await loadAgentTokens();
    const prev = map[agentId];
    const nextName = String(name || '').trim() || prev?.name || agentId;
    if (!prev?.token) {
      map[agentId] = {
        id: agentId,
        name: nextName,
        token: `spa_${crypto.randomBytes(24).toString('hex')}`,
        createdAt: new Date().toISOString(),
      };
      await saveAgentTokens(map);
    } else if (nextName !== prev.name) {
      prev.name = nextName;
      await saveAgentTokens(map);
    }
    return { ...map[agentId] };
  });
}

/** 为每个 agent 分配独立的桥接端口、手机侧助手本地端口与电脑侧 tailnet 转发端口（同机多 agent 各用各的，不共用）。 */
export async function ensureAgentPorts(id) {
  return withLock(async () => {
    const agentId = cleanAgentId(id);
    const map = await loadAgentTokens();
    const rec = map[agentId];
    if (!rec) throw new Error(`缺少 agent 记录: ${agentId}`);
    const others = Object.entries(map).filter(([k]) => k !== agentId).map(([, r]) => r || {});
    const usedBridge = new Set(others.map((r) => Number(r.bridgePort)).filter((n) => Number.isInteger(n) && n > 0));
    const usedMobile = new Set(others.map((r) => Number(r.mobilePort)).filter((n) => Number.isInteger(n) && n > 0));
    const usedForward = new Set(others.map((r) => Number(r.forwardPort)).filter((n) => Number.isInteger(n) && n > 0));
    let changed = false;
    if (!Number.isInteger(rec.bridgePort) || rec.bridgePort < 1024 || usedBridge.has(rec.bridgePort)) {
      let port = 8765;
      while (usedBridge.has(port)) port += 1;
      rec.bridgePort = port;
      changed = true;
    }
    if (
      !Number.isInteger(rec.mobilePort) ||
      rec.mobilePort < 1024 ||
      usedMobile.has(rec.mobilePort) ||
      rec.mobilePort === rec.bridgePort
    ) {
      let port = 18787;
      while (usedMobile.has(port) || port === rec.bridgePort) port += 1;
      rec.mobilePort = port;
      changed = true;
    }
    if (
      !Number.isInteger(rec.forwardPort) ||
      rec.forwardPort < 1024 ||
      usedForward.has(rec.forwardPort) ||
      rec.forwardPort === rec.bridgePort ||
      rec.forwardPort === rec.mobilePort
    ) {
      let port = 19787;
      while (usedForward.has(port) || port === rec.bridgePort || port === rec.mobilePort) port += 1;
      rec.forwardPort = port;
      changed = true;
    }
    if (changed) await saveAgentTokens(map);
    return { bridgePort: rec.bridgePort, mobilePort: rec.mobilePort, forwardPort: rec.forwardPort };
  });
}

/** 标记这个 agent 已确认连上并处理过系统提示词（管理端据此收起 API 地址/口令）。 */
export async function markAgentConfirmed(id, meta = {}) {
  return withLock(async () => {
    const agentId = cleanAgentId(id);
    const map = await loadAgentTokens();
    const rec = map[agentId];
    if (!rec) return null;
    rec.confirmedAt = new Date().toISOString();
    if (meta.name) rec.confirmedName = String(meta.name).slice(0, 80);
    if (Number.isFinite(Number(meta.promptChars))) rec.promptChars = Number(meta.promptChars);
    await saveAgentTokens(map);
    return { ...rec };
  });
}

export async function listAgentTokens() {
  const map = await loadAgentTokens();
  return Object.values(map).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

export async function findAgentByToken(token) {
  const t = String(token || '').trim();
  if (!t) return null;
  const map = await loadAgentTokens();
  let matched = null;
  for (const rec of Object.values(map)) {
    if (rec?.token && sha256Equal(rec.token, t)) matched = { ...rec };
  }
  return matched;
}

export async function removeAgentToken(id) {
  return withLock(async () => {
    const agentId = cleanAgentId(id);
    const map = await loadAgentTokens();
    if (!map[agentId]) return false;
    delete map[agentId];
    await saveAgentTokens(map);
    return true;
  });
}
