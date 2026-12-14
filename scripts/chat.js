// CLI 客户端：模拟 OpenAI 兼容客户端调用代理
// 用法：node scripts/chat.js --message "run:desktop 帮我回声" --end phone --stream
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    message: { type: 'string', default: '你好' },
    end: { type: 'string', default: 'desktop' },
    proxy: { type: 'string', default: 'http://127.0.0.1:18787' },
    token: { type: 'string', default: process.env.PROXY_TOKEN || '' },
    session: { type: 'string', default: '' },
    system: { type: 'string', default: '' },
    stream: { type: 'boolean', default: false },
    model: { type: 'string', default: 'mock-model' },
  },
});

const PROXY = values.proxy.replace(/\/+$/, '');

async function main() {
  const messages = [];
  if (values.system) messages.push({ role: 'system', content: values.system });
  messages.push({ role: 'user', content: values.message });

  const res = await fetch(`${PROXY}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-End-Id': values.end,
      ...(values.session ? { 'X-Session-Id': values.session } : {}),
      ...(values.token ? { Authorization: `Bearer ${values.token}` } : {}),
    },
    body: JSON.stringify({ model: values.model, messages, stream: values.stream }),
  });

  console.log(`HTTP ${res.status}  X-Session-Id=${res.headers.get('x-session-id') || '-'}`);

  if (!values.stream) {
    const json = await res.json();
    if (!res.ok) {
      console.error(JSON.stringify(json, null, 2));
      return;
    }
    console.log('--- assistant ---');
    console.log(json.choices?.[0]?.message?.content ?? '');
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  console.log('--- stream ---');
  const emitFrame = (raw) => {
    for (const line of raw.split('\n')) {
      if (line.startsWith(':evt ')) console.log('\n[evt]', line.slice(5));
    }
    const payload = raw
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .join('\n');
    if (!payload) return false;
    if (payload === '[DONE]') {
      console.log('\n--- done ---');
      return true;
    }
    try {
      const frame = JSON.parse(payload);
      const delta = frame.choices?.[0]?.delta;
      if (delta?.content) process.stdout.write(delta.content);
      if (frame.choices?.[0]?.finish_reason === 'stop') console.log('\n--- stop ---');
    } catch {
      // ignore
    }
    return false;
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    // SSE 权威换行是 CRLF；统一成 LF 再按空行切帧
    if (buf.includes('\r\n')) buf = buf.replace(/\r\n/g, '\n');
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const isDone = emitFrame(buf.slice(0, idx));
      buf = buf.slice(idx + 2);
      if (isDone) return;
    }
  }
  if (buf.trim()) emitFrame(buf.trim());
}

main().catch((e) => {
  console.error('请求失败:', e.message);
  process.exit(1);
});
