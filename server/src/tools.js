import { getRegistry } from './store.js';
import { PROXY_TOOL_DEFS } from './proxyTools.js';

export function parseToolName(name) {
  if (!name) return null;
  if (name.startsWith('proxy__')) return { kind: 'proxy', proxyName: name };
  const m = /^([A-Za-z0-9_-]+?)__(.+)$/.exec(name);
  if (m) return { kind: 'end', end: m[1].toLowerCase(), toolName: m[2] };
  return { kind: 'unknown', toolName: name };
}

export function buildToolDefs() {
  const registry = getRegistry();
  const defs = [];
  for (const [endId, tools] of Object.entries(registry.tools || {})) {
    for (const tool of tools || []) {
      if (!tool?.function?.name) continue;
      const original = tool.function;
      defs.push({
        type: 'function',
        function: {
          name: `${endId}__${original.name}`,
          description: `[执行端: ${endId}] ${original.description || ''}`.trim(),
          parameters: original.parameters || { type: 'object', properties: {} },
        },
      });
    }
  }
  return [...defs, ...PROXY_TOOL_DEFS];
}

export function listEndTools() {
  const registry = getRegistry();
  const out = {};
  for (const [endId, tools] of Object.entries(registry.tools || {})) {
    out[endId] = (tools || [])
      .filter((t) => t?.function?.name)
      .map((t) => ({ name: t.function.name, description: t.function.description || '' }));
  }
  return out;
}
