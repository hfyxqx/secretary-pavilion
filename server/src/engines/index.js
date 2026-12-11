import { getConfig } from '../config.js';
import * as builtin from './builtin.js';
import * as mem0 from './mem0.js';

const ENGINES = { builtin, mem0 };

export const ENGINE_META = [
  { id: 'builtin', label: '内置（默认自带整套机制）' },
  { id: 'mem0', label: 'Mem0 记忆服务（可选）' },
];

export function currentProvider() {
  const id = getConfig().consciousness?.provider || 'builtin';
  return id === 'mem0' ? 'mem0' : 'builtin';
}

export function getEngine(id) {
  return ENGINES[id || currentProvider()] || builtin;
}
