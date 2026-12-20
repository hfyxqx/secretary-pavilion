import { clipText, el, esc, getSettings, saveSettings } from './shared.js';
import { button } from './ui.js';

export type ErrorKind = 'offline' | 'auth' | 'client' | 'server' | 'network';

/** 透传服务端原始信息时的字数上限：整页 HTML 错误页（502/504）不能撑满屏幕。 */
const MAX_RAW = 120;

const NEXT_NETWORK = '确认代理地址填对了、并且它正在运行，然后重试。';
const NEXT_SERVER = '稍等一会儿再重试。';
const NEXT_CLIENT = '检查一下设置再试。';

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
    return { kind: 'network', text: raw ? sentence(clipText(raw, MAX_RAW), NEXT_NETWORK) : '连不上代理。确认它正在运行后重试。' };
  }
  if (r.status === 401 || r.status === 403) {
    return { kind: 'auth', text: '访问口令不对。去「设置」页改正口令（或到「远程访问」页生成一口令），保存后重连。' };
  }
  if (r.status >= 500) {
    return { kind: 'server', text: sentence(raw ? `代理那边出错了：${clipText(raw, MAX_RAW)}` : `代理那边出错了（${r.status}）。`, NEXT_SERVER) };
  }
  return { kind: 'client', text: sentence(raw ? `请求没成功：${clipText(raw, MAX_RAW)}` : `请求没成功（${r.status}）。`, NEXT_CLIENT) };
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
  wrap.appendChild(
    el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' }, '如果端口被其他程序占用，代理会启动失败；可打开日志目录查看 logs/proxy.log。'),
  );
  const row = el('div', { class: 'row', style: 'margin-top:10px;justify-content:center' });
  const btn = button('重试', 'primary', retry);
  row.appendChild(btn);
  let logsDir = '';
  try {
    const cfgFile = String(window.secretaryPavilion?.getLocalConfig?.()?.configFile || '');
    if (cfgFile) {
      const sep = cfgFile.includes('\\') ? '\\' : '/';
      const parts = cfgFile.split(/[\\/]/);
      parts.pop();
      if (parts[parts.length - 1] === 'server') parts.pop();
      logsDir = `${parts.join(sep)}${sep}logs`;
    }
  } catch {
    logsDir = '';
  }
  const hint = el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px;max-width:420px;text-align:center' });
  if (logsDir) {
    const logBtn = button('打开日志目录', 'ghost', async () => {
      let ok = false;
      try {
        ok = (await window.secretaryPavilion.openPath(logsDir)) === true;
      } catch {
        ok = false;
      }
      if (!ok) {
        try {
          await navigator.clipboard.writeText(logsDir);
          hint.textContent = `没能打开目录，日志目录路径已复制：${logsDir}`;
        } catch {
          hint.textContent = `日志目录：${logsDir}`;
        }
      }
    });
    row.appendChild(logBtn);
  }
  wrap.appendChild(row);
  wrap.appendChild(hint);
  host.replaceChildren(wrap);
}

export function renderNeedToken(host: HTMLElement, onSubmit: (token: string) => void): void {
  const wrap = el('div', { class: 'boot-screen' });
  wrap.appendChild(el('div', { class: 'title' }, '需要访问口令'));
  wrap.appendChild(
    el(
      'div',
      { style: 'max-width:520px;line-height:1.7' },
      '本机窗口通常会自动读取口令。没读到的话：在这台电脑上打开 server/config.json，复制 authToken 里那串粘贴到这里（能打开管理台时也可在「远程访问 → 管理口令」查看）。',
    ),
  );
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
