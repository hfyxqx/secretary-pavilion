// 代理自执行工具定义（不下发到任何端）
export const PROXY_TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'proxy__core_read',
      description:
        '读取代理保存的智能体核心文档。file 取 SOUL.md / AGENTS.md / USER.md / MEMORY.md / DREAMS.md / tools.md（tools.md 记录各接入 agent 软件的提示词）。',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', enum: ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md', 'tools.md'] },
        },
        required: ['file'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'proxy__core_write',
      description:
        '写入代理保存的智能体核心文档。mode=append 追加（自动换行分隔），mode=replace 整体替换。SOUL/AGENTS/USER/MEMORY 的写入会自动触发统一提示词重建。',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', enum: ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md', 'tools.md'] },
          content: { type: 'string' },
          mode: { type: 'string', enum: ['append', 'replace'] },
        },
        required: ['file', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'proxy__memory_search',
      description: '检索每日记忆笔记（memory/YYYY-MM-DD.md），返回相关条目。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'number' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'proxy__memory_append',
      description: '把一条值得长期记住的信息写入今天的每日笔记。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
      },
    },
  },
];

export async function executeProxyTool(name, args) {
  const identity = await import('./identity.js');
  const memory = await import('./memory/engine.js');
  const notes = await import('./memory/notes.js');
  switch (name) {
    case 'proxy__core_read': {
      const content = await identity.readDoc(args?.file);
      return { ok: true, file: args?.file, content };
    }
    case 'proxy__core_write': {
      const next = await identity.writeDoc(args?.file, args?.content ?? '', args?.mode === 'append' ? 'append' : 'replace');
      return { ok: true, file: args?.file, chars: next.length };
    }
    case 'proxy__memory_search': {
      const hits = await memory.search(args?.query, args?.limit || 5);
      return { ok: true, hits };
    }
    case 'proxy__memory_append': {
      const ok = await notes.appendNote(args?.text, { source: 'agent' });
      return { ok };
    }
    default:
      return { ok: false, error: `未知代理工具: ${name}` };
  }
}
