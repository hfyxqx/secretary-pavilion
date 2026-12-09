// 模拟端：注册工具、长轮询领取调用、执行、回传结果、上报进度
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    end: { type: 'string', default: 'desktop' },
    proxy: { type: 'string', default: 'http://127.0.0.1:18787' },
    token: { type: 'string', default: process.env.PROXY_TOKEN || '' },
    wait: { type: 'string', default: '55' },
  },
});

const END = values.end;
const PROXY = values.proxy.replace(/\/+$/, '');
const TOKEN = values.token;
const WAIT = Number(values.wait) || 55;

function headers() {
  return {
    'Content-Type': 'application/json',
    'X-End-Id': END,
    ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
  };
}

async function api(path, method = 'GET', body) {
  const res = await fetch(`${PROXY}${path}`, {
    method,
    headers: headers(),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try {
    return { status: res.status, json: JSON.parse(text) };
  } catch {
    return { status: res.status, text };
  }
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'echo',
      description: '原样回声给定文本，并标注执行端。用于测试双端工具路由。',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: '要回声的文本' } },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sysinfo',
      description: '返回本端的系统信息（模拟）。',
      parameters: { type: 'object', properties: {} },
    },
  },
];

async function execute(tool, args) {
  if (tool === 'echo') {
    return { ok: true, result: { echo: args?.text ?? '', end: END, at: new Date().toISOString() } };
  }
  if (tool === 'sysinfo') {
    return { ok: true, result: { end: END, platform: END === 'desktop' ? 'windows-mock' : 'android-mock', fake: true } };
  }
  return { ok: false, error: `未知工具: ${tool}` };
}

async function main() {
  const reg = await api('/v1/end/register', 'POST', { name: `${END}-mock` });
  console.log(`[mock-end:${END}] 注册:`, reg.json);
  const tools = await api('/v1/end/tools', 'POST', { tools: TOOLS });
  console.log(`[mock-end:${END}] 工具注册:`, tools.json);
  let running = true;
  process.on('SIGINT', () => {
    running = false;
    process.exit(0);
  });

  while (running) {
    let poll;
    try {
      poll = await api(`/v1/end/poll?wait=${WAIT}`);
    } catch (e) {
      console.warn(`[mock-end:${END}] poll 失败，3s 后重试:`, e.message);
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    const tasks = poll.json?.tasks || [];
    if (!tasks.length) continue;
    for (const task of tasks) {
      console.log(`[mock-end:${END}] 收到调用 ${task.callId} 工具=${task.tool} 参数=${JSON.stringify(task.args)}`);
      try {
        await api('/v1/end/progress', 'POST', {
          callId: task.callId,
          text: `${END} 端开始执行 ${task.tool} …`,
        });
        await new Promise((r) => setTimeout(r, 400));
        const out = await execute(task.tool, task.args);
        await api('/v1/end/progress', 'POST', {
          callId: task.callId,
          text: `${END} 端执行 ${task.tool} ${out.ok ? '完成' : '失败'}`,
        });
        const sent = await api('/v1/end/result', 'POST', {
          callId: task.callId,
          ok: out.ok,
          result: out.result,
          error: out.error,
        });
        console.log(`[mock-end:${END}] 回传 ${task.callId}:`, sent.status, sent.json);
      } catch (e) {
        console.error(`[mock-end:${END}] 执行/回传失败:`, e.message);
        try {
          await api('/v1/end/result', 'POST', { callId: task.callId, ok: false, error: e.message });
        } catch {
          // ignore
        }
      }
    }
  }
}

main().catch((e) => {
  console.error('[mock-end] 启动失败:', e);
  process.exit(1);
});
