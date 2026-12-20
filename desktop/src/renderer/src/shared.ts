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
      getLocalConfig?: () => { baseUrl?: string; token?: string; port?: number; configFile?: string; dataDir?: string };
      appVersion?: () => Promise<string>;
      startStream: (opts: { id: string; baseUrl: string; token?: string; path: string; method?: string; body?: unknown; headers?: Record<string, string> }) => Promise<unknown>;
      stopStream: (id: string) => Promise<unknown>;
      openPath: (dir: string) => Promise<boolean>;
      download: (opts: { baseUrl: string; token?: string; path: string }) => Promise<{ ok: boolean; status?: number; filename?: string; data?: Uint8Array; error?: string }>;
      exportSave?: (opts: { baseUrl: string; token?: string; path: string; body?: unknown; suggestedName?: string }) => Promise<{ ok: boolean; canceled?: boolean; filePath?: string; bytes?: number; error?: string }>;
      onStreamEvent: (cb: (evt: any) => void) => () => void;
      setNativeTheme?: (theme: 'light' | 'dark') => void;
    };
  }
}

const SETTINGS_KEY = 'secretary-pavilion.settings';
// 旧键迁移链（字面量保留，勿改）
const LEGACY_SETTINGS_KEYS = ['intelligent-proxy.settings', 'xiaomo.settings'];

/** 默认连接信息来自主进程按实际安装位置 / 配置解析出的本机代理地址与口令。 */
function defaultSettings(): ProxySettings {
  try {
    const local = window.secretaryPavilion?.getLocalConfig?.();
    if (local && typeof local.baseUrl === 'string' && local.baseUrl) {
      return { baseUrl: local.baseUrl, token: typeof local.token === 'string' ? local.token : '' };
    }
  } catch {
    // 预加载桥缺失时退回默认端口
  }
  return { baseUrl: 'http://127.0.0.1:18787', token: '' };
}

function normalizeSettings(raw: unknown, fallback: ProxySettings): ProxySettings {
  const parsed = raw && typeof raw === 'object' ? (raw as Partial<ProxySettings>) : null;
  if (!parsed) return fallback;
  return {
    baseUrl: typeof parsed.baseUrl === 'string' && parsed.baseUrl ? parsed.baseUrl : fallback.baseUrl,
    token: typeof parsed.token === 'string' ? parsed.token : fallback.token,
  };
}

export function getSettings(): ProxySettings {
  const fallback = defaultSettings();
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return normalizeSettings(JSON.parse(raw), fallback);
    for (const key of LEGACY_SETTINGS_KEYS) {
      const legacy = localStorage.getItem(key);
      if (legacy) {
        localStorage.setItem(SETTINGS_KEY, legacy);
        return normalizeSettings(JSON.parse(legacy), fallback);
      }
    }
    return fallback;
  } catch {
    return fallback;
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

/** 交给主进程用系统默认软件打开本地目录或文档（只允许数据/仓库目录内的目录与文档类型）。 */
export async function openLocalPath(target: string): Promise<boolean> {
  try {
    if (typeof window.secretaryPavilion?.openPath !== 'function') return false;
    return (await window.secretaryPavilion.openPath(target)) === true;
  } catch {
    return false;
  }
}

/** 书架批量导出：弹系统「另存为」选地址，由主进程请求代理的 zip 并写入。 */
export async function exportShelfZip(opts: {
  path: string;
  body: unknown;
  suggestedName: string;
}): Promise<{ ok: boolean; canceled?: boolean; filePath?: string; error?: string }> {
  const s = getSettings();
  if (typeof window.secretaryPavilion?.exportSave !== 'function') {
    return { ok: false, error: '当前环境不支持另存为导出' };
  }
  try {
    return await window.secretaryPavilion.exportSave({
      baseUrl: s.baseUrl,
      token: s.token,
      path: opts.path,
      body: opts.body,
      suggestedName: opts.suggestedName,
    });
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e) };
  }
}

export function exportZipName(prefix: string): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${prefix}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.zip`;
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

