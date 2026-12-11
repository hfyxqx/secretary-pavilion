import { getConfig } from './config.js';
import { composeInjection } from './identity.js';
import { annotateSource } from './marker.js';
import { getSystemPrompt } from './prompt.js';
import { estimateMessagesTokens } from './util.js';

function repairOrphans(messages) {
  const out = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    out.push(m);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const ids = new Set(m.tool_calls.map((t) => t.id));
      let j = i + 1;
      const have = new Set();
      while (j < messages.length && messages[j].role === 'tool') {
        have.add(messages[j].tool_call_id);
        out.push(messages[j]);
        j += 1;
      }
      for (const id of ids) {
        if (!have.has(id)) {
          out.push({
            role: 'tool',
            tool_call_id: id,
            content: JSON.stringify({ ok: false, error: 'proxy_restart' }),
            synthetic: true,
          });
        }
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return out;
}

function trimToBudget(systemParts, history) {
  const cfg = getConfig();
  const budget = Math.floor((cfg.contextLimit || 128000) * 0.8);
  let systemTokens = systemParts.reduce((n, m) => n + estimateMessagesTokens([m]), 0);
  const kept = [];
  let total = systemTokens;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const t = estimateMessagesTokens([history[i]]);
    if (total + t > budget && kept.length > 0) break;
    kept.unshift(history[i]);
    total += t;
  }
  return kept;
}

export async function buildContext(session, { requesterEnd, latestUserContent }) {
  const systemParts = [];

  // B 注入层：核心文档每轮无条件注入（固定顺序 + 每文件上限）
  try {
    const injection = await composeInjection();
    if (injection.text && injection.text.trim()) systemParts.push({ role: 'system', content: injection.text });
  } catch {
    // 注入失败不阻断
  }

  const systemPrompt = await getSystemPrompt();
  if (systemPrompt && systemPrompt.trim()) {
    systemParts.push({ role: 'system', content: systemPrompt });
  }

  let recallBlock = '';
  try {
    const { search } = await import('./memory/engine.js');
    const hits = await search(latestUserContent || '', getConfig().memoryRecallTopK || 5);
    if (hits.length) {
      recallBlock = `【相关记忆（每日/项目/知识库/索引）】\n${hits.map((h) => `- (${h.date}) ${h.line}`).join('\n')}`;
    }
  } catch {
    // 记忆检索失败不阻断
  }
  if (recallBlock) systemParts.push({ role: 'system', content: recallBlock });

  const rawHistory = [];
  for (const m of session.messages) {
    if (m.role === 'user') {
      rawHistory.push({ role: 'user', content: annotateSource(m.content, m.sourceEnd || 'unknown') });
    } else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || '' };
      if (m.tool_calls?.length) msg.tool_calls = m.tool_calls;
      rawHistory.push(msg);
    } else if (m.role === 'tool') {
      rawHistory.push({ role: 'tool', tool_call_id: m.tool_call_id, content: m.content });
    }
  }

  const repaired = repairOrphans(rawHistory);
  const trimmed = trimToBudget(systemParts, repaired);
  return [...systemParts, ...trimmed];
}
