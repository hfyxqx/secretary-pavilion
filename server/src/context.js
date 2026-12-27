import { getConfig } from './config.js';
import { composeInjection } from './identity.js';
import { annotateSource } from './marker.js';
import { getSystemPrompt, isBridgeSetupCommand, latestCaptures } from './prompt.js';
import { getRegistry } from './store.js';
import * as mcpHands from './mcpHands.js';
import { createLogger, estimateMessagesTokens } from './util.js';

const log = createLogger('context');

function repairOrphans(messages, reason = 'tool_result_missing') {
  const out = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (m.role === 'tool') {
      // 没有对应 assistant tool_call 的孤立结果：丢弃，避免上游拒绝
      i += 1;
      continue;
    }
    out.push(m);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const ids = m.tool_calls.map((t) => t.id).filter(Boolean);
      const idSet = new Set(ids);
      let j = i + 1;
      const have = new Set();
      while (j < messages.length && messages[j].role === 'tool') {
        if (idSet.has(messages[j].tool_call_id)) {
          have.add(messages[j].tool_call_id);
          out.push(messages[j]);
        }
        j += 1;
      }
      for (const id of ids) {
        if (!have.has(id)) {
          out.push({
            role: 'tool',
            tool_call_id: id,
            content: JSON.stringify({ ok: false, error: reason }),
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

function historyUnits(history) {
  const units = [];
  let i = 0;
  while (i < history.length) {
    const m = history[i];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const unit = [m];
      let j = i + 1;
      while (j < history.length && history[j].role === 'tool') {
        unit.push(history[j]);
        j += 1;
      }
      units.push(unit);
      i = j;
      continue;
    }
    if (m.role === 'tool') {
      i += 1; // 孤立 tool 不单独成组
      continue;
    }
    units.push([m]);
    i += 1;
  }
  return units;
}

function trimToBudget(systemParts, history) {
  const cfg = getConfig();
  const budget = Math.floor((cfg.contextLimit || 128000) * 0.8);
  const systemTokens = systemParts.reduce((n, m) => n + estimateMessagesTokens([m]), 0);
  const units = historyUnits(history);
  const keptUnits = [];
  let total = systemTokens;
  for (let i = units.length - 1; i >= 0; i -= 1) {
    const unit = units[i];
    const t = unit.reduce((n, m) => n + estimateMessagesTokens([m]), 0);
    if (total + t > budget && keptUnits.length > 0) break;
    keptUnits.unshift(unit);
    total += t;
  }
  return keptUnits.flat();
}

/** 从客户端系统提示词里提取它自带的本地工具名与调用约定（Operit 用 XML <tool name="…">）。 */
export function extractPromptTools(promptText) {
  const text = String(promptText || '');
  const names = [];
  if (text) {
    const re = /^###\s+([A-Za-z0-9_.:-]{1,64})\s*$/gm;
    let m;
    while ((m = re.exec(text))) {
      if (!names.includes(m[1])) names.push(m[1]);
    }
  }
  const xml = /<tool\s+name\s*=/.test(text) || /使用以下格式[\s\S]{0,300}<tool\b/.test(text);
  return { names: names.slice(0, 60), xml };
}

/** 解析当前这只手的上下文：端 id + 截取到的软件名/提示词。 */
async function resolveHandContext(endId) {
  const id = String(endId || '').toLowerCase();
  let software = '';
  let handPrompt = '';
  if (id) {
    try {
      const captures = await latestCaptures();
      const cap = captures?.[id];
      software = String(cap?.software || '').trim();
      handPrompt = String(cap?.content || '');
    } catch {
      // 读取失败不阻断
    }
  }
  return { endId: id, software, handPrompt };
}

/** 当前发言的这只「手」是谁：来自发起请求的 endId + 已截取的系统提示词软件名。 */
async function currentHandBlock(endId, handCtx = null, clientToolNames = []) {
  const id = String(endId || '').toLowerCase();
  if (!id) return '';
  const resolved = handCtx || (await resolveHandContext(endId));
  const software = resolved.software;
  const promptText = resolved.handPrompt || '';
  const registry = getRegistry();
  const name = registry.ends?.[id]?.name || '';
  const regTools = (registry.tools?.[id] || [])
    .map((t) => t?.function?.name)
    .filter(Boolean)
    .slice(0, 40);
  const promptTools = extractPromptTools(promptText);
  const hands = mcpHands.getMcpHandsStatus();
  const mcpTools = (hands.find((h) => h.id === id) || {}).tools || [];
  const nativeTools = Array.from(
    new Set((Array.isArray(clientToolNames) ? clientToolNames : []).map((n) => String(n || '').trim()).filter(Boolean)),
  ).slice(0, 40);
  const hasTools = regTools.length > 0 || promptTools.names.length > 0 || mcpTools.length > 0 || nativeTools.length > 0;
  const lines = [
    '## 当前这只手（本次请求的来源）',
    `- 端 id：${id}${name && name !== id ? `（名称：${name}）` : ''}`,
    `- 对应 agent 软件：${software || '尚未识别/尚未截取系统提示词'}`,
  ];
  if (regTools.length) {
    lines.push(`- 这只手注册的工具（经代理路由，调用名带前缀 \`${id}__\`）：${regTools.join('、')}`);
  }
  if (mcpTools.length) {
    lines.push(`- 这只手的桥接工具（经代理无会话调用，调用名带前缀 \`${id}__\`）：${mcpTools.join('、')}`);
  }
  if (nativeTools.length) {
    lines.push(
      `- 这只手本次请求提供的客户端本地工具（已随请求 tools 下发、由客户端在本机直接执行，调用名不加端前缀；这些优先直接发原生 tool_calls）：${nativeTools.join('、')}`,
    );
  }
  if (promptTools.names.length) {
    const label = software || '该客户端';
    lines.push(
      `- 这只手可用的本地工具（由 ${label} 客户端直接执行，共 ${promptTools.names.length} 个）：${promptTools.names.join('、')}`,
    );
    if (promptTools.xml) {
      lines.push(
        `- 调用方式：直接在回复正文里按 ${label} 的系统提示词约定输出 XML 工具调用——\`<tool name="工具名">\` 换行接 \`<param name="参数名">参数值</param>\` 再 \`</tool>\`；起始标签必须单独起行（前面换行）。${label} 客户端会自动执行这些工具，并把结果作为下一条消息发回来。${nativeTools.length ? '已在本次请求 tools 里下发的工具直接用原生 tool_calls，不要改用 XML；只有未随 tools 下发的本地工具才走 XML。' : ''}参数说明见注入的 tools.md 里这只手那一节；不要只说“没有工具”，也不要声称这些工具不能用。`,
      );
    } else {
      lines.push(
        `- 调用方式：按 ${label} 系统提示词里的工具约定直接调用这些工具；它执行后会以消息形式把结果发回来。不要声称“没有工具”。`,
      );
    }
  }
  if (!hasTools) {
    lines.push('- 这只手当前没有注册任何工具（只能使用代理自带工具）。');
  }
  try {
    const { listInstalledForEnd } = await import('./skills/deliver.js');
    const skills = await listInstalledForEnd(id);
    if (skills.length) {
      const items = skills.map((s) => {
        const desc = String(s.description || '').replace(/\s+/g, ' ').trim();
        const short = desc.length > 80 ? `${desc.slice(0, 80)}…` : desc;
        const where = s.installedDir ? `（安装目录：${s.installedDir}）` : '';
        return `${s.skill}${short ? `：${short}` : ''}${where}`;
      });
      lines.push(
        `- 这只手已收到 Skill 书架传送的技能：${items.join('；')}。用前先读对应安装目录下的 SKILL.md 再按技能执行；没列出的技能代表这只手还没收到，不要声称已收到或“按技能做”。`,
      );
    } else {
      lines.push('- 这只手目前还没有收到任何 Skill 书架传送的技能；不要声称已收到或“按技能做”。');
    }
  } catch {
    // 技能传送记录读取失败不阻断对话
  }
  lines.push(
    '- 代理自带工具（proxy__ 前缀）始终可用；需要操作这只手所在设备的文件、终端、界面或网络时，优先调用这只手的本地工具。',
  );
  lines.push(
    '- 代理上还可能挂着别的手（工具名带别的端 id 前缀，如 `hermes__…`、`operit__…`）：它们不属于当前这只手。只有用户本轮明确点名要操作那台设备时才可使用；上一轮点名过不延续到本轮，本轮没点名就只用当前手和代理自带工具。普通对话不要调用别的手的工具，更不要拿别的手的 exec/echo 来试错或顶替失败的工具。',
  );
  const others = hands
    .filter((h) => h && h.id !== id)
    .map((h) => {
      const local = mcpHands.isLocalConfiguredHand(h.id);
      const namePart = h.name && h.name !== h.id ? `（${h.name}）` : '';
      return `${h.id}${namePart}${local ? '·在电脑本机，用户说“电脑/电脑端/本机”即指它' : ''}`;
    });
  if (others.length) {
    lines.push(
      `- 当前还挂着的其他手：${others.join('、')}。用户本轮明确点名某只手（或说“电脑/本机”指向电脑本机那只手）时，它的工具会直接出现在本次 tools 里（如 \`hermes__fs_list\`、\`hermes__exec\`）；出现后直接用工具调用，不要自己 curl/猜 IP/连网去碰那台设备。`,
    );
  }
  lines.push(
    '- 要在两只手之间传送文件（例如把电脑文件发到手机）时，用代理工具 `proxy__transfer_file`（传 fromEnd/fromPath/toEnd/toPath，内部流式搬运并校验 sha256）；它会立刻返回 jobId，大文件处于 pending 时用 `proxy__transfer_status` 循环查进度（每次最多等 20 秒）直到 done，不要自己写分块脚本或受限于工具输出大小。',
  );
  lines.push(
    '- 调用约定：本次请求已在 `tools` 里下发的客户端本地工具，一律直接用原生 tool_calls（不要改写成 XML）；只有客户端没有随本次请求下发 `tools`、而其系统提示词明确要求正文 XML 时，才在正文里写 `<tool name="…">`。',
  );
  lines.push(
    '- tools.md 里可能按软件分了多节（如多个 agent 软件的历史说明）；当前这只手那一节已随本段上下文注入，通常不必再用 `proxy__core_read` 重读 tools.md。回答“我在哪/我是谁/我有什么能力”时以本段和实际可用工具为准，不要把其他软件的名字或路径当成自己当前的环境。确需查看其他分节时，用 `proxy__core_read` 传 section（如 section="hermes"）只读那一节；确实要整篇分页时，严格沿返回的 `nextOffset` 逐段读取（可同轮并发提交相邻多段），不要自己估算或来回跳 offset。',
  );
  const syncHealth = mcpHands.getHandSessionSyncHealth?.(id) || null;
  if (syncHealth && syncHealth.configured !== true) {
    lines.push(
      '- 当前手桥接支持通用会话同步，但还没有配置端侧会话同步适配器（桥接 config.json 的 sessionSync.command 为空），所以聊天记录暂时写不进当前客户端列表；需要跨端同步会话或写入客户端列表时，先调用 `proxy__session_sync_setup` 获取契约，由你在当前端环境里自行配置适配器并重启桥接，不要假设外部连接会代写。',
    );
  }
  try {
    const syncErr = await (await import('./sessionSync.js')).getLatestSyncError(id);
    if (syncErr) {
      lines.push(
        `- 最近一次把会话写进当前客户端列表失败了（${syncErr.error}）；请检查并按 \`proxy__session_sync_setup\` 的契约修复当前端会话同步适配器（例如客户端唯一约束/标题重名需要去重），修好后在管理端点「同步到各端」或「补推同步」重试，不要把失败当成已同步。`,
      );
    }
  } catch {
    // 读取同步失败记录失败不阻断对话
  }
  lines.push('- 本段是每轮实时生成的当前能力说明，优先于历史对话消息或记忆里“没有工具 / 工具还没注册”之类的旧说法；直接用上面列出的本地工具即可。');
  return lines.join('\n');
}

/** 装配系统注入块（核心文档 + 统一提示词 + 当前手 + 记忆召回）。单次用户请求内应只调用一次。 */
export async function buildSystemParts({ latestUserContent, endId, clientToolNames = [] } = {}) {
  const systemParts = [];
  const handCtx = await resolveHandContext(endId);

  // B 注入层：核心文档每轮无条件注入（固定顺序 + 每文件上限）；内置基线并入 AGENTS.md 注入块
  // 传入当前手上下文后，按归属只注入「通用 + 当前这只手/本机」的内容（不改原文档）
  try {
    const injection = await composeInjection(handCtx.endId ? handCtx : null);
    if (injection.text && injection.text.trim()) systemParts.push({ role: 'system', content: injection.text });
  } catch (e) {
    // 不阻断对话，但必须可观测（P4：静默注入失败会让模型“突然失忆”）
    log.warn('核心文档注入失败:', e.message);
  }

  let systemPrompt = '';
  try {
    systemPrompt = await getSystemPrompt(handCtx.endId ? handCtx : null);
  } catch (e) {
    log.warn('系统提示词读取失败:', e.message);
  }
  if (systemPrompt && systemPrompt.trim()) {
    systemParts.push({ role: 'system', content: systemPrompt });
  }

  try {
    const hand = await currentHandBlock(endId, handCtx, clientToolNames);
    if (hand) systemParts.push({ role: 'system', content: hand });
  } catch (e) {
    log.warn('当前手信息注入失败:', e.message);
  }

  let recallBlock = '';
  // 安装编号（msg01~msg3）是操作指令，不是对话：不召回旧会话里的安装记录，避免干扰本次换装
  if (!isBridgeSetupCommand(latestUserContent)) {
    try {
      const { search } = await import('./memory/engine.js');
      const hits = await search(latestUserContent || '', getConfig().memoryRecallTopK || 5);
      if (hits.length) {
        recallBlock = `【相关记忆（每日/项目/知识库/索引）】\n${hits.map((h) => `- (${h.date}) ${h.line}`).join('\n')}`;
      }
    } catch (e) {
      log.warn('记忆检索失败（不阻断对话）:', e.message);
    }
  }
  if (recallBlock) systemParts.push({ role: 'system', content: recallBlock });

  return systemParts;
}

/** 把已装配的系统块与当前会话历史合成消息数组（工具循环每轮调用，历史按轮增长）。 */
export function composeMessages(systemParts, session) {
  const rawHistory = [];
  for (const m of session.messages) {
    if (m.role === 'user') {
      let rawParts = Array.isArray(m.parts) && m.parts.length ? m.parts : null;
      if (!rawParts && typeof m.content === 'string') {
        const s = m.content.trim();
        if (/^\[\s*\{/.test(s)) {
          try {
            const arr = JSON.parse(s);
            if (Array.isArray(arr) && arr.some((p) => p && typeof p === 'object' && typeof p.type === 'string')) rawParts = arr;
          } catch {
            // 普通文本
          }
        }
      }
      if (rawParts) {
        const parts = rawParts.map((p) =>
          p && p.type === 'text' && typeof p.text === 'string'
            ? { ...p, text: annotateSource(p.text, m.sourceEnd || 'unknown') }
            : p,
        );
        if (!parts.some((p) => p && p.type === 'text')) {
          parts.unshift({ type: 'text', text: annotateSource('', m.sourceEnd || 'unknown') });
        }
        rawHistory.push({ role: 'user', content: parts });
      } else {
        rawHistory.push({ role: 'user', content: annotateSource(m.content, m.sourceEnd || 'unknown') });
      }
    } else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || '' };
      if (m.tool_calls?.length) msg.tool_calls = m.tool_calls;
      rawHistory.push(msg);
    } else if (m.role === 'tool') {
      rawHistory.push({ role: 'tool', tool_call_id: m.tool_call_id, content: m.content });
    }
  }

  const trimmed = trimToBudget(systemParts, rawHistory);
  const repaired = repairOrphans(trimmed);
  return [...systemParts, ...repaired];
}

export async function buildContext(session, { requesterEnd, latestUserContent }) {
  return composeMessages(await buildSystemParts({ latestUserContent, endId: requesterEnd }), session);
}
