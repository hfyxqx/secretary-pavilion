import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, readFileIfExists } from './util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const SERVER_ROOT = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(SERVER_ROOT, '..');
export const DATA_DIR = path.join(REPO_ROOT, 'data');
export const CONFIG_FILE = path.join(SERVER_ROOT, 'config.json');

export const DEFAULTS = {
  host: '0.0.0.0',
  port: 18787,
  authToken: '',
  upstream: {
    baseUrl: 'http://127.0.0.1:19901/v1',
    apiKeyEnv: 'UPSTREAM_API_KEY',
    apiKey: '',
    model: 'mock-model',
    forceModel: true,
    extraHeaders: {},
  },
  maxRounds: 8,
  toolTimeoutMs: 60000,
  pollWaitSec: 55,
  toolResultMaxChars: 8000,
  memoryRecallTopK: 5,
  unifyDebounceMs: 30000,
  unifyMaxTokens: 4096,
  consciousness: {
    provider: 'builtin',
    layer: { root: 'G:\\小墨意识层' },
    mem0: { baseUrl: '', apiKey: '' },
  },
  consolidateIntervalMs: 1800000,
  contextLimit: 128000,
};

let config = structuredClone(DEFAULTS);

function deepMerge(base, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = typeof base === 'object' && base !== null && !Array.isArray(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge(out[k], v) : v;
  }
  return out;
}

export async function loadConfig() {
  const text = await readFileIfExists(CONFIG_FILE);
  if (text) {
    try {
      config = deepMerge(structuredClone(DEFAULTS), JSON.parse(text));
    } catch (e) {
      console.error('[config] config.json 解析失败，使用默认配置:', e.message);
    }
  }
  return config;
}

export function getConfig() {
  return config;
}

export async function updateConfig(patch) {
  config = deepMerge(config, patch);
  await atomicWrite(CONFIG_FILE, JSON.stringify(config, null, 2));
  return config;
}

export function maskConfig(cfg = config) {
  const copy = structuredClone(cfg);
  copy.authToken = copy.authToken ? '******' : '';
  if (copy.upstream) copy.upstream.apiKey = copy.upstream.apiKey ? '******' : '';
  if (copy.consciousness?.mem0) copy.consciousness.mem0.apiKey = copy.consciousness.mem0.apiKey ? '******' : '';
  return copy;
}

export function upstreamApiKey() {
  const u = config.upstream;
  return process.env[u.apiKeyEnv || 'UPSTREAM_API_KEY'] || u.apiKey || '';
}
