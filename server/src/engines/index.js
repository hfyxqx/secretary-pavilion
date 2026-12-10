import { getConfig } from '../config.js';
import * as builtin from './builtin.js';
import * as layer from './layer.js';
import * as mem0 from './mem0.js';

const ENGINES = { builtin, layer, mem0 };

export const ENGINE_META = [
  { id: 'builtin', label: '内置（代理自己维护）' },
  { id: 'layer', label: '小墨意识层（只读接入）' },
  { id: 'mem0', label: 'Mem0 记忆服务' },
];

export function currentProvider() {
  return getConfig().consciousness?.provider || 'builtin';
}

export function getEngine(id) {
  return ENGINES[id || currentProvider()] || builtin;
}
