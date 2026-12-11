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
      request: (opts: { baseUrl: string; token?: string; path: string; method?: string; body?: unknown }) => Promise<ApiResult>;
      getLocalToken: () => Promise<string>;
      startStream: (opts: { id: string; baseUrl: string; token?: string; path: string; method?: string; body?: unknown }) => Promise<unknown>;
      stopStream: (id: string) => Promise<unknown>;
      onStreamEvent: (cb: (evt: any) => void) => () => void;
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

export async function api<T = any>(path: string, method = 'GET', body?: unknown): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
  const s = getSettings();
  if (!s.baseUrl) return { ok: false, status: 0, data: null, error: '请先在「连接」页填写代理地址' };
  const res = await window.secretaryPavilion.request({ baseUrl: s.baseUrl, token: s.token, path, method, body });
  if (res.error) return { ok: false, status: 0, data: null, error: res.error };
  const data = (res.json ?? null) as T | null;
  return {
    ok: res.ok,
    status: res.status,
    data,
    error: res.ok ? undefined : (data as any)?.error?.message || res.text || `HTTP ${res.status}`,
  };
}

let toastTimer: number | null = null;

export function toast(message: string, isError = false): void {
  let el = document.querySelector('.toast') as HTMLElement | null;
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.className = `toast show${isError ? ' error' : ''}`;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    if (el) el.className = 'toast';
  }, 2600);
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, html?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (html !== undefined) node.innerHTML = html;
  return node;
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

export function page(title: string, sub: string): HTMLElement {
  const wrap = el('div');
  wrap.appendChild(el('h2', {}, title));
  wrap.appendChild(el('p', { class: 'page-sub' }, sub));
  return wrap;
}

export const CORE_FILES = ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md'];
