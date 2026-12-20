import { el, esc } from './shared.js';
import { icon, type IconName } from './icons.js';
import { renderOverview } from './views/overview.js';
import { renderSessions } from './views/sessions.js';
import { renderMemory } from './views/memory.js';
import { renderDevices } from './views/devices.js';
import { renderSkills } from './views/skills.js';
import { renderModel } from './views/model.js';
import { renderIdentity } from './views/identity.js';
import { renderSettings } from './views/settings.js';
import { renderKb } from './views/kb.js';
import { renderHtmlShelf } from './views/htmlShelf.js';
import { renderRecycleBin } from './views/recycleBin.js';
import { renderOps } from './views/ops.js';
import { renderMigrate } from './views/migrate.js';
import { renderAccessPage2 } from './views/access.js';

export type PageKey =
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

export interface PageOpts {
  file?: string;
  sessionId?: string;
}

export interface PageDef {
  key: PageKey;
  label: string;
  title: string;
  sub: string;
  render: (host: HTMLElement, opts?: PageOpts) => Promise<void>;
}

export const GROUPS: Array<{ key: 'daily' | 'connect' | 'maintain'; label: string; pages: PageKey[] }> = [
  { key: 'daily', label: '日常', pages: ['overview', 'sessions', 'memory', 'htmlShelf'] },
  { key: 'connect', label: '接入', pages: ['devices', 'skills', 'model', 'access'] },
  { key: 'maintain', label: '维护', pages: ['identity', 'kb', 'ops', 'migrate', 'recycle', 'settings'] },
];

export const PAGES: PageDef[] = [
  { key: 'overview', label: '概览', title: '概览', sub: '现在好不好，有没有要你处理的事', render: renderOverview },
  { key: 'sessions', label: '对话', title: '对话', sub: '代理替你存下的完整对话，能查、能归档、能恢复', render: renderSessions },
  { key: 'memory', label: '它记得什么', title: '它记得什么', sub: '找东西、看每日记忆、手动记一条', render: renderMemory },
  { key: 'devices', label: 'Agent 与工具', title: 'Agent 与工具', sub: '有哪些 agent 在线、每个伸过来哪些工具、怎么再接一个', render: renderDevices },
  { key: 'skills', label: 'Skill 书架', title: 'Skill 书架', sub: '收着你想留下的技能，也能传给接入的 agent 软件', render: renderSkills },
  { key: 'model', label: '模型', title: '模型', sub: '它用哪个模型、连不连得上', render: renderModel },
  { key: 'access', label: '远程访问', title: '远程访问', sub: '出门在外也能连上代理', render: renderAccessPage2 },
  { key: 'identity', label: '核心文档', title: '核心文档', sub: '人格、做事准则、用户画像、软件提示词与整理日志，以及它对外说的话', render: renderIdentity },
  { key: 'kb', label: '知识库', title: '知识库', sub: '人类可读的那一层', render: renderKb },
  { key: 'htmlShelf', label: 'HTML 书架', title: 'HTML 书架', sub: '伴学攒下的 HTML 学习页面', render: renderHtmlShelf },
  { key: 'ops', label: '夜间回路与健康', title: '夜间回路与健康', sub: '昨晚跑了什么、跑得怎么样、现在手动跑一次', render: renderOps },
  { key: 'migrate', label: '迁移', title: '迁移', sub: '把别的助手的人格记忆搬进来', render: renderMigrate },
  { key: 'recycle', label: '回收站', title: '回收站', sub: '管理删除留下的备份，可还原、彻底删除或设置自动清除', render: renderRecycleBin },
  { key: 'settings', label: '设置', title: '设置', sub: '管理端怎么连代理、外观、危险操作', render: renderSettings },
];

export function pageByKey(key: PageKey): PageDef {
  const found = PAGES.find((p) => p.key === key);
  if (!found) throw new Error(`未知页面: ${key}`);
  return found;
}

/** 运行时守卫：跨页跳转事件里的 `page` 是普通 string，先验明正身再交给外壳。 */
export function isPageKey(k: unknown): k is PageKey {
  return PAGES.some((p) => p.key === k);
}

/** 页面 → 图标名。本地映射，不进 `PageDef` 契约，PAGES 数据保持纯数据。 */
const NAV_ICONS: Record<PageKey, IconName> = {
  overview: 'overview',
  sessions: 'sessions',
  memory: 'memory',
  devices: 'devices',
  skills: 'skills',
  model: 'model',
  access: 'access',
  identity: 'identity',
  kb: 'kb',
  htmlShelf: 'htmlShelf',
  recycle: 'recycle',
  ops: 'ops',
  migrate: 'migrate',
  settings: 'settings',
};

interface GliderPos {
  top: number;
  height: number;
}

/** 上一次高亮条的位置与高亮项：侧栏每次重绘后从这里滑到新位置。 */
let lastGlider: GliderPos | null = null;
let lastActive: PageKey | null = null;
let gliderRaf = 0;

function animateGlider(
  glider: HTMLElement,
  from: GliderPos,
  to: GliderPos,
  durationMs: number,
): void {
  if (gliderRaf) window.cancelAnimationFrame(gliderRaf);
  const D = to.top - from.top;
  const farMove = Math.abs(D) >= 100;
  const overshoot = D === 0 ? 0 : Math.sign(D) * Math.min(Math.abs(D) * 0.11, 18);
  const start = performance.now();
  const apply = (top: number, height: number): void => {
    glider.style.top = `${top}px`;
    glider.style.height = `${height}px`;
  };
  const step = (now: number): void => {
    if (!glider.isConnected) {
      gliderRaf = 0;
      return;
    }
    const t = Math.min(1, (now - start) / durationMs);
    let moved: number;
    if (t <= 0.42) {
      const u = t / 0.42;
      moved = D * 0.6 * u * u;
    } else if (t <= 0.72) {
      const v = (t - 0.42) / 0.3;
      const rest = D + overshoot - D * 0.6;
      moved = D * 0.6 + rest * (1 - (1 - v) * (1 - v));
    } else {
      const v = (t - 0.72) / 0.28;
      if (farMove) {
        // 远距离：惯性摆动两次，幅度逐次衰减
        const wave = Math.pow(1 - v, 1.6) * Math.cos(v * Math.PI * 2.5);
        moved = D + overshoot * wave;
      } else {
        const settle = v * v * (3 - 2 * v);
        moved = D + overshoot * (1 - settle);
      }
    }
    const hs = t * t * (3 - 2 * t);
    apply(from.top + moved, from.height + (to.height - from.height) * hs);
    if (t < 1) gliderRaf = window.requestAnimationFrame(step);
    else gliderRaf = 0;
  };
  gliderRaf = window.requestAnimationFrame(step);
}

export function renderNav(host: HTMLElement, current: PageKey, onSelect: (k: PageKey, origin?: { x: number; y: number }) => void): void {
  const prev = lastGlider;
  const changed = lastActive !== null && lastActive !== current;
  host.replaceChildren();
  let activeBtn: HTMLButtonElement | null = null;
  for (const group of GROUPS) {
    host.appendChild(el('div', { class: 'nav-group-label' }, esc(group.label)));
    for (const key of group.pages) {
      const def = pageByKey(key);
      const btn = el('button', { 'data-view': key, type: 'button' });
      btn.appendChild(el('span', { class: 'ico' }, icon(NAV_ICONS[key])));
      btn.appendChild(el('span', { class: 'nav-label' }, esc(def.label)));
      if (key === current) {
        btn.classList.add('active');
        if (changed) btn.classList.add('nav-arrived');
        btn.setAttribute('aria-current', 'page');
        activeBtn = btn;
      }
      btn.addEventListener('click', () => {
        const rect = btn.getBoundingClientRect();
        onSelect(key, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
      });
      host.appendChild(btn);
    }
  }
  if (!activeBtn) {
    lastGlider = null;
    lastActive = current;
    return;
  }
  const targetTop = activeBtn.offsetTop;
  const targetH = activeBtn.offsetHeight;
  // 侧栏在引导模式下隐藏时量不到高度：不记位置，等真正显示时再落位
  if (!targetH) {
    lastGlider = null;
    lastActive = current;
    return;
  }
  const glider = el('span', { class: 'nav-glider', 'aria-hidden': 'true' });
  host.appendChild(glider);
  const place = (top: number, height: number): void => {
    glider.style.top = `${top}px`;
    glider.style.height = `${height}px`;
  };
  if (prev && changed && prev.height > 0) {
    place(prev.top, prev.height);
    animateGlider(glider, prev, { top: targetTop, height: targetH }, 500);
  } else {
    place(targetTop, targetH);
  }
  lastGlider = { top: targetTop, height: targetH };
  lastActive = current;
}
