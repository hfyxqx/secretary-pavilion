import { api } from './shared.js';

export interface HealthState {
  ok: boolean;
  uptime: number;
  ends: Record<string, { name: string; lastSeen: number; online: boolean }>;
}

export interface LlmTestRecord {
  ok: boolean;
  at: number;
  latencyMs?: number;
  error?: string;
}

export interface ProxyState {
  health: HealthState | null;
  status: any | null;
  access: any | null;
  overview: any | null;
  lastLlmTest: LlmTestRecord | null;
  online: boolean;
  authFailed: boolean;
  error: string;
}

const LLM_TEST_KEY = 'secretary-pavilion.lastLlmTest';

function loadLlmTest(): LlmTestRecord | null {
  try {
    const raw = localStorage.getItem(LLM_TEST_KEY);
    return raw ? (JSON.parse(raw) as LlmTestRecord) : null;
  } catch {
    return null;
  }
}

const state: ProxyState = {
  health: null,
  status: null,
  access: null,
  overview: null,
  lastLlmTest: loadLlmTest(),
  online: false,
  authFailed: false,
  error: '',
};

const listeners = new Set<(s: ProxyState) => void>();
let timer: number | null = null;
let accessTimer: number | null = null;
/** refreshAll 是否还在跑：跑着的时候新的一拍直接跳过，不排队。 */
let refreshing = false;

export function getState(): ProxyState {
  return state;
}

export function subscribe(fn: (s: ProxyState) => void): () => void {
  listeners.add(fn);
  fn(state);
  return () => listeners.delete(fn);
}

function emit(): void {
  for (const fn of listeners) {
    try {
      fn(state);
    } catch (err) {
      // 单个订阅者抛错不得中断其余订阅者，也不许把异常抛回轮询循环
      console.error('[state] 订阅者回调异常', err);
    }
  }
}

export function recordLlmTest(rec: Omit<LlmTestRecord, 'at'>): void {
  state.lastLlmTest = { ...rec, at: Date.now() };
  try {
    localStorage.setItem(LLM_TEST_KEY, JSON.stringify(state.lastLlmTest));
  } catch {
    /* 存不下就算了，不影响功能 */
  }
  emit();
}

/** 上游配置保存/切换后清掉旧的检测结果，避免顶栏一直挂着过期的「上次检测失败」。 */
export function clearLlmTest(): void {
  if (!state.lastLlmTest) return;
  state.lastLlmTest = null;
  try {
    localStorage.removeItem(LLM_TEST_KEY);
  } catch {
    /* ignore */
  }
  emit();
}

export function accessBusy(access: any): boolean {
  if (!access) return false;
  const ts = access.tailscale || {};
  const cf = access.cloudflared || {};
  return Boolean(
    ts.helperBuilding ||
      ts.state === 'starting' ||
      ts.state === 'auth_required' ||
      cf.downloading ||
      cf.state === 'starting',
  );
}

export function endsSummary(s: ProxyState): { online: number; total: number } {
  const ends = s.health?.ends || {};
  const all = Object.values(ends);
  return { online: all.filter((e) => e.online).length, total: all.length };
}

export async function refreshAll(): Promise<void> {
  // 上一轮还没跑完时这一拍直接跳过：代理接了连接却不回答的话，
  // 没有这道闸门每 15 秒就会多叠一个永不结束的请求。
  if (refreshing) return;
  refreshing = true;
  try {
    await refreshOnce();
  } finally {
    refreshing = false;
  }
}

async function refreshOnce(): Promise<void> {
  try {
    const health = await api<HealthState>('/v1/health');
    if (!health.ok) {
      state.online = false;
      state.error = health.error || '';
      // /v1/health 在鉴权之前派发、永远 200，不会给出 401，
      // 所以 authFailed 不由它推导，这里保留上一次的 admin 结论。
      // 离线时一并停掉 3 s 加速轮询，避免对着死端点空转。
      if (accessTimer !== null) {
        window.clearInterval(accessTimer);
        accessTimer = null;
      }
      emit();
      return;
    }
    state.online = true;
    state.error = '';
    state.health = health.data;

    const [status, overview, access] = await Promise.all([
      api('/v1/admin/consciousness/status'),
      api('/v1/admin/overview'),
      api('/v1/admin/access'),
    ]);

    // 只有这三个 admin 端点会因令牌无效返回 401：authFailed 由此推导
    //（任一 401 → true；本轮没有 401 → false，令牌恢复后自动清除）。
    // 失败的分片保留旧值不清空，但把错误写进 state.error，不假装数据是新的。
    type AdminSlice = {
      label: string;
      res: { ok: boolean; status: number; data: any; error?: string };
      apply: (data: any) => void;
    };
    const adminSlices: AdminSlice[] = [
      { label: '意识状态', res: status, apply: (data) => { state.status = data; } },
      { label: '概览', res: overview, apply: (data) => { state.overview = data; } },
      { label: '远程通道', res: access, apply: (data) => { state.access = data; } },
    ];
    let authFailed = false;
    const failures: string[] = [];
    for (const slice of adminSlices) {
      if (slice.res.ok) {
        slice.apply(slice.res.data);
        continue;
      }
      if (slice.res.status === 401) authFailed = true;
      failures.push(`${slice.label}：${slice.res.error || `HTTP ${slice.res.status}`}`);
    }
    state.authFailed = authFailed;
    if (failures.length > 0) state.error = failures.join('；');
    emit();

    // 远程通道在准备中时单独加速轮询
    if (accessBusy(state.access)) {
      if (accessTimer === null) {
        accessTimer = window.setInterval(() => void refreshAccessOnly(), 3000);
      }
    } else if (accessTimer !== null) {
      window.clearInterval(accessTimer);
      accessTimer = null;
    }
  } catch (err) {
    // api() 可能 reject（缺 preload 桥 / IPC 通道断），不能让 void refreshAll() 变成未处理拒绝
    state.online = false;
    state.error = err instanceof Error ? err.message : String(err);
    if (accessTimer !== null) {
      window.clearInterval(accessTimer);
      accessTimer = null;
    }
    emit();
  }
}

async function refreshAccessOnly(): Promise<void> {
  try {
    const access = await api('/v1/admin/access');
    if (!access.ok) {
      // 加速轮询失败即终止：清掉 3 s 定时器，不对着死端点空转
      if (accessTimer !== null) {
        window.clearInterval(accessTimer);
        accessTimer = null;
      }
      if (access.status === 401) state.authFailed = true;
      state.error = `远程通道：${access.error || `HTTP ${access.status}`}`;
      emit();
      return;
    }
    state.access = access.data;
    emit();
    if (!accessBusy(state.access) && accessTimer !== null) {
      window.clearInterval(accessTimer);
      accessTimer = null;
    }
  } catch (err) {
    state.online = false;
    state.error = err instanceof Error ? err.message : String(err);
    if (accessTimer !== null) {
      window.clearInterval(accessTimer);
      accessTimer = null;
    }
    emit();
  }
}

export function startPolling(): void {
  if (timer !== null) return;
  void refreshAll();
  timer = window.setInterval(() => void refreshAll(), 15000);
}

export function stopPolling(): void {
  if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
  if (accessTimer !== null) {
    window.clearInterval(accessTimer);
    accessTimer = null;
  }
}
