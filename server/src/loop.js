import { getConfig } from './config.js';
import { exposedModelId } from './modelCatalog.js';
import { buildSystemParts, composeMessages, extractPromptTools } from './context.js';
import { buildToolDefs, parseToolName } from './tools.js';
import { executeProxyTool } from './proxyTools.js';
import { dispatchBatch, watchProgress } from './inbound.js';
import * as mcp from './mcpHands.js';
import { callUpstreamStream, proxyUpstreamRaw } from './upstream.js';
import { createMarkerStripper } from './marker.js';
import { createClientSSE, chunkFrame, iterateUpstreamSSE } from './sse.js';
import * as store from './store.js';
import * as prompt from './prompt.js';
import { createLoopGuard } from './loopGuard.js';
import { createLogger, estimateTokens, genId, sendError, sendJSON, stringifyToolResult, truncate } from './util.js';
import { flushTurn } from './memory/engine.js';
import * as kbHtml from './kbHtml.js';
import * as kbWord from './kbWord.js';
import { resolveClientSessionId } from './sessionIdentity.js';

const log = createLogger('loop');

export function parseArgs(raw) {
  try {
    return { ok: true, args: JSON.parse(raw || '{}') };
  } catch (e) {
    return { ok: false, args: {}, error: `tool 参数不是合法 JSON: ${e.message}` };
  }
}

function xmlEscape(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 把模型误发的原生本地工具调用还原成客户端提示词约定的 XML（Operit 等只执行正文里的 XML）。 */
function buildToolXml(name, args) {
  const lines = [`<tool name="${xmlEscape(name)}">`];
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    for (const [k, v] of Object.entries(args)) {
      if (v === undefined || v === null) continue;
      const val = typeof v === 'string' ? v : JSON.stringify(v);
      lines.push(`<param name="${xmlEscape(k)}">${xmlEscape(val)}</param>`);
    }
  }
  lines.push('</tool>');
  return lines.join('\n');
}

/** 当前这只手（请求端 / 目标端）系统提示词里声明的本地工具名与 XML 约定。 */
async function promptHandInfoFor(endIds) {
  const names = new Set();
  let xml = false;
  try {
    const captures = await prompt.latestCaptures();
    for (const id of endIds) {
      const cap = captures?.[String(id || '').toLowerCase()];
      if (!cap?.content) continue;
      const info = extractPromptTools(cap.content);
      for (const n of info.names) names.add(n);
      if (info.xml) xml = true;
    }
  } catch {
    // 读不到提示词就不做本地工具识别
  }
  return { names, xml };
}

function escapeRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 本轮明确点名的其它手：只从用户最新原话里识别（id/注册名/别名），不跨轮粘滞。
 * 代理仍是统一大脑；普通对话不把别家的工具暴露给模型，用户说“用 hermes 查/操作 hermes”才放行。
 */
function allowedHandsFromUser(endId, userText) {
  const cur = String(endId || '').toLowerCase();
  const text = String(userText || '').toLowerCase();
  if (!text) return [];
  const candidates = new Map();
  const addCandidate = (idRaw, names = []) => {
    const id = String(idRaw || '').trim().toLowerCase();
    if (!id || id === cur) return;
    if (!candidates.has(id)) candidates.set(id, new Set([id]));
    for (const n of names) {
      const v = String(n || '').trim().toLowerCase();
      if (v) candidates.get(id).add(v);
    }
  };
  const reg = store.getRegistry();
  for (const [id, end] of Object.entries(reg.ends || {})) {
    const aliases = [end?.name || ''];
    if (id === 'openclaw') aliases.push('desktop');
    if (id === 'desktop') aliases.push('openclaw');
    addCandidate(id, aliases);
  }
  for (const h of mcp.getMcpHandsStatus()) {
    const localAliases = mcp.isLocalConfiguredHand(h.id) ? ['电脑', '电脑端', '本机', 'pc'] : [];
    addCandidate(h.id, [h.name || '', ...localAliases]);
  }
  const out = [];
  for (const [id, names] of candidates) {
    for (const name of names) {
      if (name.length < 2) continue;
      const re = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(name)}(?:$|[^a-z0-9_-])`, 'i');
      if (re.test(text)) {
        out.push(id);
        break;
      }
    }
  }
  return out;
}

function hasRegisteredEndTool(endId, name) {
  const list = store.getRegistry()?.tools?.[String(endId || '').toLowerCase()];
  return Array.isArray(list) && list.some((t) => (t?.function?.name || t?.name) === name);
}

const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;

function stripSystemReminders(text) {
  return String(text ?? '').replace(SYSTEM_REMINDER_RE, '').trim();
}

/** 解析客户端 user 消息的 parts；去掉 DSH 等客户端附加的纯 system-reminder 提示块。 */
function meaningfulUserContent(msg) {
  const content = msg?.content;
  if (Array.isArray(content)) {
    const parts = [];
    let hasMedia = false;
    for (const p of content) {
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'text' && typeof p.text === 'string') {
        const text = stripSystemReminders(p.text);
        if (text) parts.push({ ...p, text });
      } else if (
        p.type === 'image_url' ||
        p.type === 'image' ||
        p.type === 'input_image' ||
        p.type === 'file' ||
        p.type === 'input_file' ||
        p.type === 'document'
      ) {
        parts.push(p);
        hasMedia = true;
      } else {
        parts.push(p);
      }
    }
    if (!parts.length) return null;
    const text = parts
      .filter((p) => p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
    if (!text && !hasMedia) return null;
    return { text: text || '[非文本消息]', parts };
  }
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (/^\[\s*\{/.test(trimmed)) {
      try {
        const arr = JSON.parse(trimmed);
        if (Array.isArray(arr) && arr.some((p) => p && typeof p === 'object' && typeof p.type === 'string')) {
          return meaningfulUserContent({ content: arr });
        }
      } catch {
        // 普通文本
      }
    }
    const text = stripSystemReminders(content);
    return text ? { text, parts: null } : null;
  }
  return null;
}

/** 单发附件回执（HTML/Word 等）：不建会话、不调模型，按客户端要的流式/非流式格式回一条确认。 */
async function sendArchiveReply(res, body, content) {
  if (res.headersSent || res.writableEnded) return;
  const requestId = `chatcmpl-${genId('x')}`;
  const created = Math.floor(Date.now() / 1000);
  const model = await exposedModelId();
  if (!!body.stream) {
    const sse = createClientSSE(res);
    try {
      sse.start({});
      sse.data(chunkFrame({ id: requestId, model, created, delta: { role: 'assistant', content: '' } }));
      sse.data(chunkFrame({ id: requestId, model, created, delta: { content } }));
      sse.data(chunkFrame({ id: requestId, model, created, delta: {}, finishReason: 'stop' }));
      sse.done();
    } finally {
      sse.end();
    }
    return;
  }
  sendJSON(res, 200, {
    id: requestId,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 0,
      completion_tokens: estimateTokens(content),
      total_tokens: estimateTokens(content),
    },
  });
}

async function replyHtmlArchive(res, body, attachments) {
  let content = '';
  try {
    const saved = await kbHtml.storeHtmlAttachments(attachments);
    content = kbHtml.formatHtmlStoredReply(saved);
    log.info(`HTML 附件入库：${saved.map((s) => s.relPath).join('、')}`);
  } catch (e) {
    content = `已收到文件，但存入知识库失败：${e?.message || e}`;
    log.warn('HTML 附件入库失败:', e?.message || e);
  }
  await sendArchiveReply(res, body, content);
}

async function replyWordArchive(res, body, attachments) {
  let content = '';
  try {
    const saved = await kbWord.storeWordAttachments(attachments);
    content = kbWord.formatWordStoredReply(saved);
    log.info(`文档附件入库：${saved.map((s) => s.relPath).join('、')}`);
  } catch (e) {
    content = `已收到文件，但存入知识库失败：${e?.message || e}`;
    log.warn('文档附件入库失败:', e?.message || e);
  }
  await sendArchiveReply(res, body, content);
}

/** 桥接安装提示词透传：去掉消息开头标记，其余客户端消息原样保留。 */
function stripBridgeSetupMarkers(messages) {
  return (Array.isArray(messages) ? messages : []).map((m) => {
    if (!m || typeof m !== 'object' || m.role !== 'user') return m;
    if (typeof m.content === 'string' && prompt.isBridgeSetupPrompt(m.content)) {
      return { ...m, content: prompt.stripBridgeSetupMarker(m.content) };
    }
    if (Array.isArray(m.content)) {
      let stripped = false;
      const parts = m.content.map((p) => {
        if (
          !stripped &&
          p &&
          p.type === 'text' &&
          typeof p.text === 'string' &&
          prompt.isBridgeSetupPrompt(p.text)
        ) {
          stripped = true;
          return { ...p, text: prompt.stripBridgeSetupMarker(p.text) };
        }
        return p;
      });
      return stripped ? { ...m, content: parts } : m;
    }
    return m;
  });
}

const BRIDGE_PASSTHROUGH_KEYS = [
  'temperature',
  'top_p',
  'top_k',
  'n',
  'stop',
  'max_tokens',
  'max_completion_tokens',
  'presence_penalty',
  'frequency_penalty',
  'logit_bias',
  'logprobs',
  'top_logprobs',
  'seed',
  'response_format',
  'reasoning_effort',
  'reasoning',
  'thinking',
  'verbosity',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'functions',
  'function_call',
  'user',
  'modalities',
  'audio',
  'prediction',
];

/** 去掉 <think>/<thinking> 标记后还剩多少可见正文（纯思考视为空）。 */
function visibleTextWithoutThinking(text) {
  return String(text || '')
    .replace(/<think(?:ing)?>[\s\S]*?(?:<\/think(?:ing)?>|$)/gi, '')
    .trim();
}

/**
 * 装桥接提示词：不注入意识/记忆/代理工具，也不建会话、不写记忆/提示词截取；
 * 直接把客户端原请求（保留客户端自己的 system 与本地工具）透传给上游模型。
 * 透传流式/非流式回传，但补上与主循环一致的空回复保护：上游只输出思考内容时重问一次，
 * 仍无正文则补一条正文回执，避免客户端（如 Operit）判定“仅输出思考内容”并反复告警。
 */
async function bridgeSetupPassthrough(res, body) {
  const cfg = getConfig();
  const upstreamModel =
    cfg.upstream.forceModel !== false ? cfg.upstream.model : body.model || cfg.upstream.model;
  const payload = { model: upstreamModel, stream: body.stream === true };
  for (const key of BRIDGE_PASSTHROUGH_KEYS) {
    if (body[key] !== undefined && body[key] !== null) payload[key] = body[key];
  }
  payload.messages = stripBridgeSetupMarkers(body.messages);
  if (body.stream_options !== undefined && body.stream_options !== null) {
    payload.stream_options = body.stream_options;
  }
  const retryHint = '上一轮没有返回任何正文。请直接在正文里输出回答或调用工具，不要只输出思考内容。';
  const controller = new AbortController();
  let clientClosed = false;
  const onClose = () => {
    clientClosed = true;
    controller.abort();
  };
  res.on('close', onClose);
  const passthrough = async (requestPayload) =>
    proxyUpstreamRaw(requestPayload, { signal: controller.signal, sessionKey: 'bridge-setup' });
  const pipeRawUpstream = async (upstream) => {
    const headers = { 'Cache-Control': 'no-store' };
    const ct = upstream.headers.get('content-type');
    if (ct) headers['Content-Type'] = ct;
    res.writeHead(upstream.status, headers);
    if (!upstream.body) {
      res.end();
      return;
    }
    const reader = upstream.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (clientClosed) break;
        if (value && value.byteLength) res.write(Buffer.from(value));
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // 忽略释放失败
      }
    }
    if (!res.writableEnded) res.end();
  };

  try {
    if (payload.stream) {
      const sse = createClientSSE(res);
      const requestId = `chatcmpl-${genId('x')}`;
      const model = payload.model;
      const created = Math.floor(Date.now() / 1000);
      let started = false;
      let emptyRetryUsed = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const requestPayload =
          attempt === 0
            ? payload
            : { ...payload, messages: [...payload.messages, { role: 'system', content: retryHint }] };
        const upstream = await passthrough(requestPayload);
        if (clientClosed) {
          try {
            await upstream.body?.cancel?.();
          } catch {
            // 客户端已断开
          }
          return null;
        }
        if (!upstream.ok) {
          if (!started) {
            await pipeRawUpstream(upstream);
            return null;
          }
          try {
            await upstream.body?.cancel?.();
          } catch {
            // ignore
          }
          break;
        }
        if (!started) {
          sse.start({});
          sse.data(chunkFrame({ id: requestId, model, created, delta: { role: 'assistant', content: '' } }));
          started = true;
        }
        if (!upstream.body) {
          if (!emptyRetryUsed) {
            emptyRetryUsed = true;
            continue;
          }
          break;
        }
        let sawToolCalls = false;
        let attemptContent = '';
        for await (const frame of iterateUpstreamSSE(upstream.body)) {
          if (clientClosed) break;
          const choice = frame?.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta || {};
          const rc = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
          const r = typeof delta.reasoning === 'string' ? delta.reasoning : '';
          if (rc || r) {
            const outDelta = {};
            if (rc) outDelta.reasoning_content = rc;
            if (r) outDelta.reasoning = r;
            if (!rc && r) outDelta.reasoning_content = r;
            sse.data(chunkFrame({ id: requestId, model, created, delta: outDelta }));
          }
          if (delta.content) {
            attemptContent += delta.content;
            sse.data(chunkFrame({ id: requestId, model, created, delta: { content: delta.content } }));
          }
          if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
            sawToolCalls = true;
            sse.data(chunkFrame({ id: requestId, model, created, delta: { tool_calls: delta.tool_calls } }));
          }
        }
        if (clientClosed) break;
        if (sawToolCalls || visibleTextWithoutThinking(attemptContent)) {
          sse.data(
            chunkFrame({
              id: requestId,
              model,
              created,
              delta: {},
              finishReason: sawToolCalls ? 'tool_calls' : 'stop',
            }),
          );
          sse.done();
          sse.end();
          return null;
        }
        // 上游只输出了思考内容（或无任何内容）：重问一次；两次都空则补正文回执
        if (!emptyRetryUsed) {
          emptyRetryUsed = true;
          continue;
        }
        const fallback = '（模型这次没有返回正文，请重试或换个说法。）';
        sse.data(chunkFrame({ id: requestId, model, created, delta: { content: fallback } }));
        sse.data(chunkFrame({ id: requestId, model, created, delta: {}, finishReason: 'stop' }));
        sse.done();
        sse.end();
        return null;
      }
      if (started) {
        const fallback = '（模型这次没有返回正文，请重试或换个说法。）';
        sse.data(chunkFrame({ id: requestId, model, created, delta: { content: fallback } }));
        sse.data(chunkFrame({ id: requestId, model, created, delta: {}, finishReason: 'stop' }));
        sse.done();
        sse.end();
      }
      return null;
    }

    // 非流式：正常响应原样透传；若只有思考内容/无正文且无工具调用，重问一次或补正文回执
    const upstream = await passthrough(payload);
    if (clientClosed) {
      try {
        await upstream.body?.cancel?.();
      } catch {
        // ignore
      }
      return null;
    }
    if (!upstream.ok) {
      await pipeRawUpstream(upstream);
      return null;
    }
    const rawText = await upstream.text();
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch {
      // 非 JSON 原样回传
    }
    const message = json?.choices?.[0]?.message;
    const hasCalls = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
    if (!json || !message || hasCalls || visibleTextWithoutThinking(message.content) || !Array.isArray(json?.choices)) {
      const headers = { 'Cache-Control': 'no-store' };
      const ct = upstream.headers.get('content-type');
      if (ct) headers['Content-Type'] = ct;
      res.writeHead(upstream.status, headers);
      res.end(rawText);
      return null;
    }
    const retried = await passthrough({
      ...payload,
      messages: [...payload.messages, { role: 'system', content: retryHint }],
    });
    let outJson = json;
    if (retried.ok) {
      const retryText = await retried.text().catch(() => '');
      let retryJson = null;
      try {
        retryJson = JSON.parse(retryText);
      } catch {
        // ignore
      }
      const rm = retryJson?.choices?.[0]?.message;
      const retryHasCalls = Array.isArray(rm?.tool_calls) && rm.tool_calls.length > 0;
      if (rm && (retryHasCalls || visibleTextWithoutThinking(rm.content))) {
        outJson = retryJson;
      }
    }
    const finalMsg = outJson?.choices?.[0]?.message;
    if (
      finalMsg &&
      !(Array.isArray(finalMsg.tool_calls) && finalMsg.tool_calls.length) &&
      !visibleTextWithoutThinking(finalMsg.content)
    ) {
      finalMsg.content = '（模型这次没有返回正文，请重试或换个说法。）';
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(outJson));
  } catch (e) {
    if (!res.headersSent) {
      if (clientClosed || e?.name === 'AbortError') return null;
      sendError(res, 502, `桥接安装直连上游失败：${e?.message || e}`, 'upstream_error');
    } else if (!res.writableEnded) {
      try {
        res.end();
      } catch {
        // 忽略关闭失败
      }
    }
    log.warn('桥接安装提示词直连上游失败:', e?.message || e);
  } finally {
    if (typeof res.off === 'function') res.off('close', onClose);
  }
  return null;
}

/** 无状态客户端（如 Operit）不带显式会话 id、但每次把完整 messages 历史带来：用它带来的历史初始化新会话。 */
function seedSessionFromIncoming(session, incoming, { endId = '', maxToolChars = 8000 } = {}) {
  let added = 0;
  for (const m of incoming) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system') continue;
    const now = Date.now();
    if (m.role === 'user') {
      const meaning = meaningfulUserContent(m);
      if (!meaning) continue;
      session.messages.push({
        id: genId('m'),
        createdAt: now,
        role: 'user',
        content: meaning.text,
        ...(meaning.parts ? { parts: meaning.parts } : {}),
        sourceEnd: endId,
      });
      added += 1;
    } else if (m.role === 'assistant') {
      const content = typeof m.content === 'string' ? m.content : m.content == null ? '' : JSON.stringify(m.content);
      const toolCalls = Array.isArray(m.tool_calls)
        ? m.tool_calls
            .filter((tc) => tc && tc.id)
            .map((tc) => ({
              id: String(tc.id),
              type: tc.type || 'function',
              function: {
                name: String(tc.function?.name || tc.name || ''),
                arguments:
                  typeof tc.function?.arguments === 'string'
                    ? tc.function.arguments
                    : JSON.stringify(tc.function?.arguments ?? tc.arguments ?? {}),
              },
            }))
        : [];
      if (!content.trim() && !toolCalls.length) continue;
      session.messages.push({
        id: genId('m'),
        createdAt: now,
        role: 'assistant',
        content,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
      added += 1;
    } else if (m.role === 'tool') {
      const raw = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      session.messages.push({
        id: genId('m'),
        createdAt: now,
        role: 'tool',
        ...(m.tool_call_id ? { tool_call_id: String(m.tool_call_id) } : {}),
        ...(m.name ? { name: String(m.name) } : {}),
        content: truncate(raw, maxToolChars),
      });
      added += 1;
    }
  }
  return added > 0;
}

export async function handleChat(req, res, body) {
  const cfg = getConfig();
  const stream = !!body.stream;

  const incoming = Array.isArray(body.messages) ? body.messages : [];
  const systemContents = incoming
    .filter((m) => m.role === 'system' && typeof m.content === 'string')
    .map((m) => m.content);
  const userMessages = incoming.filter((m) => m.role === 'user');
  const latestRaw = userMessages[userMessages.length - 1];
  if (!latestRaw) return sendError(res, 400, 'messages 中缺少 user 消息', 'invalid_request_error');
  // DSH Go 等客户端会在末尾附加一条纯 <system-reminder> 的 user 消息；真正要回答的是它前面的那条 user
  let latest = null;
  let latestMeaningful = null;
  let incomingFirstMeaningful = null;
  for (const m of incoming) {
    if (m.role !== 'user') continue;
    const meaning = meaningfulUserContent(m);
    if (!meaning) continue;
    if (!incomingFirstMeaningful) incomingFirstMeaningful = meaning.text;
    latest = m;
    latestMeaningful = meaning;
  }
  let latestParts = latestMeaningful?.parts || null;
  let latestUserContent = latestMeaningful?.text || '';
  if (!latest) {
    latest = latestRaw;
    latestParts = Array.isArray(latestRaw.content)
      ? latestRaw.content.filter((p) => p && typeof p === 'object')
      : null;
    latestUserContent = latestParts
      ? latestParts
          .filter((p) => p.type === 'text' && typeof p.text === 'string')
          .map((p) => p.text)
          .join('\n') || '[非文本消息]'
      : typeof latestRaw.content === 'string'
        ? latestRaw.content
        : JSON.stringify(latestRaw.content ?? '');
  }

  // 装桥接提示词（专用标记开头）：不注入意识、不建会话，直接透传客户端原始请求给上游模型
  if (prompt.isBridgeSetupPrompt(latestUserContent)) {
    log.info('装桥接提示词：跳过意识注入，直连上游模型');
    return bridgeSetupPassthrough(res, body);
  }

  // 客户端自带原生工具（Hermes 等 OpenAI SDK 客户端在 body.tools 里传本机 terminal/文件/技能工具）
  const clientTools = [];
  const clientToolNames = new Set();
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    const fn = t?.function;
    const name = typeof fn?.name === 'string' ? fn.name.trim() : '';
    if (!name || clientToolNames.has(name)) continue;
    if (name.startsWith('proxy__')) continue;
    clientToolNames.add(name);
    clientTools.push({
      type: 'function',
      function: {
        name,
        description: `[当前客户端本机工具] ${fn.description || ''}`.trim(),
        parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
      },
    });
  }

  const userAgent = String(req.headers['user-agent'] || '');
  const systemText = systemContents.join('\n');
  const auxiliary = prompt.isAuxiliaryPrompt(systemText);
  const software = auxiliary ? '' : prompt.guessSoftware(userAgent, systemContents);
  // 客户端没带 X-End-Id 时，用识别出的 agent 软件名当端 id（Operit → operit、Hermes → hermes），
  // 不再把所有不带端标识的客户端都塞进 desktop。
  const authAgent = String(req.agentAuth || '').trim().toLowerCase();
  const explicitEnd = String(req.headers['x-end-id'] || body.end || '').trim().toLowerCase();
  // 基础连接用每 agent 专属密钥时，口令已经说明了它是谁（一一对应），优先以口令绑定的 agent 为准
  const endId = authAgent || explicitEnd || prompt.endIdForSoftware(software) || 'desktop';

  // 单发 .html 附件、不附任何文字：不请求上游模型、不入会话，直接存入知识库并自动回执。
  // 有的客户端（DSH Go 等）把附件存成本机文件、只在消息里发占位块，需通过当前手桥接读出真实内容再存。
  const htmlAttachments =
    kbHtml.extractHtmlAttachments(latestParts) ||
    (latestUserContent && !latestParts ? kbHtml.extractHtmlAttachments([{ type: 'text', text: latestUserContent }]) : null);
  if (htmlAttachments) {
    const resolved = await kbHtml.resolveHtmlAttachments(htmlAttachments, { endId });
    if (resolved) {
      await replyHtmlArchive(res, body, resolved);
      return null;
    }
    log.warn(`HTML 附件未能通过 ${endId} 的桥接读取内容，转普通流程（${htmlAttachments.length} 个）`);
  }

  // 单发 Word/PDF 等文档附件、不附任何文字：同样直接存入知识库根目录 文本/ 并自动回执。
  const wordAttachments =
    kbWord.extractWordAttachments(latestParts) ||
    (latestUserContent && !latestParts ? kbWord.extractWordAttachments([{ type: 'text', text: latestUserContent }]) : null);
  if (wordAttachments) {
    const resolved = await kbWord.resolveWordAttachments(wordAttachments, { endId });
    if (resolved) {
      await replyWordArchive(res, body, resolved);
      return null;
    }
    log.warn(`文档附件未能通过 ${endId} 的桥接读取内容，转普通流程（${wordAttachments.length} 个）`);
  }

  // 跨手工具按本轮用户原话授权：只有明确点名某只别的手才暴露/允许调用它的工具
  const allowedHands = allowedHandsFromUser(endId, latestUserContent);
  const allowedHandSet = new Set([String(endId).toLowerCase(), ...allowedHands.map((x) => x.toLowerCase())]);

  const clientSession = resolveClientSessionId(req, body, endId);
  let explicitSessionId = clientSession?.id || null;
  let sessionId = explicitSessionId;
  let session = sessionId ? await store.getSession(sessionId) : null;
  let boundFromLocalId = false;
  if (!session && !auxiliary && clientSession) {
    try {
      const ss = await import('./sessionSync.js');
      const bound = await ss.findBoundSessionId(endId, [explicitSessionId, clientSession.raw]);
      if (bound && bound !== explicitSessionId) {
        const bs = await store.getSession(bound).catch(() => null);
        if (bs) {
          session = bs;
          sessionId = bound;
          boundFromLocalId = true;
        }
      }
    } catch {
      // 绑定查询失败不阻断聊天
    }
  }
  const hasReminderMessage = incoming.some(
    (m) =>
      m.role === 'user' &&
      /<system-reminder>/i.test(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')),
  );
  const isDshClient = hasReminderMessage || /deepseek-harness|dsh-profile/i.test(String(req.headers['user-agent'] || ''));
  if (session && explicitSessionId && !boundFromLocalId && isDshClient) {
    // DSH 客户端切新会话时可能还带着上一会话的 X-Session-Id；若 incoming 的首条真实 user 与旧会话不同，按新会话处理
    const sessionFirst = (session.messages || [])
      .filter((m) => m.role === 'user')
      .map((m) => meaningfulUserContent(m)?.text || '')
      .find(Boolean);
    const incomingAllText = JSON.stringify(incoming);
    const hasOldHistory = (session.messages || []).slice(-6).some((m) => {
      const text = typeof m.content === 'string' ? m.content : '';
      return text.length >= 12 && incomingAllText.includes(text.slice(0, 80));
    });
    if (!hasOldHistory && sessionFirst && incomingFirstMeaningful && sessionFirst !== incomingFirstMeaningful) {
      session = null;
      sessionId = null;
    }
  }
  // 续会话只认显式会话 id（响应头 X-Session-Id 原样回传，或 body.session_id），严格一一对应；
  // 没带或对不上就直接新建会话。不按消息内容/首句指纹猜测合并——那是跨端同步以后要解决的事，同端不需要。
  let seededFromIncoming = false;
  if (!session) {
    sessionId = store.sanitizeSessionId(sessionId || genId('s'));
    session = store.createSession(sessionId, endId);
    if (auxiliary) {
      session.auxiliary = true;
      session.auxiliaryKind = 'client-helper';
    } else {
      // 无状态客户端每次把完整对话历史放在 messages 里带来：新会话直接用这份历史初始化
      seededFromIncoming = seedSessionFromIncoming(session, incoming, {
        endId,
        maxToolChars: cfg.toolResultMaxChars || 8000,
      });
    }
  }

  const snapshot = {
    receivedAt: Date.now(),
    clientModel: body.model || '',
    stream: !!body.stream,
    systemCount: systemContents.length,
    messages: incoming.slice(-8).map((m) => {
      const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      return {
        role: m.role,
        content: text.slice(0, 4000),
        chars: text.length,
        ...(m.name ? { name: String(m.name).slice(0, 80) } : {}),
        ...(m.tool_call_id ? { tool_call_id: String(m.tool_call_id).slice(0, 80) } : {}),
        ...(Array.isArray(m.tool_calls)
          ? { tool_calls: m.tool_calls.map((tc) => ({ id: tc?.id || '', name: tc?.function?.name || '' })) }
          : {}),
      };
    }),
  };
  if (!auxiliary && clientSession?.raw && clientSession.raw !== session.id) {
    void import('./sessionSync.js')
      .then((m) => m.recordObservedLocalId(endId, clientSession.raw, session.id))
      .catch(() => {});
  }
  if (!auxiliary) {
    store.touchClient(endId, snapshot);
    if (software) store.touchEnd(endId, { name: software });
    else store.touchEnd(endId);
    await prompt
      .capture(endId, systemContents, { userAgent, software })
      .catch((e) => log.warn('系统提示词截取失败:', e.message));
    // 首次收到正常消息并截取到主系统提示词后，自动完成新 agent 接入收尾，不需要人工点确认
    void import('./agentOnboarding.js')
      .then((m) => m.autoConfirmNewAgent(endId))
      .catch(() => {});
  }

  // 客户端原生工具执行后，下一次请求会把 assistant tool_calls + tool 结果带回；
  // 把末尾连续的 tool 结果补进服务端会话（按 tool_call_id 去重、只认已登记的调用）
  let ingestedToolResults = 0;
  const trailingTools = [];
  for (let i = incoming.length - 1; i >= 0; i -= 1) {
    const m = incoming[i];
    if (m?.role === 'tool') trailingTools.unshift(m);
    else break;
  }
  if (!seededFromIncoming && trailingTools.length && Array.isArray(session.messages)) {
    const knownCallIds = new Map();
    const callOrder = [];
    for (const sm of session.messages) {
      if (sm.role === 'assistant' && Array.isArray(sm.tool_calls)) {
        for (const tc of sm.tool_calls) {
          if (!tc?.id) continue;
          knownCallIds.set(tc.id, tc.function?.name || '');
          callOrder.push({ id: tc.id, name: tc.function?.name || '' });
        }
      }
    }
    const seenToolIds = new Set(
      session.messages.filter((sm) => sm.role === 'tool' && sm.tool_call_id).map((sm) => sm.tool_call_id),
    );
    for (const tm of trailingTools) {
      const rawCid = String(tm.tool_call_id || '');
      const tmName = String(tm.name || '').trim();
      let cid = rawCid && knownCallIds.has(rawCid) && !seenToolIds.has(rawCid) ? rawCid : '';
      if (!cid) {
        // 有的客户端回传工具结果时不带/改写了 tool_call_id：按仍待回填的调用顺序认领（同名优先）
        const pending = callOrder.filter((c) => !seenToolIds.has(c.id));
        const hit = (tmName && pending.find((c) => c.name === tmName)) || pending[0];
        if (hit) cid = hit.id;
      }
      if (!cid) continue;
      const maxTool = cfg.toolResultMaxChars || 8000;
      const raw = typeof tm.content === 'string' ? tm.content : JSON.stringify(tm.content ?? '');
      let content = truncate(raw, maxTool);
      const trimmed = raw.trim();
      if (/^[\[{]/.test(trimmed)) {
        try {
          content = stringifyToolResult(JSON.parse(trimmed), maxTool);
        } catch {
          content = truncate(raw, maxTool);
        }
      }
      store.addMessage(session, {
        role: 'tool',
        tool_call_id: cid,
        name: tmName || knownCallIds.get(cid) || '',
        content,
      });
      seenToolIds.add(cid);
      ingestedToolResults += 1;
    }
  }

  if (!seededFromIncoming && !ingestedToolResults) {
    const lastStored = session.messages?.[session.messages.length - 1];
    // 客户端重试同一条 user（上一轮还没产出 assistant/tool）：不重复追加，直接重试生成
    const samePendingUser =
      lastStored?.role === 'user' &&
      String(lastStored.sourceEnd || '') === String(endId) &&
      String(lastStored.content ?? '') === latestUserContent;
    if (!samePendingUser) {
      store.addMessage(session, {
        role: 'user',
        content: latestUserContent,
        ...(latestParts ? { parts: latestParts } : {}),
        sourceEnd: endId,
      });
    }
  }
  await store.saveSession(session);

  const requestId = `chatcmpl-${genId('x')}`;
  const turnStartedAt = Date.now();
  let turnStatus = 'ok';
  let emptyRetryUsed = false;
  let emptyRetryPending = false;
  session.lastTurn = { requestId, startedAt: turnStartedAt, status: 'running', contentChars: 0 };
  await store.saveSession(session, { defer: true }).catch(() => {});
  const created = Math.floor(Date.now() / 1000);
  // 发给上游用配置里的真实模型；对客户端暴露的模型名是 SOUL.md 里识别的智能体名
  const upstreamModel =
    cfg.upstream.forceModel !== false ? cfg.upstream.model : body.model || cfg.upstream.model;
  const model = await exposedModelId();

  const sse = stream ? createClientSSE(res) : null;
  let heartbeat = null;
  let aborted = false;
  const controller = new AbortController();
  res.on('close', () => {
    aborted = true;
    controller.abort();
    if (heartbeat) clearInterval(heartbeat);
  });

  let finalContent = '';
  let finalReasoning = '';
  let lastCleanContent = '';
  let pendingClientCalls = null;
  let pendingClientContent = '';
  const maxRounds = Math.max(1, Number(cfg.maxRounds) || 32);
  // 复杂任务（例如通过桥接连续改文件、验证页面）会自然超过软上限：只要上一轮确实执行了工具并取得结果，
  // 就允许继续到硬上限；停滞（没真正执行任何工具）时越过软上限即停。
  const hardMaxRounds = Math.min(128, maxRounds + 32);
  let idleRounds = 0;
  const guard = createLoopGuard();

  try {
    if (sse) {
      sse.start({ 'X-Session-Id': session.id });
      sse.data(chunkFrame({ id: requestId, model, created, delta: { role: 'assistant', content: '' } }));
      heartbeat = setInterval(() => sse.ping(), 15000);
      if (heartbeat.unref) heartbeat.unref();
    }

    // 系统注入按请求装配一次，工具循环各轮复用（避免每轮重读核心文档 / 重跑记忆召回）。
    // 辅助调用（起标题/总结/审批等客户端内部请求）原样转发客户端自己的系统提示词，不注入人格与工具。
    const systemParts = auxiliary
      ? systemContents.filter((c) => typeof c === 'string' && c.trim()).map((content) => ({ role: 'system', content }))
      : await buildSystemParts({ latestUserContent, endId, clientToolNames: [...clientToolNames] });

    for (let round = 1; ; round += 1) {
      if (aborted) throw new Error('客户端已断开');
      if (round > hardMaxRounds || (round > maxRounds && idleRounds >= 1)) {
        turnStatus = 'max_rounds';
        const note = '\n[已达到工具循环上限，本轮结束；回复“继续”即可接着做]';
        finalContent += note;
        if (sse) sse.data(chunkFrame({ id: requestId, model, created, delta: { content: note } }));
        store.addMessage(session, { role: 'assistant', content: note });
        break;
      }

      const messages = composeMessages(systemParts, session);
      const tools = auxiliary ? [] : [...buildToolDefs({ endId, allowedHands, isAgent: Boolean(authAgent) }), ...clientTools];
      const payload = { model: upstreamModel, messages, ...(tools.length ? { tools } : {}) };
      if (emptyRetryPending) {
        // 上一轮上游没有给出正文（可能只有思考链）：临时追加一条系统提示重问一次，不写入会话历史
        payload.messages = [...messages, { role: 'system', content: '上一轮没有返回任何正文。请直接在正文里回答用户，不要只输出思考内容。' }];
        emptyRetryPending = false;
      }
      // 客户端模型设置里选的能力参数（思考档位等）透传给上游
      for (const key of [
        'reasoning_effort',
        'reasoning',
        'thinking',
        'max_tokens',
        'max_completion_tokens',
        'top_p',
        'top_k',
        'stop',
        'presence_penalty',
        'frequency_penalty',
        'seed',
        'response_format',
        'verbosity',
      ]) {
        if (body[key] !== undefined && body[key] !== null) payload[key] = body[key];
      }
      if (typeof body.temperature === 'number') payload.temperature = body.temperature;

      const stripper = createMarkerStripper();
      const toolCalls = new Map();
      const nativeToolIdx = new Set();
      const nativeSent = new Set();
      let cleanContent = '';

      for await (const frame of await callUpstreamStream(payload, { signal: controller.signal, sessionKey: session.id })) {
        if (aborted) throw new Error('客户端已断开');
        const choice = frame?.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta || {};
        // 思考链增量（DeepSeek 系 reasoning_content，部分服务用 reasoning）：原样透传给客户端，不混入正文
        const rc = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
        const r = typeof delta.reasoning === 'string' ? delta.reasoning : '';
        if (rc || r) {
          finalReasoning += rc || r;
          const outDelta = {};
          if (rc) outDelta.reasoning_content = rc;
          if (r) outDelta.reasoning = r;
          if (!rc && r) outDelta.reasoning_content = r;
          if (sse) sse.data(chunkFrame({ id: requestId, model, created, delta: outDelta }));
        }
        if (delta.content) {
          const out = stripper.feed(delta.content);
          if (out) {
            cleanContent += out;
            finalContent += out;
            if (sse) sse.data(chunkFrame({ id: requestId, model, created, delta: { content: out } }));
          }
        }
        if (Array.isArray(delta.tool_calls)) {
          const outToolCalls = [];
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const cur = toolCalls.get(idx) || { id: '', type: 'function', function: { name: '', arguments: '' } };
            const nameDelta = typeof tc.function?.name === 'string' ? tc.function.name : '';
            const argDelta = typeof tc.function?.arguments === 'string' ? tc.function.arguments : '';
            if (tc.id) cur.id = tc.id;
            if (tc.type) cur.type = tc.type;
            if (nameDelta) {
              cur.function.name += nameDelta;
              if (clientToolNames.has(cur.function.name)) nativeToolIdx.add(idx);
            }
            if (argDelta) cur.function.arguments += argDelta;
            toolCalls.set(idx, cur);
            // 客户端原生工具调用：交给客户端自己执行。首次判定为原生工具时把已累积的
            // id/type/name/arguments 一并补发，避免上游把 id 与 name 拆在不同分片时客户端拿到残缺 tool_call。
            if (nativeToolIdx.has(idx)) {
              if (!nativeSent.has(idx)) {
                nativeSent.add(idx);
                outToolCalls.push({
                  index: idx,
                  ...(cur.id ? { id: cur.id } : {}),
                  type: cur.type || 'function',
                  function: { name: cur.function.name, arguments: cur.function.arguments },
                });
              } else if (nameDelta || argDelta) {
                const piece = { index: idx, function: {} };
                if (nameDelta) piece.function.name = nameDelta;
                if (argDelta) piece.function.arguments = argDelta;
                outToolCalls.push(piece);
              }
            }
          }
          if (outToolCalls.length && sse) {
            sse.data(chunkFrame({ id: requestId, model, created, delta: { tool_calls: outToolCalls } }));
          }
        }
      }
      const tail = stripper.flush();
      if (tail) {
        cleanContent += tail;
        finalContent += tail;
        if (sse) sse.data(chunkFrame({ id: requestId, model, created, delta: { content: tail } }));
      }

      const calls = [...toolCalls.values()].filter((c) => c.function?.name);
      lastCleanContent = cleanContent;

      if (!calls.length) {
        if (!visibleTextWithoutThinking(cleanContent)) {
          if (!auxiliary && !emptyRetryUsed) {
            emptyRetryUsed = true;
            emptyRetryPending = true;
            continue;
          }
          if (auxiliary) {
            // 起标题/审批等辅助调用返回空时不要塞兜底文案（客户端会把它当成标题）
            turnStatus = 'empty_response';
          } else {
            const fallback = '（模型这次没有返回正文，已记录本轮；请重试或换个说法。）';
            cleanContent = fallback;
            finalContent += fallback;
            if (sse) sse.data(chunkFrame({ id: requestId, model, created, delta: { content: fallback } }));
            turnStatus = 'empty_response';
          }
        }
        store.addMessage(session, { role: 'assistant', content: cleanContent, targetEnd: stripper.target || null });
        await store.saveSession(session);
        break;
      }

      calls.forEach((c) => {
        if (!c.id) c.id = genId('call');
      });

      // 本地提示词工具（如 Operit 的 list_files / read_file）不是端执行器轮询工具：
      // 客户端只在正文里执行 XML。模型若误把它们放原生 tool_calls，就还原成 XML 正文发回去，
      // 不用等 /v1/end/poll（否则必然超时）。
      const targetEnd = stripper.target || endId;
      const handInfo = await promptHandInfoFor([endId, targetEnd]);
      const localXmlCalls = [];
      const runnableCalls = [];
      const clientCalls = [];
      const preErrors = new Map(); // callId -> 立即返回给模型的结果（不派发/不等超时）
      for (const call of calls) {
        if (clientToolNames.has(call.function.name)) {
          clientCalls.push(call);
          continue;
        }
        const parsed = parseToolName(call.function.name);
        const rawName = parsed?.kind === 'end' ? parsed.toolName : call.function.name;
        const ownerEnd = parsed?.kind === 'end' ? parsed.end : targetEnd;
        const ownerLower = String(ownerEnd || '').toLowerCase();
        if (parsed?.kind === 'end' && !allowedHandSet.has(String(parsed.end || '').toLowerCase())) {
          preErrors.set(call.id, {
            ok: false,
            error: `本轮未授权操作另一只手「${parsed.end}」：只有用户明确点名要操作它时才可用`,
          });
          runnableCalls.push(call);
          continue;
        }
        const registered = hasRegisteredEndTool(ownerEnd, rawName);
        const isMcpEnd = parsed?.kind === 'end' && mcp.isMcpConfigured(parsed.end);
        const ownerIsHand = [endId, targetEnd].includes(ownerLower);
        const isLocalPromptTool =
          parsed?.kind !== 'proxy' &&
          !isMcpEnd &&
          !registered &&
          ownerIsHand &&
          (handInfo.names.has(rawName) || (parsed?.kind === 'unknown' && handInfo.xml));
        if (isLocalPromptTool) {
          const { args } = parseArgs(call.function.arguments);
          localXmlCalls.push({ call, name: rawName, args });
        } else if (parsed?.kind === 'unknown') {
          // 既不是本地 XML 手工具、也不是客户端带 tools/代理/端注册工具：直接报错，不派端队列等 60s
          preErrors.set(call.id, { ok: false, error: `未知或未注册的工具：${call.function.name}` });
          runnableCalls.push(call);
        } else {
          runnableCalls.push(call);
        }
      }

      if (localXmlCalls.length) {
        const xml = localXmlCalls.map(({ name, args }) => buildToolXml(name, args)).join('\n');
        const out = cleanContent && !cleanContent.endsWith('\n') ? `\n${xml}` : xml;
        cleanContent += out;
        finalContent += out;
        if (sse) sse.data(chunkFrame({ id: requestId, model, created, delta: { content: out } }));
      }

      const allToolCalls = [...clientCalls, ...runnableCalls];
      store.addMessage(session, {
        role: 'assistant',
        content: cleanContent,
        ...(allToolCalls.length ? { tool_calls: allToolCalls } : {}),
        targetEnd: stripper.target || null,
      });
      await store.saveSession(session, { defer: true });

      if (!runnableCalls.length && !clientCalls.length) {
        // 只有客户端本地 XML 工具：本轮到此结束，等客户端执行后把结果作为下一条消息带回来
        break;
      }

      // 工具循环熔断：完全重复调用复用上次结果；连续同工具/重复结果跳过执行并准备收尾
      const guardHits = new Map();
      const guardSkip = new Set();
      let guardStopReason = '';
      let guardStopAfterHit = false;
      for (const call of runnableCalls) {
        if (preErrors.has(call.id)) continue;
        if (guardStopAfterHit) {
          guardSkip.add(call.id);
          guardHits.set(call.id, { ok: false, error: `本轮工具调用已熔断：${guardStopReason}` });
          continue;
        }
        const hit = guard.checkExact(call.function.name, call.function.arguments);
        if (hit) {
          guardSkip.add(call.id);
          guardHits.set(call.id, hit.result);
          if (hit.stop) {
            guardStopReason = hit.reason;
            guardStopAfterHit = true;
          }
          continue;
        }
        if (guard.wouldStop(call.function.name)) {
          guardStopReason = `连续多次调用 ${call.function.name} 未取得新进展`;
          guardStopAfterHit = true;
          guardSkip.add(call.id);
          guardHits.set(call.id, { ok: false, error: `本轮工具调用已熔断：${guardStopReason}` });
        }
      }

      const groups = new Map();
      const mcpGroups = new Map();
      const proxyCalls = [];
      for (const call of runnableCalls) {
        if (preErrors.has(call.id) || guardHits.has(call.id) || guardSkip.has(call.id)) continue;
        const parsed = parseToolName(call.function.name);
        const { args } = parseArgs(call.function.arguments);
        if (parsed?.kind === 'proxy') {
          proxyCalls.push({ call, args });
        } else if (parsed?.kind === 'end' && mcp.isMcpConfigured(parsed.end)) {
          if (!mcpGroups.has(parsed.end)) mcpGroups.set(parsed.end, []);
          mcpGroups.get(parsed.end).push({ call, toolName: parsed.toolName, args });
        } else {
          const end = parsed?.kind === 'end' ? parsed.end : targetEnd;
          const toolName = parsed?.kind === 'end' ? parsed.toolName : call.function.name;
          if (!groups.has(end)) groups.set(end, []);
          groups.get(end).push({ call, toolName, args });
        }
      }

      const resultById = new Map([...preErrors, ...guardHits]);

      for (const { call, args } of proxyCalls) {
        if (sse) sse.commentEvent({ type: 'tool_start', callId: call.id, end: 'proxy', tool: call.function.name });
        let result;
        try {
          result = await executeProxyTool(call.function.name, args, { endId, allowedHands: allowedHandSet, isAgent: Boolean(authAgent) });
        } catch (e) {
          result = { ok: false, error: e.message };
        }
        resultById.set(call.id, result);
        if (sse)
          sse.commentEvent({
            type: 'tool_result',
            callId: call.id,
            end: 'proxy',
            tool: call.function.name,
            status: result.ok ? 'ok' : 'error',
            preview: JSON.stringify(result).slice(0, 200),
          });
      }

      await Promise.all([
        ...[...mcpGroups.entries()].map(async ([handId, items]) => {
          await Promise.all(
            items.map(async (it) => {
              if (sse) sse.commentEvent({ type: 'tool_start', callId: it.call.id, end: handId, tool: it.toolName });
              const res = await mcp.callMcpTool(handId, it.toolName, it.args);
              resultById.set(it.call.id, res);
              if (sse)
                sse.commentEvent({
                  type: 'tool_result',
                  callId: it.call.id,
                  end: handId,
                  tool: it.toolName,
                  status: res.ok ? 'ok' : 'error',
                  preview: JSON.stringify(res).slice(0, 200),
                });
            }),
          );
        }),
        ...[...groups.entries()].map(async ([end, items]) => {
          const tasks = items.map((it) => ({
            sessionId: session.id,
            tool: it.toolName,
            args: it.args,
          }));
          items.forEach((it, i) => {
            tasks[i].onCallId = (callId) => {
              if (sse) sse.commentEvent({ type: 'tool_start', callId, end, tool: it.toolName });
              watchProgress(callId, (text) => {
                if (sse) sse.commentEvent({ type: 'progress', callId, end, text: String(text).slice(0, 500) });
              });
            };
          });
          const results = await dispatchBatch(end, tasks);
          results.forEach((r, i) => {
            const it = items[i];
            resultById.set(it.call.id, r.result);
            if (sse)
              sse.commentEvent({
                type: 'tool_result',
                callId: r.callId,
                end,
                tool: it.toolName,
                status: r.result.ok ? 'ok' : 'error',
                preview: JSON.stringify(r.result).slice(0, 200),
              });
          });
        }),
      ]);

      let guardStop = guardStopReason;
      for (const call of runnableCalls) {
        if (preErrors.has(call.id) || guardHits.has(call.id)) continue;
        const result = resultById.get(call.id) ?? { ok: false, error: 'unrouted' };
        const g = guard.record(call.function.name, call.function.arguments, result);
        if (g.stop && !guardStop) guardStop = g.reason;
      }
      const executedCount = runnableCalls.filter(
        (call) => !preErrors.has(call.id) && !guardHits.has(call.id) && resultById.has(call.id),
      ).length;
      idleRounds = executedCount > 0 ? 0 : idleRounds + 1;
      for (const call of runnableCalls) {
        const result = resultById.get(call.id) ?? { ok: false, error: 'unrouted' };
        store.addMessage(session, {
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: stringifyToolResult(result, cfg.toolResultMaxChars || 8000),
        });
      }
      await store.saveSession(session, { defer: true });
      if (guardStop) {
        turnStatus = 'guard_stopped';
        const note = `\n[工具连续未取得新进展，已停止本轮：${guardStop}]`;
        cleanContent += note;
        finalContent += note;
        if (sse) sse.data(chunkFrame({ id: requestId, model, created, delta: { content: note } }));
        store.addMessage(session, { role: 'assistant', content: note.trim() });
        await store.saveSession(session);
        break;
      }
      if (clientCalls.length) {
        // 客户端原生工具调用：已流式回传 tool_calls 并结束本轮，等客户端执行后带回结果
        pendingClientCalls = clientCalls;
        pendingClientContent = cleanContent;
        break;
      }
      if (localXmlCalls.length) {
        // 已把本地 XML 工具发给客户端，并保留代理工具结果；等客户端下一条请求继续
        break;
      }
    }

    if (pendingClientCalls) {
      if (sse) {
        sse.data(chunkFrame({ id: requestId, model, created, delta: {}, finishReason: 'tool_calls' }));
        sse.done();
        sse.end();
      } else {
        sendJSON(
          res,
          200,
          {
            id: requestId,
            object: 'chat.completion',
            created,
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: pendingClientContent,
                  ...(finalReasoning ? { reasoning_content: finalReasoning } : {}),
                  tool_calls: pendingClientCalls.map((c) => ({
                    id: c.id,
                    type: c.type || 'function',
                    function: { name: c.function.name, arguments: c.function.arguments || '' },
                  })),
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: {
              prompt_tokens: 0,
              completion_tokens: estimateTokens(pendingClientContent),
              total_tokens: estimateTokens(pendingClientContent),
            },
            session_id: session.id,
          },
          { 'X-Session-Id': session.id },
        );
      }
    } else if (sse) {
      sse.data(chunkFrame({ id: requestId, model, created, delta: {}, finishReason: 'stop' }));
      sse.done();
      sse.end();
    } else {
      sendJSON(
        res,
        200,
        {
          id: requestId,
          object: 'chat.completion',
          created,
          model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: finalContent,
                ...(finalReasoning ? { reasoning_content: finalReasoning } : {}),
              },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 0,
            completion_tokens: estimateTokens(finalContent),
            total_tokens: estimateTokens(finalContent),
          },
          session_id: session.id,
        },
        { 'X-Session-Id': session.id },
      );
    }

    session.lastTurn = {
      requestId,
      startedAt: turnStartedAt,
      finishedAt: Date.now(),
      status: turnStatus,
      contentChars: finalContent.length,
    };
    await store.saveSession(session).catch(() => {});

    if (!auxiliary && !pendingClientCalls && lastCleanContent.trim()) {
      flushTurn({ userMsg: latestUserContent, assistantMsg: lastCleanContent, endId, sessionId: session.id }).catch(() => {});
      void import('./sessionSync.js')
        .then((m) => m.onSessionUpdated(session.id, { sourceEnd: endId }))
        .catch(() => {});
    }
  } catch (e) {
    const abortedByClient = aborted || e?.name === 'AbortError' || /客户端已断开/.test(String(e?.message || ''));
    const status = abortedByClient ? 'aborted' : 'upstream_error';
    try {
      // 给本轮未拿到结果的内部 tool_calls 补终止结果（客户端原生工具留给客户端下轮带回）
      const msgs = session.messages || [];
      const seen = new Set(msgs.filter((m) => m.role === 'tool' && m.tool_call_id).map((m) => m.tool_call_id));
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const m = msgs[i];
        if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
        for (const tc of m.tool_calls) {
          if (!tc?.id || seen.has(tc.id)) continue;
          if (clientToolNames.has(tc.function?.name)) continue;
          store.addMessage(session, {
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function?.name || '',
            content: JSON.stringify({ ok: false, error: abortedByClient ? 'cancelled_by_client' : 'upstream_error' }),
          });
          seen.add(tc.id);
        }
        break;
      }
      session.lastTurn = {
        requestId,
        startedAt: turnStartedAt,
        finishedAt: Date.now(),
        status,
        contentChars: finalContent.length,
        ...(abortedByClient ? {} : { error: String(e?.message || e) }),
      };
      await store.saveSession(session).catch(() => {});
    } catch {
      // ignore
    }
    if (abortedByClient) {
      log.info(`客户端已断开，本轮中止（session=${session.id}）`);
      try {
        res.end();
      } catch {
        // ignore
      }
    } else if (sse && !sse.closed) {
      try {
        sse.data(chunkFrame({ id: requestId, model, created, delta: { content: `\n[代理错误] ${e.message}` } }));
        sse.data(chunkFrame({ id: requestId, model, created, delta: {}, finishReason: 'stop' }));
        sse.done();
      } catch {
        // ignore
      }
      sse.end();
      log.error('chat 处理失败:', e.message);
    } else if (!res.headersSent) {
      sendError(res, 500, e.message);
      log.error('chat 处理失败:', e.message);
    } else {
      try {
        res.end();
      } catch {
        // ignore
      }
      log.error('chat 处理失败:', e.message);
    }
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }
  return session.id;
}
