import { getRegistry } from './store.js';
import { getConfig } from './config.js';
import { PROXY_TOOL_DEFS } from './proxyTools.js';
import { mcpToolDefs } from './mcpHands.js';

export function parseToolName(name) {
  if (!name) return null;
  if (name.startsWith('proxy__')) return { kind: 'proxy', proxyName: name };
  const m = /^([A-Za-z0-9_-]+?)__(.+)$/.exec(name);
  if (m) return { kind: 'end', end: m[1].toLowerCase(), toolName: m[2] };
  return { kind: 'unknown', toolName: name };
}

/**
 * 生成给模型的工具定义：
 * - 默认（不传参）保留全量，兼容旧调用；
 * - 传入 endId + allowedHands 时：当前手工具 + allowedHands 内的跨手工具 + proxy 工具。
 */
export function buildToolDefs({ endId = '', allowedHands = null, isAgent = false } = {}) {
  const registry = getRegistry();
  const current = String(endId || '').toLowerCase();
  const allowed =
    allowedHands === null
      ? null
      : new Set([current, ...(Array.isArray(allowedHands) ? allowedHands : [])].map((x) => String(x || '').toLowerCase()).filter(Boolean));
  const defs = [];
  for (const [owner, tools] of Object.entries(registry.tools || {})) {
    const ownerId = String(owner || '').toLowerCase();
    if (allowed && !allowed.has(ownerId)) continue;
    for (const tool of tools || []) {
      if (!tool?.function?.name) continue;
      const original = tool.function;
      defs.push({
        type: 'function',
        function: {
          name: `${owner}__${original.name}`,
          description: `[执行端: ${owner}] ${original.description || ''}`.trim(),
          parameters: original.parameters || { type: 'object', properties: {} },
        },
      });
    }
  }
  // 普通连接口令（agent 令牌）默认不暴露写核心文档工具；显式配置 agentCoreWrite=true 才恢复
  const hideCoreWrite = isAgent === true && getConfig().agentCoreWrite !== true;
  const proxyDefs = hideCoreWrite
    ? PROXY_TOOL_DEFS.filter((d) => d?.function?.name !== 'proxy__core_write')
    : PROXY_TOOL_DEFS;
  return [...defs, ...mcpToolDefs({ allowed }), ...proxyDefs];
}

export function listEndTools() {
  const registry = getRegistry();
  const out = {};
  for (const [endId, tools] of Object.entries(registry.tools || {})) {
    out[endId] = (tools || [])
      .filter((t) => t?.function?.name)
      .map((t) => {
        const params = t.function.parameters;
        const paramCount =
          params && typeof params === 'object' && params.properties && typeof params.properties === 'object'
            ? Object.keys(params.properties).length
            : undefined;
        return {
          name: t.function.name,
          description: t.function.description || '',
          ...(paramCount !== undefined ? { paramCount } : {}),
        };
      });
  }
  return out;
}
