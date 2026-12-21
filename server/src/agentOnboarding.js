// 新 agent 客户端的“已连接并发送过测试”收尾：挑主系统提示词、纠正软件名、写入 tools.md 对应分节
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { DATA_DIR, CONFIG_FILE, getConfig } from './config.js';
import { atomicWrite, ensureDir, readFileIfExists } from './util.js';
import * as prompt from './prompt.js';
import * as store from './store.js';
import * as toolsDoc from './toolsDoc.js';
import { cleanAgentId, ensureAgentToken, listAgentTokens, markAgentConfirmed, removeAgentToken } from './agentTokens.js';

/**
 * 统一新旧连接：注册表里已连过代理、但还没有专属密钥记录的端（例如早期用全局 authToken 连的 Operit）
 * 补建专属密钥；若它的系统提示词已经落在 tools.md `end:<id>` 分节，则标成“已确认/已处理”。
 * 幂等：已有密钥的端不动，只补 confirmed 状态。
 */
export async function backfillAgentConnections() {
  const reg = store.getRegistry();
  const ends = reg.ends || {};
  if (!Object.keys(ends).length) return { created: [], confirmed: [] };
  const existing = await listAgentTokens();
  const byId = new Map(existing.map((t) => [t.id, t]));
  const captures = await prompt.latestCaptures().catch(() => ({}));
  const sections = await toolsDoc.listSections().catch(() => []);
  const secById = new Map(sections.filter((s) => String(s.key || '').startsWith('end:')).map((s) => [String(s.key).slice(4), s]));
  const created = [];
  const confirmed = [];
  for (const [rawId, end] of Object.entries(ends)) {
    const id = cleanAgentId(rawId);
    if (!id || id !== String(rawId).toLowerCase()) continue;
    let rec = byId.get(id);
    if (!rec) {
      rec = await ensureAgentToken({ id, name: end?.name || rawId });
      byId.set(id, rec);
      created.push(id);
    }
    if (!rec.confirmedAt) {
      const sec = secById.get(id);
      if (sec && String(sec.content || '').trim()) {
        const cap = captures?.[id];
        const chars = String(sec.content || '').trim().length || String(cap?.content || '').length;
        await markAgentConfirmed(id, { name: end?.name || rec.name || id, promptChars: chars });
        confirmed.push(id);
      }
    }
  }
  return { created, confirmed };
}

/**
 * 彻底移除一个 agent 的连接与相关记录：密钥、桥接配置与转发表、设备登记、截取的提示词、
 * tools.md 分节、技能传送记录。先删登记再删密钥，避免期间刷新列表触发 backfill 复活；
 * 聊天会话与知识库内容不动。
 */
export async function removeAgentConnection(endIdRaw) {
  const id = cleanAgentId(endIdRaw);
  if (!id) throw new Error('缺少 agent id');
  const cleaned = {};
  cleaned.end = await store.removeEnd(id);
  cleaned.token = await removeAgentToken(id);
  const mcp = await import('./mcpHands.js');
  cleaned.hand = await mcp.removeHandConfig(id);
  cleaned.captures = await prompt.removeEndPromptData(id);
  const sec = await toolsDoc.removeSection(`end:${id}`);
  cleaned.toolsSection = sec.removed;
  const deliver = await import('./skills/deliver.js');
  cleaned.deliveries = await deliver.removeDeliveriesForEnd(id);
  return { ok: true, id, cleaned };
}

/**
 * 重置引导状态 + 清空全部 agent 接入记录（用于重测全流程）：引导步骤/完成标记复位，
 * 所有端的密钥、桥接配置与转发表、设备登记、截取提示词、tools.md 的 end:* 分节、
 * 技能传送记录、统一提示词一起清理；聊天、记忆、知识库、核心文档、模型配置不动。
 * 清理前把受影响文件备份到 data/backups/reset-<时间戳>/，可找回。
 */
export async function resetOnboardingData() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(DATA_DIR, 'backups', `reset-${stamp}`);
  await ensureDir(backupDir);
  const backupFile = async (rel, src) => {
    const text = await readFileIfExists(src).catch(() => null);
    if (text === null) return;
    const dst = path.join(backupDir, rel);
    await ensureDir(path.dirname(dst));
    await atomicWrite(dst, text);
  };
  await backupFile('setup.json', path.join(DATA_DIR, 'setup.json'));
  await backupFile('agent-tokens.json', path.join(DATA_DIR, 'agent-tokens.json'));
  await backupFile('registry.json', path.join(DATA_DIR, 'registry.json'));
  await backupFile('skill-deliveries.json', path.join(DATA_DIR, 'skill-deliveries.json'));
  await backupFile('tools.md', path.join(DATA_DIR, 'consciousness', 'tools.md'));
  await backupFile('config.json', CONFIG_FILE);
  const promptsDir = path.join(DATA_DIR, 'prompts');
  const promptFiles = await fs.readdir(promptsDir).catch(() => []);
  for (const f of promptFiles) {
    if (/\.(json|md)$/i.test(f)) {
      await backupFile(path.join('prompts', f), path.join(promptsDir, f)).catch(() => {});
    }
  }

  const ids = new Set();
  for (const id of Object.keys(store.getRegistry().ends || {})) ids.add(String(id).toLowerCase());
  for (const rec of await listAgentTokens()) if (rec?.id) ids.add(String(rec.id).toLowerCase());
  for (const h of Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands : []) {
    if (h && h.id) ids.add(String(h.id).toLowerCase());
  }
  for (const f of promptFiles) {
    const m = /^(.+)\.json$/i.exec(f);
    if (!m || m[1] === 'unified.meta') continue;
    ids.add(m[1].toLowerCase());
  }
  const removedAgents = [];
  for (const id of [...ids].sort()) {
    try {
      const out = await removeAgentConnection(id);
      if (out?.ok) removedAgents.push(id);
    } catch {
      // 单个失败不阻断其余清理
    }
  }
  for (const sec of await toolsDoc.listSections().catch(() => [])) {
    if (String(sec.key || '').startsWith('end:')) await toolsDoc.removeSection(sec.key).catch(() => {});
  }
  for (const id of ids) await prompt.removeEndPromptData(id).catch(() => {});
  for (const f of ['unified.md', 'unified.meta.json']) await fs.unlink(path.join(promptsDir, f)).catch(() => {});
  store.clearAuthFails();
  await fs.unlink(path.join(DATA_DIR, 'setup.json')).catch(() => {});
  const backupRel = path.relative(DATA_DIR, backupDir).replace(/\\/g, '/');
  return { ok: true, backupDir: backupRel, removedAgents };
}

const autoConfirmRunning = new Set();

/** 新 agent 首次发过测试消息并截取到主系统提示词后，自动完成接入收尾（等价于点“已连接并发送过测试”）。 */
export async function autoConfirmNewAgent(endIdRaw) {
  const id = cleanAgentId(endIdRaw);
  if (!id || autoConfirmRunning.has(id)) return null;
  autoConfirmRunning.add(id);
  try {
    const tokens = await listAgentTokens();
    const tokenRec = tokens.find((t) => t.id === id);
    if (!tokenRec || tokenRec.confirmedAt) return null;
    const captures = await prompt.latestCaptures().catch(() => ({}));
    const cap = captures?.[id] || null;
    if (!cap || !String(cap.content || '').trim()) return null;
    return await confirmNewAgent(id);
  } catch {
    return null;
  } finally {
    autoConfirmRunning.delete(id);
  }
}

export async function confirmNewAgent(endIdRaw) {
  const id = cleanAgentId(endIdRaw);
  if (!id) throw new Error('缺少 agent id');
  const tokens = await listAgentTokens();
  const tokenRec = tokens.find((t) => t.id === id);
  if (!tokenRec) throw new Error(`还没有为 ${id} 生成接入密钥`);
  const reg = store.getRegistry();
  const endRec = reg.ends?.[id] || null;
  const captures = await prompt.latestCaptures();
  const cap = captures?.[id] || null;
  if (!endRec && !cap) {
    throw new Error(`还没检测到 ${tokenRec.name || id} 用这个密钥连过代理：先在客户端里发一条测试消息，再回来点这个按钮`);
  }
  if (!cap || !String(cap.content || '').trim()) {
    throw new Error(`${tokenRec.name || id} 已经连上，但还没截取到系统提示词：确认客户端会发送 system 提示词后再点一次`);
  }
  const content = String(cap.content || '');
  let software = prompt.guessSoftware(cap.userAgent || '', [content]) || cap.software || endRec?.name || tokenRec.name || id;
  if (/^openai$/i.test(software) && /hermes/i.test(content)) software = 'Hermes';

  // 纠正端在注册表里的显示名（只改自动来源，不覆盖端执行器自己注册的名字）
  store.touchEnd(id, { name: software });
  const afterReg = store.getRegistry().ends?.[id];
  const displayName = afterReg?.name || software;

  // 系统提示词按软件分节写进 tools.md（end:<id>）；已有手改分节则保留不覆盖
  const sections = await toolsDoc.listSections();
  const existing = sections.find((s) => s.key === `end:${id}`);
  let toolsSection;
  if (existing && String(existing.content || '').trim()) {
    toolsSection = { saved: false, kept: true, title: existing.title, chars: existing.content.length };
  } else {
    const up = await toolsDoc.upsertSection({
      key: `end:${id}`,
      title: `${displayName}（${id}）`,
      content,
    });
    toolsSection = { saved: true, kept: false, title: up.title, chars: up.chars };
  }

  // 顺手让该端的专属密钥记录显示名跟上（仅当它还是默认 id 名时）
  if (tokenRec && (!tokenRec.name || tokenRec.name.toLowerCase() === id)) {
    const { ensureAgentToken } = await import('./agentTokens.js');
    await ensureAgentToken({ id, name: displayName });
  }
  const { markAgentConfirmed } = await import('./agentTokens.js');
  await markAgentConfirmed(id, { name: displayName, promptChars: content.length });

  return {
    ok: true,
    id,
    name: displayName,
    software,
    prompt: {
      chars: content.length,
      capturedAt: cap.capturedAt || null,
      userAgent: cap.userAgent || '',
    },
    toolsSection,
  };
}
