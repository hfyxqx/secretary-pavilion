/**
 * 主题（明暗 + 主题色）：只影响管理端自己，和设置页的密度/字号共用同一个 localStorage 键。
 * 叶子模块，不引任何项目内模块——main.ts 在 import 里带它一次，赶在第一帧之前上色。
 */

export type ThemeMode = 'light' | 'dark' | 'system';
export type AccentKey = 'blue' | 'ink' | 'violet';

const KEY = 'secretary-pavilion.ui';

function read(): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// 合并写：设置页的 density / fontSize 存在同一个键下，不能整块覆盖掉。
function write(patch: Record<string, unknown>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...read(), ...patch }));
  } catch {
    /* 存不下就算了 */
  }
}

const mq = window.matchMedia('(prefers-color-scheme: dark)');

function applyTheme(): void {
  const mode = (read().theme as ThemeMode | undefined) ?? 'system';
  const dark = mode === 'dark' || (mode === 'system' && mq.matches);
  const resolved: 'light' | 'dark' = dark ? 'dark' : 'light';
  document.documentElement.dataset.theme = resolved;
  // 原生窗口（底色 + caption 按钮）归主进程管，这里只上报解析结果；
  // 没有桥（如纯浏览器调试）也不能让上色失败，所以可选链 + try/catch 双保险。
  try {
    window.secretaryPavilion?.setNativeTheme?.(resolved);
  } catch {
    /* 桥不在就算了，页面主题已经生效 */
  }
}

export function getTheme(): ThemeMode {
  return ((read().theme as ThemeMode | undefined) ?? 'system');
}

export function setTheme(mode: ThemeMode): void {
  write({ theme: mode });
  applyTheme();
}

export function getAccent(): AccentKey {
  return ((read().accent as AccentKey | undefined) ?? 'blue');
}

export function setAccent(accent: AccentKey): void {
  write({ accent });
  document.documentElement.dataset.accent = accent;
}

export function initTheme(): void {
  applyTheme();
  document.documentElement.dataset.accent = getAccent();
  mq.addEventListener('change', applyTheme);
}

initTheme();
