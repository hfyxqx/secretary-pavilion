import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, readFileIfExists } from './util.js';
import { defaultEmbedModel, resolveEmbedModel } from './consciousness/embedModels.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const SERVER_ROOT = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(SERVER_ROOT, '..');
export const DATA_DIR = process.env.INTELLIGENT_PROXY_DATA
  ? path.resolve(process.env.INTELLIGENT_PROXY_DATA)
  : path.join(REPO_ROOT, 'data');
export const CONFIG_FILE = process.env.SECRETARY_CONFIG_FILE
  ? path.resolve(process.env.SECRETARY_CONFIG_FILE)
  : path.join(SERVER_ROOT, 'config.json');

export const DEFAULTS = {
  host: '0.0.0.0',
  port: 18787,
  authToken: '',
  // 额外允许访问的 Host（如 Cloudflare 命名隧道自定义域名，可写 *.example.com）
  allowedHosts: [],
  upstream: {
    baseUrl: 'http://127.0.0.1:19901/v1',
    apiKeyEnv: 'UPSTREAM_API_KEY',
    apiKey: '',
    model: 'mock-model',
    forceModel: true,
    extraHeaders: {},
  },
  upstreams: [],
  defaultUpstreamId: '',
  // MCP 手（无对话通道）：[{ id:'operit', name:'Operit', url:'http://手机:8765/mcp', token:'...', enabled:true }]
  mcpHands: [],
  maxRounds: 32,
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
    // 知识库外部编辑器适配器（内置 obsidian-isolated：独立 Obsidian；其他实现见 vaultAdapters/）
    vaultEditor: { adapter: 'obsidian-isolated' },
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
    embedding: {
      provider: 'embedded',
      baseUrl: '',
      model: 'bge-small-zh-v1.5',
      dims: 512,
      apiKey: '',
      batch: 8,
      idleUnloadSec: 120,
    },
    vector: { backend: 'auto', autofetch: true },
    tidy: {
      // assistant（默认）：助理型，普通会话聊完就收；连续多天续聊的长期线程放宽；cron 当晚归档；永不删除
      // archive-30d：项目型，普通会话闲置 N 天后只归档，不删除
      // legacy：按体量与闲置分档整理；allowDelete=false 时删除档改为归档
      // off：不自动处理会话
      policy: 'assistant',
      closeIdleHours: 12,
      longLivedMinDays: 3,
      longIdleDays: 7,
      cronIdleHours: 2,
      archiveAfterDays: 30,
      allowDelete: false,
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
    knowledge: { themesPerRun: 2, suggestionsPerRun: 8, componentLogDays: 90, healthDays: 180 },
    backup: { everyDays: 3, keep: 5 },
    mem0: { baseUrl: '', apiKey: '' },
  },
  consolidateIntervalMs: 1800000,
  contextLimit: 128000,
  // 回收站：data/backups 下清理/删除备份的自动永久删除天数（0 = 不自动删除）
  recycleBin: { retentionDays: 30 },
};

let config = structuredClone(DEFAULTS);

const UNSAFE_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepMerge(base, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = typeof base === 'object' && base !== null && !Array.isArray(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (UNSAFE_CONFIG_KEYS.has(k)) continue;
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge(out[k], v) : v;
  }
  return out;
}

function sanitizeUpstreamEntry(entry, fallbackId) {
  const src = entry && typeof entry === 'object' ? entry : {};
  const id = String(src.id || fallbackId || '').trim() || fallbackId;
  const name = String(src.name || (id === 'default' ? '默认主 API' : id)).trim().slice(0, 80);
  const entryOut = {
    id,
    name,
    baseUrl: String(src.baseUrl || ''),
    model: String(src.model || ''),
    apiKey: String(src.apiKey || ''),
    apiKeyEnv: src.apiKeyEnv === undefined ? (id === 'default' ? 'UPSTREAM_API_KEY' : '') : String(src.apiKeyEnv || ''),
    forceModel: src.forceModel !== false,
    extraHeaders: src.extraHeaders && typeof src.extraHeaders === 'object' && !Array.isArray(src.extraHeaders) ? { ...src.extraHeaders } : {},
  };
  return entryOut;
}

function syncUpstreamFromActive() {
  const list = Array.isArray(config.upstreams) ? config.upstreams : [];
  if (!list.length) return false;
  let active = list.find((u) => u && u.id === config.defaultUpstreamId);
  if (!active) {
    active = list[0];
    config.defaultUpstreamId = active.id;
  }
  const next = {
    baseUrl: active.baseUrl || '',
    apiKeyEnv: active.apiKeyEnv === undefined ? '' : active.apiKeyEnv,
    apiKey: active.apiKey || '',
    model: active.model || '',
    forceModel: active.forceModel !== false,
    extraHeaders: active.extraHeaders && typeof active.extraHeaders === 'object' ? { ...active.extraHeaders } : {},
  };
  const changed = JSON.stringify(config.upstream || {}) !== JSON.stringify(next);
  config.upstream = next;
  return changed;
}

function syncActiveFromUpstream() {
  const list = Array.isArray(config.upstreams) ? config.upstreams : [];
  if (!list.length) return false;
  const up = config.upstream && typeof config.upstream === 'object' ? config.upstream : {};
  let active = list.find((u) => u && u.id === config.defaultUpstreamId) || list[0];
  const before = JSON.stringify(active);
  active.baseUrl = String(up.baseUrl || '');
  active.model = String(up.model || '');
  active.apiKey = String(up.apiKey || '');
  active.apiKeyEnv = up.apiKeyEnv === undefined ? '' : String(up.apiKeyEnv || '');
  active.forceModel = up.forceModel !== false;
  active.extraHeaders = up.extraHeaders && typeof up.extraHeaders === 'object' && !Array.isArray(up.extraHeaders) ? { ...up.extraHeaders } : {};
  return before !== JSON.stringify(active);
}

function normalizeUpstreams({ fromPatch = null } = {}) {
  let changed = false;
  const raw = Array.isArray(config.upstreams) ? config.upstreams : [];
  if (!raw.length) {
    const seeded = sanitizeUpstreamEntry({ ...(config.upstream || {}), id: 'default', name: '默认主 API' }, 'default');
    config.upstreams = [seeded];
    config.defaultUpstreamId = 'default';
    syncUpstreamFromActive();
    return true;
  }
  const seen = new Set();
  const next = [];
  raw.forEach((item, idx) => {
    let id = String(item?.id || '').trim();
    if (!id || seen.has(id)) {
      let n = idx + 1;
      do {
        id = `up-${n++}`;
      } while (seen.has(id));
    }
    seen.add(id);
    const clean = sanitizeUpstreamEntry({ ...item, id }, id);
    if (JSON.stringify(clean) !== JSON.stringify(item)) changed = true;
    next.push(clean);
  });
  config.upstreams = next;
  if (!config.defaultUpstreamId || !next.some((u) => u.id === config.defaultUpstreamId)) {
    config.defaultUpstreamId = next[0].id;
    changed = true;
  }
  if (fromPatch === 'upstream') {
    if (syncActiveFromUpstream()) changed = true;
  } else {
    if (syncUpstreamFromActive()) changed = true;
  }
  return changed;
}

export function activeUpstream() {
  // 运行时始终以 config.upstream 为准（由 normalizeUpstreams 与默认项同步；兼容直接修改 upstream 的调用方/测试）
  const cfg = getConfig();
  if (cfg.upstream && typeof cfg.upstream === 'object') return cfg.upstream;
  const list = cfg.upstreams;
  if (Array.isArray(list) && list.length) {
    return list.find((u) => u && u.id === cfg.defaultUpstreamId) || list[0];
  }
  return cfg.upstream || {};
}

export function resolveUpstreamEntry(id) {
  const cfg = getConfig();
  if (id) {
    const found = (cfg.upstreams || []).find((u) => u && u.id === String(id));
    return found || null;
  }
  return activeUpstream();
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
  // 旧版顶层 mem0 迁移进 consciousness.mem0 后清掉（避免残留敏感字段）
  if (config.mem0 && typeof config.mem0 === 'object') {
    if (!c.mem0.baseUrl && config.mem0.baseUrl) c.mem0.baseUrl = String(config.mem0.baseUrl);
    if (!c.mem0.apiKey && config.mem0.apiKey) c.mem0.apiKey = String(config.mem0.apiKey);
    delete config.mem0;
    changed = true;
  }
  if ('memoryProvider' in config) {
    delete config.memoryProvider;
    changed = true;
  }
  const emb = (c.embedding ||= {});
  const rawProv = String(emb.provider || '').toLowerCase();
  if (!['embedded', 'openai', 'none'].includes(rawProv)) {
    // Ollama 标准 bge 弃用：默认迁移到内置中文小模型
    emb.provider = 'embedded';
    emb.model = 'bge-small-zh-v1.5';
    emb.dims = 512;
    emb.baseUrl = '';
    emb.apiKey = '';
    emb.batch = 8;
    changed = true;
    console.warn('[config] embedding.provider=ollama 已弃用，已迁移为内置小模型 bge-small-zh-v1.5（512 维）');
  }
  if (emb.provider === 'embedded') {
    const def = resolveEmbedModel(emb.model) || defaultEmbedModel();
    if (emb.model !== def.id) {
      emb.model = def.id;
      changed = true;
    }
    if (Number(emb.dims) !== def.dims) {
      emb.dims = def.dims;
      changed = true;
    }
    if (!Number.isFinite(Number(emb.batch)) || Number(emb.batch) < 1) {
      emb.batch = 8;
      changed = true;
    }
    if (!Number.isFinite(Number(emb.idleUnloadSec)) || Number(emb.idleUnloadSec) < 0) {
      emb.idleUnloadSec = 120;
      changed = true;
    }
  }
  return changed;
}

const LEGACY_DEFAULT_MAX_ROUNDS = 12;

function normalizeLimits() {
  let changed = false;
  const n = Number(config.maxRounds);
  if (!Number.isFinite(n) || n < 1) {
    config.maxRounds = DEFAULTS.maxRounds;
    changed = true;
  } else if (Math.floor(n) === LEGACY_DEFAULT_MAX_ROUNDS) {
    config.maxRounds = DEFAULTS.maxRounds;
    changed = true;
    console.warn(
      `[config] maxRounds 旧默认 ${LEGACY_DEFAULT_MAX_ROUNDS} 已自动提升为 ${DEFAULTS.maxRounds}（复杂工具任务需要更多轮；可在 config.json 调整）`,
    );
  } else if (n !== Math.floor(n)) {
    config.maxRounds = Math.floor(n);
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
  const upstreamChanged = normalizeUpstreams();
  if (normalizeConsciousness() || upstreamChanged || normalizeLimits()) {
    await atomicWrite(CONFIG_FILE, JSON.stringify(config, null, 2));
  }
  return config;
}

export function getConfig() {
  return config;
}

export async function updateConfig(patch) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const touchesUpstreams = Object.prototype.hasOwnProperty.call(p, 'upstreams') || Object.prototype.hasOwnProperty.call(p, 'defaultUpstreamId');
  const touchesUpstream = Object.prototype.hasOwnProperty.call(p, 'upstream');
  config = deepMerge(config, p);
  normalizeUpstreams({ fromPatch: touchesUpstreams ? null : touchesUpstream ? 'upstream' : null });
  normalizeConsciousness();
  await atomicWrite(CONFIG_FILE, JSON.stringify(config, null, 2));
  return config;
}

export function maskConfig(cfg = config) {
  const copy = structuredClone(cfg);
  copy.authToken = copy.authToken ? '******' : '';
  if (copy.upstream) copy.upstream.apiKey = copy.upstream.apiKey ? '******' : '';
  if (Array.isArray(copy.upstreams)) {
    for (const u of copy.upstreams) {
      if (u && typeof u === 'object') u.apiKey = u.apiKey ? '******' : '';
    }
  }
  if (copy.consciousness?.mem0) copy.consciousness.mem0.apiKey = copy.consciousness.mem0.apiKey ? '******' : '';
  if (copy.mem0 && typeof copy.mem0 === 'object' && copy.mem0.apiKey) copy.mem0.apiKey = '******';
  if (copy.consciousness?.embedding) copy.consciousness.embedding.apiKey = copy.consciousness.embedding.apiKey ? '******' : '';
  if (Array.isArray(copy.mcpHands)) {
    for (const h of copy.mcpHands) {
      if (h && typeof h === 'object' && h.token) h.token = '******';
    }
  }
  return copy;
}

export function upstreamApiKey(entry = activeUpstream()) {
  const e = entry || config.upstream || {};
  const envName = e.apiKeyEnv === undefined ? 'UPSTREAM_API_KEY' : String(e.apiKeyEnv || '');
  return (envName && process.env[envName]) || e.apiKey || '';
}
