// 新 agent 客户端的“已连接并发送过测试”收尾：挑主系统提示词、纠正软件名、写入 tools.md 对应分节
import * as prompt from './prompt.js';
import * as store from './store.js';
import * as toolsDoc from './toolsDoc.js';
import { cleanAgentId, ensureAgentToken, listAgentTokens, markAgentConfirmed } from './agentTokens.js';

/**
 * 统一新旧连接：注册表里已连过代理、但还没有专属口令记录的端（例如早期用全局 authToken 连的 Operit）
 * 补建专属口令；若它的系统提示词已经落在 tools.md `end:<id>` 分节，则标成“已确认/已处理”。
 * 幂等：已有口令的端不动，只补 confirmed 状态。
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

export async function confirmNewAgent(endIdRaw) {
  const id = cleanAgentId(endIdRaw);
  if (!id) throw new Error('缺少 agent id');
  const tokens = await listAgentTokens();
  const tokenRec = tokens.find((t) => t.id === id);
  if (!tokenRec) throw new Error(`还没有为 ${id} 生成接入口令`);
  const reg = store.getRegistry();
  const endRec = reg.ends?.[id] || null;
  const captures = await prompt.latestCaptures();
  const cap = captures?.[id] || null;
  if (!endRec && !cap) {
    throw new Error(`还没检测到 ${tokenRec.name || id} 用这个口令连过代理：先在客户端里发一条测试消息，再回来点这个按钮`);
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

  // 顺手让该端的专属口令记录显示名跟上（仅当它还是默认 id 名时）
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
