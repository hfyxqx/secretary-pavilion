import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, readFileIfExists } from './util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const SERVER_ROOT = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(SERVER_ROOT, '..');
export const DATA_DIR = process.env.INTELLIGENT_PROXY_DATA
  ? path.resolve(process.env.INTELLIGENT_PROXY_DATA)
  : path.join(REPO_ROOT, 'data');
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
    root: 'data/consciousness',
    vault: 'data/wiki',
    db: 'data/state/consciousness.sqlite',
    schedule: {
      enabled: true,
      tidy: '23:00',
      knowledge: '23:15',
      dream: '23:30',
      health: '08:30',
      eventsMinutes: 15,
      profile: 'Sun 22:00',
      catchUp: true,
    },
    consolidateDays: 3,
    coreTokenBudget: 12000,
    injectionLimits: { 'SOUL.md': 4000, 'AGENTS.md': 16000, 'USER.md': 2000, 'MEMORY.md': 4000, 'IDENTITY.md': 500 },
    embedding: {
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      model: 'bge-m3',
      dims: 1024,
      apiKey: '',
      batch: 16,
    },
    vector: { backend: 'auto' },
    tidy: {
      deleteBelowTokens: 60000,
      deleteIdleHours: 2,
      archiveMidIdleHours: 6,
      archiveHighIdleHours: 24,
      highTokens: 100000,
      protectEnds: ['main'],
      protectedSessionKeys: [],
      coldEvents: 50000,
      coldBytes: 8388608,
    },
    dreaming: { corpusDays: 2, minPromoteConfidence: 0.6, maxCandidates: 40 },
    knowledge: { themesPerRun: 2, componentLogDays: 90, healthDays: 180 },
    backup: { everyDays: 3, keep: 5 },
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

function normalizeConsciousness() {
  const c = (config.consciousness ||= {});
  let changed = false;
  if (c.provider === 'layer') {
    c.provider = 'builtin';
    changed = true;
    console.warn('[config] provider=layer 已废弃，已迁移为 builtin（本地内置意识）');
  }
  if ('layer' in c) {
    delete c.layer;
    changed = true;
  }
  if (!c.mem0) {
    c.mem0 = { baseUrl: '', apiKey: '' };
    changed = true;
  }
  return changed;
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
  if (normalizeConsciousness()) {
    await atomicWrite(CONFIG_FILE, JSON.stringify(config, null, 2));
  }
  return config;
}

export function getConfig() {
  return config;
}

export async function updateConfig(patch) {
  config = deepMerge(config, patch);
  normalizeConsciousness();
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
