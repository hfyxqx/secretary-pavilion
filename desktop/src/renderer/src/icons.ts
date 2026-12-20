/**
 * 手写内联 SVG：16px 线性导航图标 + 120×80 空态插画。
 * 零依赖、无外部 URL、无 emoji；全部为作者常量，不含任何插值或用户数据。
 * 只应通过 `el(tag, attrs, html)` 的 innerHTML 通道插入。
 */

export type IconName =
  | 'overview'
  | 'sessions'
  | 'memory'
  | 'devices'
  | 'skills'
  | 'model'
  | 'access'
  | 'identity'
  | 'kb'
  | 'htmlShelf'
  | 'recycle'
  | 'ops'
  | 'migrate'
  | 'settings';

const OVERVIEW =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<rect x="2.5" y="2.5" width="5" height="5" rx="1.2"/>' +
  '<rect x="8.5" y="2.5" width="5" height="5" rx="1.2"/>' +
  '<rect x="2.5" y="8.5" width="5" height="5" rx="1.2"/>' +
  '<rect x="8.5" y="8.5" width="5" height="5" rx="1.2"/>' +
  '</svg>';

const SESSIONS =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<path d="M2.5 6a2.5 2.5 0 0 1 2.5-2.5h6A2.5 2.5 0 0 1 13.5 6v3A2.5 2.5 0 0 1 11 11.5H6.5L3.5 14v-2.6A2.5 2.5 0 0 1 2.5 9z"/>' +
  '<line x1="5" y1="6.4" x2="11" y2="6.4"/>' +
  '<line x1="5" y1="8.9" x2="9" y2="8.9"/>' +
  '</svg>';

const MEMORY =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<path d="M8 2.6 13.6 5.2 8 7.8 2.4 5.2z"/>' +
  '<path d="M2.4 8.3 8 10.9 13.6 8.3"/>' +
  '<path d="M2.4 11.3 8 13.9 13.6 11.3"/>' +
  '</svg>';

const DEVICES =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<rect x="1.6" y="2.8" width="8.6" height="6.2" rx="1.1"/>' +
  '<line x1="5.9" y1="9" x2="5.9" y2="12.4"/>' +
  '<line x1="4" y1="12.4" x2="7.8" y2="12.4"/>' +
  '<rect x="11.2" y="5.4" width="3.6" height="7.8" rx="1"/>' +
  '<line x1="12.3" y1="11.3" x2="13.7" y2="11.3"/>' +
  '</svg>';

const SKILLS =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<rect x="2.4" y="3" width="3.1" height="9.4" rx="0.8"/>' +
  '<rect x="6.6" y="3" width="3.1" height="9.4" rx="0.8"/>' +
  '<path d="M10.8 4.1l2.4-.5 1.7 8.8-2.4.5z"/>' +
  '<line x1="2" y1="13.3" x2="14" y2="13.3"/>' +
  '</svg>';

const MODEL =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<rect x="4" y="4" width="8" height="8" rx="1.5"/>' +
  '<line x1="6.2" y1="1.8" x2="6.2" y2="4"/>' +
  '<line x1="9.8" y1="1.8" x2="9.8" y2="4"/>' +
  '<line x1="6.2" y1="12" x2="6.2" y2="14.2"/>' +
  '<line x1="9.8" y1="12" x2="9.8" y2="14.2"/>' +
  '<line x1="1.8" y1="8" x2="4" y2="8"/>' +
  '<line x1="12" y1="8" x2="14.2" y2="8"/>' +
  '</svg>';

const ACCESS =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<circle cx="8" cy="8" r="5.6"/>' +
  '<path d="M8 2.4c1.9 1.6 2.9 3.5 2.9 5.6S9.9 12 8 13.6C6.1 12 5.1 10.1 5.1 8S6.1 4 8 2.4z"/>' +
  '<line x1="2.4" y1="8" x2="13.6" y2="8"/>' +
  '</svg>';

const IDENTITY =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<circle cx="8" cy="5.5" r="2.7"/>' +
  '<path d="M2.9 13.8a5.1 5.1 0 0 1 10.2 0"/>' +
  '</svg>';

const KB =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<path d="M8 4.6C6.6 3.5 4.7 3.1 2.8 3.3v8.4c1.9-.2 3.8.2 5.2 1.3 1.4-1.1 3.3-1.5 5.2-1.3V3.3C11.3 3.1 9.4 3.5 8 4.6z"/>' +
  '<line x1="8" y1="4.6" x2="8" y2="13"/>' +
  '</svg>';

const HTML_SHELF =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<rect x="2.2" y="2.6" width="11.6" height="10.8" rx="1.4"/>' +
  '<path d="M5.2 6.2 8 10.4l2.8-4.2"/>' +
  '<path d="M8 10.4v2.2"/>' +
  '</svg>';

const RECYCLE =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<path d="M2.8 4.6h10.4"/>' +
  '<path d="M6.1 4.6V3.2c0-.4.3-.7.7-.7h2.4c.4 0 .7.3.7.7v1.4"/>' +
  '<path d="M4.1 4.6l.6 8.2c0 .6.5 1 1.1 1h4.4c.6 0 1.1-.4 1.1-1l.6-8.2"/>' +
  '<line x1="6.7" y1="7" x2="6.9" y2="11.4"/>' +
  '<line x1="9.3" y1="7" x2="9.1" y2="11.4"/>' +
  '</svg>';

const OPS =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<path d="M13.4 9.9A5.7 5.7 0 0 1 6.1 2.6a5.9 5.9 0 1 0 7.3 7.3z"/>' +
  '</svg>';

const MIGRATE =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<line x1="2.5" y1="5.5" x2="12.5" y2="5.5"/>' +
  '<polyline points="9.9,2.9 12.5,5.5 9.9,8.1"/>' +
  '<line x1="3.5" y1="10.5" x2="13.5" y2="10.5"/>' +
  '<polyline points="6.1,7.9 3.5,10.5 6.1,13.1"/>' +
  '</svg>';

const SETTINGS =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<circle cx="8" cy="8" r="2.3"/>' +
  '<line x1="12.4" y1="8" x2="14.2" y2="8"/>' +
  '<line x1="10.2" y1="4.2" x2="11.1" y2="2.6"/>' +
  '<line x1="5.8" y1="4.2" x2="4.9" y2="2.6"/>' +
  '<line x1="3.6" y1="8" x2="1.8" y2="8"/>' +
  '<line x1="5.8" y1="11.8" x2="4.9" y2="13.4"/>' +
  '<line x1="10.2" y1="11.8" x2="11.1" y2="13.4"/>' +
  '</svg>';

const ICONS: Record<IconName, string> = {
  overview: OVERVIEW,
  sessions: SESSIONS,
  memory: MEMORY,
  devices: DEVICES,
  skills: SKILLS,
  model: MODEL,
  access: ACCESS,
  identity: IDENTITY,
  kb: KB,
  htmlShelf: HTML_SHELF,
  recycle: RECYCLE,
  ops: OPS,
  migrate: MIGRATE,
  settings: SETTINGS,
};

/** 取一枚 16px 线性图标的 SVG 字符串（作者常量）。 */
export function icon(name: IconName): string {
  return ICONS[name];
}

export type ArtName = 'chat' | 'search';

const ART_CHAT =
  '<svg viewBox="0 0 120 80" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<path d="M22 16h34a10 10 0 0 1 10 10v14a10 10 0 0 1-10 10H42l-12 9v-9h-8a10 10 0 0 1-10-10V26a10 10 0 0 1 10-10z"/>' +
  '<line x1="22" y1="29" x2="48" y2="29"/>' +
  '<line x1="22" y1="38" x2="38" y2="38"/>' +
  '<path d="M66 40h28a8 8 0 0 1 8 8v10a8 8 0 0 1-8 8H84l-9 7v-7h-9a8 8 0 0 1-8-8V48a8 8 0 0 1 8-8z"/>' +
  '<line x1="74" y1="52" x2="88" y2="52"/>' +
  '</svg>';

const ART_SEARCH =
  '<svg viewBox="0 0 120 80" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<line x1="12" y1="22" x2="62" y2="22"/>' +
  '<line x1="12" y1="36" x2="54" y2="36"/>' +
  '<line x1="12" y1="50" x2="44" y2="50"/>' +
  '<circle cx="80" cy="36" r="15"/>' +
  '<line x1="91" y1="47" x2="105" y2="61"/>' +
  '</svg>';

const ARTS: Record<ArtName, string> = {
  chat: ART_CHAT,
  search: ART_SEARCH,
};

/** 取一幅 120×80 空态插画的 SVG 字符串（作者常量）。 */
export function illustration(name: ArtName): string {
  return ARTS[name];
}
