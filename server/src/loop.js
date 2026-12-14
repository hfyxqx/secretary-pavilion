import { getConfig } from './config.js';
import { buildSystemParts, composeMessages } from './context.js';
import { buildToolDefs, parseToolName } from './tools.js';
import { executeProxyTool } from './proxyTools.js';
import { dispatchBatch, watchProgress } from './inbound.js';
import { callUpstreamStream } from './upstream.js';
import { createMarkerStripper } from './marker.js';
import { createClientSSE, chunkFrame } from './sse.js';
import * as store from './store.js';
import * as prompt from './prompt.js';
import { createLogger, estimateTokens, genId, sendError, sendJSON, sha256, truncate } from './util.js';
import { flushTurn } from './memory/engine.js';

const log = createLogger('loop');

function guessSoftware(userAgent, systemContents) {
  const content = (systemContents || []).join('\n');
  if (/hermes/i.test(content) || /hermes/i.test(userAgent)) return 'Hermes';
  const m = /You are ([\w .-]{2,40}?)(?:,| built|\s+by|\n|$)/i.exec(content);
  if (m) return m[1].trim();
  const uaName = String(userAgent || '').split(/[\s/]/)[0];
  if (uaName && !/^mozilla$/i.test(uaName) && !/^node$/i.test(uaName)) return uaName;
  return '';
}

function parseArgs(raw) {
  try {
    return { ok: true, args: JSON.parse(raw || '{}') };
  } catch (e) {
    return { ok: false, args: {}, error: `tool 参数不是合法 JSON: ${e.message}` };
  }
}

export async function handleChat(req, res, body) {
  const cfg = getConfig();
  const endId = String(req.headers['x-end-id'] || body.end || 'desktop').toLowerCase();
  const stream = !!body.stream;

  const incoming = Array.isArray(body.messages) ? body.messages : [];
  const systemContents = incoming
    .filter((m) => m.role === 'system' && typeof m.content === 'string')
    .map((m) => m.content);
  const userMessages = incoming.filter((m) => m.role === 'user');
  const latest = userMessages[userMessages.length - 1];
  if (!latest) return sendError(res, 400, 'messages 中缺少 user 消息', 'invalid_request_error');
  const latestUserContent =
    typeof latest.content === 'string' ? latest.content : JSON.stringify(latest.content ?? '');

  let sessionId = req.headers['x-session-id'] || body.session_id || null;
  let session = sessionId ? await store.getSession(sessionId) : null;
  let fingerprint = null;
  if (!session) {
    const anchor = incoming.find((m) => m.role === 'user');
    fingerprint = sha256(String(anchor?.content ?? latestUserContent).slice(0, 500));
    session = await store.findSessionByFingerprint(fingerprint);
    if (session) sessionId = session.id;
  }
  if (!session) {
    sessionId = store.sanitizeSessionId(sessionId || genId('s'));
    session = store.createSession(sessionId, endId, fingerprint);
  }

  store.touchEnd(endId);
  const snapshot = {
    receivedAt: Date.now(),
    clientModel: body.model || '',
    stream: !!body.stream,
    systemCount: systemContents.length,
    messages: incoming.slice(-8).map((m) => ({
      role: m.role,
      content:
        typeof m.content === 'string'
          ? m.content.slice(0, 4000)
          : JSON.stringify(m.content ?? '').slice(0, 4000),
    })),
  };
  store.touchClient(endId, snapshot);
  const userAgent = String(req.headers['user-agent'] || '');
  prompt
    .capture(endId, systemContents, { userAgent, software: guessSoftware(userAgent, systemContents) })
    .catch((e) => log.warn('系统提示词截取失败:', e.message));

  store.addMessage(session, { role: 'user', content: latestUserContent, sourceEnd: endId });
  await store.saveSession(session);

  const requestId = `chatcmpl-${genId('x')}`;
  const created = Math.floor(Date.now() / 1000);
  const model =
    cfg.upstream.forceModel !== false ? cfg.upstream.model : body.model || cfg.upstream.model;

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
  let lastCleanContent = '';
  const maxRounds = cfg.maxRounds || 8;

  try {
    if (sse) {
      sse.start({ 'X-Session-Id': session.id });
      sse.data(chunkFrame({ id: requestId, model, created, delta: { role: 'assistant', content: '' } }));
      heartbeat = setInterval(() => sse.ping(), 15000);
      if (heartbeat.unref) heartbeat.unref();
    }

    // 系统注入按请求装配一次，工具循环各轮复用（避免每轮重读核心文档 / 重跑记忆召回）
    const systemParts = await buildSystemParts({ latestUserContent });

    for (let round = 1; ; round += 1) {
      if (aborted) throw new Error('客户端已断开');
      if (round > maxRounds) {
        const note = '\n[已达到工具循环上限，本轮结束]';
        finalContent += note;
        if (sse) sse.data(chunkFrame({ id: requestId, model, created, delta: { content: note } }));
        store.addMessage(session, { role: 'assistant', content: note });
        break;
      }

      const messages = composeMessages(systemParts, session);
      const tools = buildToolDefs();
      const payload = { model, messages, tools };
      if (typeof body.temperature === 'number') payload.temperature = body.temperature;

      const stripper = createMarkerStripper();
      const toolCalls = new Map();
      let cleanContent = '';

      for await (const frame of await callUpstreamStream(payload, { signal: controller.signal, sessionKey: session.id })) {
        if (aborted) throw new Error('客户端已断开');
        const choice = frame?.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta || {};
        if (delta.content) {
          const out = stripper.feed(delta.content);
          if (out) {
            cleanContent += out;
            finalContent += out;
            if (sse) sse.data(chunkFrame({ id: requestId, model, created, delta: { content: out } }));
          }
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const cur = toolCalls.get(idx) || { id: '', type: 'function', function: { name: '', arguments: '' } };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.function.name = tc.function.name;
            if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
            toolCalls.set(idx, cur);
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
        store.addMessage(session, { role: 'assistant', content: cleanContent, targetEnd: stripper.target || null });
        await store.saveSession(session);
        break;
      }

      calls.forEach((c) => {
        if (!c.id) c.id = genId('call');
      });
      store.addMessage(session, {
        role: 'assistant',
        content: cleanContent,
        tool_calls: calls,
        targetEnd: stripper.target || null,
      });
      await store.saveSession(session, { defer: true });

      const targetEnd = stripper.target || endId;
      const groups = new Map();
      const proxyCalls = [];
      for (const call of calls) {
        const parsed = parseToolName(call.function.name);
        const { args } = parseArgs(call.function.arguments);
        if (parsed?.kind === 'proxy') {
          proxyCalls.push({ call, args });
        } else {
          const end = parsed?.kind === 'end' ? parsed.end : targetEnd;
          const toolName = parsed?.kind === 'end' ? parsed.toolName : call.function.name;
          if (!groups.has(end)) groups.set(end, []);
          groups.get(end).push({ call, toolName, args });
        }
      }

      const resultById = new Map();

      for (const { call, args } of proxyCalls) {
        if (sse) sse.commentEvent({ type: 'tool_start', callId: call.id, end: 'proxy', tool: call.function.name });
        let result;
        try {
          result = await executeProxyTool(call.function.name, args);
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

      await Promise.all(
        [...groups.entries()].map(async ([end, items]) => {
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
      );

      for (const call of calls) {
        const result = resultById.get(call.id) ?? { ok: false, error: 'unrouted' };
        store.addMessage(session, {
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: truncate(JSON.stringify(result), cfg.toolResultMaxChars || 8000),
        });
      }
      await store.saveSession(session, { defer: true });
    }

    if (sse) {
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
          choices: [{ index: 0, message: { role: 'assistant', content: finalContent }, finish_reason: 'stop' }],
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

    if (lastCleanContent.trim()) {
      flushTurn({ userMsg: latestUserContent, assistantMsg: lastCleanContent, endId, sessionId: session.id }).catch(() => {});
    }
  } catch (e) {
    if (sse && !sse.closed) {
      try {
        sse.data(chunkFrame({ id: requestId, model, created, delta: { content: `\n[代理错误] ${e.message}` } }));
        sse.data(chunkFrame({ id: requestId, model, created, delta: {}, finishReason: 'stop' }));
        sse.done();
      } catch {
        // ignore
      }
      sse.end();
    } else if (!res.headersSent) {
      sendError(res, 500, e.message);
    } else {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    log.error('chat 处理失败:', e.message);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }
  return session.id;
}
