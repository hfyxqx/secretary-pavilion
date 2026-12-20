import { el } from './shared.js';
import { subscribe, endsSummary, accessBusy, type ProxyState } from './state.js';
import type { PageKey } from './nav.js';

export interface TopbarOptions {
  onNavigate: (k: PageKey) => void;
}

interface Indicator {
  label: string;
  tone: 'ok' | 'warn' | 'err' | 'off';
  to: PageKey;
}

/**
 * 五个指示器的固定槽位顺序与 `indicators()` 的 push 顺序一一对应。
 * DOM 只在 mountTopbar 里建一次，paint 只改 className / textContent。
 */
const INDICATOR_TARGETS: readonly PageKey[] = ['overview', 'model', 'devices', 'access', 'ops'];

/**
 * 首次刷新完成前（`state.health === null`）的中性占位：
 * 此时还没有任何一次 refreshAll() 成功，不能断言「代理已停止 / 模型未配置」。
 */
const CONNECTING_LABELS: readonly string[] = [
  '代理 · 正在连接…',
  '模型 · 正在连接…',
  'Agent · 正在连接…',
  '远程 · 正在连接…',
  '夜间回路 · 正在连接…',
];

function indicators(s: ProxyState): Indicator[] {
  const out: Indicator[] = [];

  out.push({
    label: s.online ? `代理 · 运行中` : '代理 · 已停止',
    tone: s.online ? 'ok' : 'err',
    to: 'overview',
  });

  const model = s.overview?.config?.upstream?.model || '';
  const test = s.lastLlmTest;
  out.push({
    label: !model ? '模型 · 未配置' : test ? (test.ok ? `模型 · ${model}` : '模型 · 上次检测失败') : `模型 · ${model}`,
    tone: !model ? 'err' : test && !test.ok ? 'err' : 'ok',
    to: 'model',
  });

  const ends = endsSummary(s);
  out.push({
    label: `Agent ${ends.online}/${ends.total}`,
    tone: ends.total === 0 ? 'off' : ends.online === ends.total ? 'ok' : 'warn',
    to: 'devices',
  });

  const ts = s.access?.tailscale || {};
  const cf = s.access?.cloudflared || {};
  const remoteLabel =
    ts.state === 'ready' ? '远程 · Tailscale 已就绪' : cf.state === 'running' ? '远程 · Cloudflare 已开启' : '远程 · 未开启';
  out.push({
    label: remoteLabel,
    tone: ts.state === 'ready' || cf.state === 'running' ? 'ok' : accessBusy(s.access) ? 'warn' : 'off',
    to: 'access',
  });

  const sched = s.status || {};
  const enabled = sched.enabled !== false;
  const runs = sched.lastRuns || {};
  const today = localDateStr();
  const due = ['events', 'tidy', 'knowledge', 'dream', 'health'];
  if (new Date().getDay() === 0) due.push('profile');
  const lastBackupDate = typeof runs.backup?.date === 'string' ? runs.backup.date : '';
  if (!lastBackupDate || daysBetweenLocalDates(lastBackupDate, today) >= 3) due.push('backup');
  const doneToday = due.filter((k) => runs[k]?.date === today).length;
  out.push({
    label: !enabled
      ? '夜间回路 · 未启用'
      : doneToday === 0
        ? `夜间回路 · 今晚待跑 ${due.length} 项`
        : `夜间回路 · 今日 ${doneToday}/${due.length}`,
    tone: !enabled ? 'off' : doneToday === 0 ? 'off' : doneToday >= due.length ? 'ok' : 'warn',
    to: 'ops',
  });

  return out;
}

function localDateStr(d = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function daysBetweenLocalDates(from: string, to: string): number {
  const parse = (s: string): number => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : 0;
  };
  const a = parse(from);
  const b = parse(to);
  if (!a || !b) return 0;
  return Math.max(0, Math.round((b - a) / 86400000));
}

/** 还没有任何一次成功刷新时返回的占位组：中性 tone + 中性文案，to 目标保持不变。 */
function connectingIndicators(): Indicator[] {
  return INDICATOR_TARGETS.map<Indicator>((to, i) => ({
    label: CONNECTING_LABELS[i] ?? '正在连接…',
    tone: 'off',
    to,
  }));
}

export function mountTopbar(host: HTMLElement, opts: TopbarOptions): () => void {
  // —— DOM 只建一次 ——
  // 每次 emit 都 replaceChildren() 会把键盘焦点打回 <body>，也会吞掉跨重绘的点击；
  // 所以节点建一次，之后只做增量更新。
  const indNodes: Array<{ btn: HTMLButtonElement; label: HTMLSpanElement }> = [];
  // 点击时读「当前」目标：始终与本轮 indicators() 的第 i 项保持一致。
  let targets: PageKey[] = [...INDICATOR_TARGETS];

  const nodes: HTMLElement[] = [];
  for (let i = 0; i < INDICATOR_TARGETS.length; i += 1) {
    const btn = el('button', { class: 'topbar-ind off', type: 'button' });
    btn.title = CONNECTING_LABELS[i] ?? '正在连接…';
    btn.appendChild(el('span', { class: 'led' }));
    const label = el('span', { class: 'topbar-ind-label' });
    label.textContent = CONNECTING_LABELS[i] ?? '正在连接…';
    btn.appendChild(label);
    btn.addEventListener('click', () => opts.onNavigate(targets[i]));
    indNodes.push({ btn, label });
    nodes.push(btn);
  }

  host.replaceChildren(...nodes);

  const paint = (s: ProxyState): void => {
    const pending = s.health === null;

    // 侧栏底部的连接状态与顶栏同源
    const conn = document.getElementById('conn-state');
    if (conn) conn.textContent = pending ? '正在连接…' : s.online ? '代理运行中' : '未连接';

    const inds = pending ? connectingIndicators() : indicators(s);
    targets = inds.map((ind) => ind.to);
    for (let i = 0; i < indNodes.length; i += 1) {
      const ind = inds[i];
      if (!ind) continue;
      const node = indNodes[i];
      node.btn.className = `topbar-ind ${ind.tone}`;
      node.btn.title = ind.label;
      node.label.textContent = ind.label;
    }
  };

  const off = subscribe(paint);
  return off;
}
