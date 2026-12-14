// 客户端 SSE 写出 + 上游 SSE 解析

export function createClientSSE(res, { hello = true } = {}) {
  let closed = false;
  const write = (line) => {
    if (closed || res.writableEnded) return;
    res.write(line);
  };
  return {
    start(extraHeaders = {}) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...extraHeaders,
      });
      if (hello) res.write(': connected\n\n');
    },
    data(obj) {
      write(`data: ${JSON.stringify(obj)}\n\n`);
    },
    commentEvent(evt) {
      write(`:evt ${JSON.stringify(evt)}\n\n`);
    },
    ping() {
      write(': ping\n\n');
    },
    done() {
      write('data: [DONE]\n\n');
    },
    end() {
      if (!closed) {
        closed = true;
        if (!res.writableEnded) res.end();
      }
    },
    get closed() {
      return closed || res.writableEnded;
    },
    markClosed() {
      closed = true;
    },
  };
}

export function chunkFrame({ id, model, delta, finishReason = null, created }) {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: delta || {},
        finish_reason: finishReason,
      },
    ],
  };
}

// 解析上游 SSE：async 迭代产出 JSON 对象（跳过 [DONE]）
export async function* iterateUpstreamSSE(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      // SSE 权威换行是 CRLF；统一成 LF 再按空行切帧（JSON 载荷里的换行一定是转义序列，不会误伤）
      if (buf.includes('\r\n')) buf = buf.replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLines = raw
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim());
        if (!dataLines.length) continue;
        const payload = dataLines.join('\n');
        if (payload === '[DONE]') return;
        try {
          yield JSON.parse(payload);
        } catch {
          // 忽略坏帧
        }
      }
    }
    const tail = buf.trim();
    if (tail) {
      const payload = tail
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .join('\n');
      if (payload && payload !== '[DONE]') {
        try {
          yield JSON.parse(payload);
        } catch {
          // ignore
        }
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
}
