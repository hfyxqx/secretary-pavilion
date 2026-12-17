// 普通连接（聊天接入）的 per-agent 口令：一个 agent 一个令牌，用口令直接识别端身份
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';
import { atomicWrite, readFileIfExists } from './util.js';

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
  for (const rec of Object.values(map)) {
    if (rec?.token && rec.token === t) return { ...rec };
  }
  return null;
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
