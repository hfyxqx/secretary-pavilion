export interface ProxySettings {
  baseUrl: string;
  token: string;
}

interface ApiResult {
  ok: boolean;
  status: number;
  json?: any;
  text?: string;
  error?: string;
}

declare global {
  interface Window {
    secretaryPavilion: {
      request: (opts: { baseUrl: string; token?: string; path: string; method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number }) => Promise<ApiResult>;
      getLocalToken: () => Promise<string>;
      appVersion?: () => Promise<string>;
      startStream: (opts: { id: string; baseUrl: string; token?: string; path: string; method?: string; body?: unknown; headers?: Record<string, string> }) => Promise<unknown>;
      stopStream: (id: string) => Promise<unknown>;
      onStreamEvent: (cb: (evt: any) => void) => () => void;
      setNativeTheme?: (theme: 'light' | 'dark') => void;
    };
  }
}

const SETTINGS_KEY = 'secretary-pavilion.settings';
// 旧键迁移链（字面量保留，勿改）
const LEGACY_SETTINGS_KEYS = ['intelligent-proxy.settings', 'xiaomo.settings'];

export function getSettings(): ProxySettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return JSON.parse(raw) as ProxySettings;
    for (const key of LEGACY_SETTINGS_KEYS) {
      const legacy = localStorage.getItem(key);
      if (legacy) {
        localStorage.setItem(SETTINGS_KEY, legacy);
        return JSON.parse(legacy) as ProxySettings;
      }
    }
    return { baseUrl: 'http://127.0.0.1:18787', token: '' };
  } catch {
    return { baseUrl: 'http://127.0.0.1:18787', token: '' };
  }
}

export function saveSettings(next: Partial<ProxySettings>): ProxySettings {
  const merged = { ...getSettings(), ...next };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
  updateConnState();
  return merged;
}

export function updateConnState(): void {
  const el = document.getElementById('conn-state');
  if (!el) return;
  const s = getSettings();
  el.textContent = s.baseUrl ? `代理: ${s.baseUrl}` : '未配置代理地址';
}

export async function api<T = any>(
  path: string,
  method = 'GET',
  body?: unknown,
  opts?: { timeoutMs?: number },
): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
  const s = getSettings();
  if (!s.baseUrl) return { ok: false, status: 0, data: null, error: '请先在「连接」页填写代理地址' };
  const res = await window.secretaryPavilion.request({
    baseUrl: s.baseUrl,
    token: s.token,
    path,
    method,
    body,
    ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  });
  if (res.error) return { ok: false, status: 0, data: null, error: res.error };
  const data = (res.json ?? null) as T | null;
  return {
    ok: res.ok,
    status: res.status,
    data,
    error: res.ok ? undefined : (data as any)?.error?.message || res.text || `HTTP ${res.status}`,
  };
}

/** 若干管理接口 HTTP 200 但 body `{ ok:false }` 也是失败（服务端契约）。 */
export function isOkBody(res: { ok: boolean; data: unknown }): boolean {
  return res.ok && !(res.data && typeof res.data === 'object' && (res.data as { ok?: unknown }).ok === false);
}

/** 失败文案：优先服务端 `error`（字符串或 `{ message }`），退回本地 error / HTTP 状态。 */
export function responseError(res: { data?: unknown; error?: string; status?: number }): string {
  const data = res.data as { error?: unknown } | null | undefined;
  const err = data?.error;
  if (typeof err === 'string' && err) return err;
  if (err && typeof err === 'object') {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string' && msg) return msg;
  }
  if (res.error) return res.error;
  return `请求没成功（HTTP ${res.status ?? 0}）`;
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, html?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (html !== undefined) node.innerHTML = html;
  return node;
}

export function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function clipOneLine(text: unknown, max: number): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export function fmtBytes(bytes?: number): string {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

export function fmtTime(ts?: number): string {
  if (!ts) return '-';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function esc(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const CORE_FILES = ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md', 'tools.md'];
