import { el, esc, getSettings, saveSettings } from './shared.js';
import { button } from './ui.js';

export type ErrorKind = 'offline' | 'auth' | 'client' | 'server' | 'network';

/** 透传服务端原始信息时的字数上限：整页 HTML 错误页（502/504）不能撑满屏幕。 */
const MAX_RAW = 120;

const NEXT_NETWORK = '确认代理地址填对了、并且它正在运行，然后重试。';
const NEXT_SERVER = '稍等一会儿再重试。';
const NEXT_CLIENT = '检查一下设置再试。';

/** 截断过长的原始信息，截断时补「…」。 */
function clampRaw(raw: string): string {
  return raw.length > MAX_RAW ? `${raw.slice(0, MAX_RAW)}…` : raw;
}

/** 把「已发生的事 + 下一步」拼成一句完整的大白话，句末缺标点时补一个。 */
function sentence(body: string, next: string): string {
  return /[。！？.!?…]$/.test(body) ? `${body}${next}` : `${body}。${next}`;
}

/**
 * 错误分级 + 完整用户文案。`text` 已经是可以直接上屏的整句话（包含下一步），
 * 调用方不要再加任何前缀。
 */
export function describeError(r: { ok: boolean; status: number; error?: string }): { kind: ErrorKind; text: string } {
  const raw = (r.error || '').trim();
  if (r.status === 0) {
    return { kind: 'network', text: raw ? sentence(clampRaw(raw), NEXT_NETWORK) : '连不上代理。确认它正在运行后重试。' };
  }
  if (r.status === 401 || r.status === 403) {
    return { kind: 'auth', text: '访问口令不对。去「设置」页改正口令（或到「远程访问」页生成一口令），保存后重连。' };
  }
  if (r.status >= 500) {
    return { kind: 'server', text: sentence(raw ? `代理那边出错了：${clampRaw(raw)}` : `代理那边出错了（${r.status}）。`, NEXT_SERVER) };
  }
  return { kind: 'client', text: sentence(raw ? `请求没成功：${clampRaw(raw)}` : `请求没成功（${r.status}）。`, NEXT_CLIENT) };
}

export function errorState(r: { ok: boolean; status: number; error?: string }, retry?: () => void): HTMLElement {
  const { text } = describeError(r);
  const box = el('div', { class: 'state error' });
  box.appendChild(el('div', {}, esc(text)));
  if (retry) {
    const btn = button('重试', 'ghost', retry);
    btn.classList.add('act');
    box.appendChild(btn);
  }
  return box;
}

export function renderProxyDown(host: HTMLElement, retry: () => void): void {
  const wrap = el('div', { class: 'boot-screen' });
  wrap.appendChild(el('div', { class: 'title' }, '代理还没有启动'));
  wrap.appendChild(el('div', {}, '双击桌面上的「秘书阁」图标（或运行 start-all.bat）启动本地服务，然后点重试。'));
  const btn = button('重试', 'primary', retry);
  btn.style.marginTop = '10px';
  wrap.appendChild(btn);
  host.replaceChildren(wrap);
}

export function renderNeedToken(host: HTMLElement, onSubmit: (token: string) => void): void {
  const wrap = el('div', { class: 'boot-screen' });
  wrap.appendChild(el('div', { class: 'title' }, '需要访问口令'));
  wrap.appendChild(el('div', {}, '本机窗口通常会自动读取口令；没自动进入时，把「远程访问」里生成的口令粘贴到这里。'));
  const input = el('input', { type: 'password', placeholder: '粘贴访问口令', style: 'max-width:320px;text-align:center' });
  input.value = getSettings().token || '';
  wrap.appendChild(input);
  const btn = button('连接', 'primary', () => {
    saveSettings({ token: input.value.trim() });
    onSubmit(input.value.trim());
  });
  btn.style.marginTop = '6px';
  wrap.appendChild(btn);
  input.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') btn.click();
  });
  host.replaceChildren(wrap);
}
