import { el, esc, fmtTime } from '../shared.js';
import { badge, button, card, emptyState, kvList, note, pageHeader, skeleton, statusBox, tile } from '../ui.js';
import { subscribe, type ProxyState } from '../state.js';

/**
 * 概览页（基础版，M2）。
 * 只读 `state.ts` 的快照并订阅顶栏轮询；本页不自己发请求、不自己轮询。
 * 跨页跳转一律走 `secretary-pavilion:navigate` 事件，不 import 其它页面模块。
 */

/** 本页会跳的页面 */
type JumpPage = 'sessions' | 'devices' | 'model' | 'access' | 'kb' | 'ops' | 'settings';

function go(page: JumpPage, sessionId?: string): void {
  window.dispatchEvent(
    new CustomEvent('secretary-pavilion:navigate', {
      detail: sessionId ? { page, sessionId } : { page },
    }),
  );
}

/** 夜间任务的展示顺序与中文名（键与 `status.lastRuns` 一致） */
const TASKS: Array<{ key: string; label: string }> = [
  { key: 'events', label: '事件消费' },
  { key: 'tidy', label: '会话整理' },
  { key: 'knowledge', label: '知识库维护' },
  { key: 'dream', label: '梦境整理' },
  { key: 'health', label: '健康巡检' },
  { key: 'profile', label: '画像回顾' },
  { key: 'backup', label: '备份' },
];

function taskLabel(key: string): string {
  return TASKS.find((t) => t.key === key)?.label || key;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 已连续运行：不到一小时用分钟，超过一小时用小时 */
function uptimeText(seconds: number): string {
  const minutes = Math.floor(Math.max(0, Number(seconds) || 0) / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
}

/** 已连续运行的秒数：概览优先，读不到退回健康检查 */
function uptimeSeconds(s: ProxyState): number {
  return Number(s.overview?.uptime ?? s.health?.uptime ?? 0);
}

/**
 * 一份数据都没有，而且不是「还没读到」而是「读不到」：
 * 要么代理连不上，要么代理明确报了错。
 * 这种时候不能再画「正在读取…」——它永远读不到，用户只会一直盯着骨架屏。
 *
 * 但「一次刷新都还没完成」必须算等待、不算失败。`state.health` 在第一次
 * `/v1/health` 刷新成功之前一直是 null，之后再也不会被清回 null（后来失败
 * 只把 `online` 置 false，`health` 原样留着）。页面加载后的第一帧，`online`
 * 还是 false、`overview` 还是 null，若照旧判成「读不到」，每次启动都会闪一下
 * 「现在连不上代理」——而 `boot()` 刚刚才证明 `/v1/health` 是通的。
 * 顶栏用的是同一个判据（`state.health === null` → 「正在连接…」），本页与它对齐。
 */
function readFailed(s: ProxyState): boolean {
  // 还没有任何一次刷新完成：等，不算失败
  if (s.health === null) return false;
  return !s.overview && (!s.online || !!s.error);
}

/** 在线设备数：优先跟顶栏一样读 health.ends，读不到再退回 overview.ends */
function deviceCount(s: ProxyState): { online: number; total: number } {
  const ends = (s.health?.ends || s.overview?.ends || {}) as Record<string, { online?: boolean } | null>;
  const all = Object.values(ends);
  return { online: all.filter((e) => e?.online).length, total: all.length };
}

// ---------- 左栏：最近的对话 ----------

function sessionRow(raw: unknown): HTMLElement {
  const item = (raw || {}) as { id?: unknown; lastUser?: unknown; messageCount?: unknown; updatedAt?: number; ends?: unknown };
  const id = String(item.id ?? '');
  const title = String(item.lastUser ?? '').trim() || '（这条对话里还没有你的发言）';
  const count = Number(item.messageCount) || 0;
  const ends: string[] = Array.isArray(item.ends) ? item.ends.map((x: unknown) => String(x)) : [];

  const row = el('button', {
    class: 'list-item',
    style: 'width:100%;text-align:left;font-size:var(--fs-13);color:var(--text)',
  });
  row.appendChild(
    el(
      'div',
      { style: 'line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden' },
      esc(title),
    ),
  );
  const meta = el('div', {
    class: 'muted',
    style: 'font-size:var(--fs-12);margin-top:4px;display:flex;flex-wrap:wrap;gap:6px;align-items:center',
  });
  meta.appendChild(el('span', {}, esc(`${fmtTime(item.updatedAt)} · ${count} 条`)));
  for (const end of ends.slice(0, 3)) meta.appendChild(badge(end));
  if (ends.length > 3) meta.appendChild(badge(`+${ends.length - 3}`));
  row.appendChild(meta);
  row.addEventListener('click', () => go('sessions', id));
  return row;
}

/** 一条会话在页面上露出来的全部内容（含点击目标 id），用来判断「画出来变没变」 */
function sessionKey(raw: unknown): unknown[] {
  const item = (raw || {}) as { id?: unknown; lastUser?: unknown; messageCount?: unknown; updatedAt?: number; ends?: unknown };
  const ends: string[] = Array.isArray(item.ends) ? item.ends.map((x: unknown) => String(x)) : [];
  return [
    String(item.id ?? ''),
    String(item.lastUser ?? '').trim(),
    Number(item.messageCount) || 0,
    fmtTime(item.updatedAt),
    ends.slice(0, 3),
    ends.length,
  ];
}

/** 左栏画出来的样子：只取前 5 条 */
function sessionsKey(s: ProxyState): unknown[][] {
  const all: unknown[] = Array.isArray(s.overview?.recentSessions) ? s.overview.recentSessions : [];
  return all.slice(0, 5).map(sessionKey);
}

function sessionsCard(s: ProxyState): HTMLElement {
  const box = card('最近的对话');
  const all: unknown[] = Array.isArray(s.overview?.recentSessions) ? s.overview.recentSessions : [];
  const recent = all.slice(0, 5);
  if (!recent.length) {
    box.appendChild(emptyState('还没有对话。', { label: '接入 agent', onClick: () => go('devices') }));
  } else {
    const list = el('div', { class: 'list' });
    for (const item of recent) list.appendChild(sessionRow(item));
    box.appendChild(list);
  }
  const more = button('看全部', 'ghost', () => go('sessions'));
  more.style.marginTop = '12px';
  box.appendChild(more);
  return box;
}

// ---------- 右栏：昨晚做了什么 ----------

const SKIP_TEXT: Record<string, string> = {
  empty: '这次没什么可处理的',
  'no-candidates': '这次没有可晋级的条目',
  'db-unavailable': '状态库不可用，没跑成',
  running: '上一次还没跑完',
};

/** 结果里的数字字段 → 一句人话；只取数值，字符串一律不往外露 */
const RESULT_FIELDS: Array<[string, (n: number) => string]> = [
  ['processed', (n) => `处理了 ${n} 条`],
  ['promoted', (n) => `晋级 ${n} 条`],
  ['written', (n) => `写了 ${n} 条`],
  ['items', (n) => `看了 ${n} 条笔记`],
  ['error', (n) => `${n} 个问题`],
  ['warn', (n) => `${n} 处提醒`],
];

/** 上次运行时间：MM-DD HH:mm；date/startedHM 缺失时退回 at 时间戳 */
function runWhen(rec: Record<string, unknown>): string {
  const date = typeof rec.date === 'string' ? rec.date : '';
  const hm = typeof rec.startedHM === 'string' ? rec.startedHM : '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{1,2}:\d{2}$/.test(hm)) return `${date.slice(5)} ${hm}`;
  const at = Number(rec.at);
  if (Number.isFinite(at) && at > 0) {
    const d = new Date(at);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  return '';
}

/** 结果摘要：只有服务端补了结构化结果字段才给，没有就返回空串 */
function runSummary(rec: Record<string, unknown>): string {
  if (typeof rec.summary === 'string' && rec.summary.trim()) return clip(rec.summary.trim(), 60);
  if (rec.ok === false) return '没跑成';

  const r = rec.result;
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    const res = r as Record<string, unknown>;
    if (res.ok === false) return '没跑成';
    if (typeof res.skipped === 'string') return SKIP_TEXT[res.skipped] || '这次跳过了';
    const parts: string[] = [];
    for (const [key, label] of RESULT_FIELDS) {
      const n = Number(res[key]);
      if (Number.isFinite(n) && n > 0) parts.push(label(n));
    }
    if (Array.isArray(res.checks) && res.checks.length) parts.push(`检查了 ${res.checks.length} 项`);
    if (parts.length) return parts.join('，');
  }

  if (rec.ok === true) {
    const ms = Number(rec.durationMs);
    return Number.isFinite(ms) && ms > 0 ? `跑完了，用时 ${(ms / 1000).toFixed(1)} 秒` : '跑完了';
  }
  return '';
}

function runText(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '还没跑过';
  const rec = raw as Record<string, unknown>;
  const when = runWhen(rec);
  const base = when ? `上次运行：${when}` : '上次运行的时间没记下来';
  const summary = runSummary(rec);
  return summary ? `${base} · ${summary}` : base;
}

function runsCard(s: ProxyState): HTMLElement {
  const box = card('昨晚做了什么');
  const status = s.status as { enabled?: boolean; running?: string | null; lastRuns?: Record<string, unknown> } | null;
  if (!status) {
    box.appendChild(note('还不知道昨晚跑了什么。'));
  } else if (status.enabled === false) {
    box.appendChild(note('夜间回路没有启用，所以昨晚什么都没跑。'));
  } else {
    const runs = status.lastRuns || {};
    box.appendChild(kvList(TASKS.map((t) => [t.label, runText(runs[t.key])])));
    if (status.running) {
      box.appendChild(note(`现在正在跑「${taskLabel(status.running)}」，跑完这一页会自己更新。`));
    }
  }
  const more = button('看详情', 'ghost', () => go('ops'));
  more.style.marginTop = '12px';
  box.appendChild(more);
  return box;
}

/** 右栏画出来的样子：没有状态 / 回路关着 / 逐条运行记录（与 runsCard 一一对应） */
function runsKey(s: ProxyState): unknown[] | null {
  const status = s.status as { enabled?: boolean; running?: string | null; lastRuns?: Record<string, unknown> } | null;
  if (!status) return null;
  if (status.enabled === false) return ['off'];
  const runs = status.lastRuns || {};
  return ['on', status.running || '', TASKS.map((t) => runText(runs[t.key]))];
}

// ---------- 整页 ----------

/** 三个快捷入口：读不到数据时也留着，用户卡住时至少有路可走 */
function shortcuts(): HTMLElement {
  const row = el('div', { class: 'row', style: 'margin-top:var(--space-4)' });
  row.appendChild(button('接入 agent', 'ghost', () => go('devices')));
  row.appendChild(
    button('试一句', 'ghost', () => {
      window.dispatchEvent(new CustomEvent('secretary-pavilion:open-testbench'));
    }),
  );
  row.appendChild(button('打开知识库', 'ghost', () => go('kb')));
  return row;
}

/**
 * 一份数据都没有、而且是「读不到」时说的话。
 * 说清哪里不对、给下一步，`state.error` 是技术原文，只当次要信息附在下面。
 */
function noDataBox(s: ProxyState): HTMLElement {
  const box = card();
  if (!s.online) {
    box.appendChild(statusBox('err', '现在连不上代理，所以这一页还没有任何数据可看。'));
    box.appendChild(note('先确认「秘书阁」的服务端正在运行；它起来以后这一页会自己刷新，不用手动重来。'));
  } else if (s.authFailed) {
    box.appendChild(statusBox('err', '访问口令不对，代理没放行，所以这一页读不到数据。'));
    box.appendChild(note('去「设置」页把访问口令改成和「远程访问」里一致的那一个，保存并重连后这一页会自己刷新。'));
    const fix = button('去设置页改口令', 'ghost', () => go('settings'));
    fix.style.marginTop = '10px';
    box.appendChild(fix);
  } else {
    box.appendChild(statusBox('err', '代理连得上，但这一页的数据没读出来。'));
    box.appendChild(note('多半是代理自己出了状况。它每隔一会儿会自己再试一次；一直读不出来就去看看服务端的日志。'));
  }
  if (s.error) {
    box.appendChild(
      el(
        'div',
        { class: 'muted', style: 'font-size:var(--fs-12);margin-top:10px;word-break:break-all' },
        esc(`代理的原话：${s.error}`),
      ),
    );
  }
  return box;
}

function modelTile(s: ProxyState): HTMLElement {
  const model = String(s.overview?.config?.upstream?.model || '');
  const test = s.lastLlmTest;
  const hint = !model
    ? '还没有配置模型'
    : test
      ? test.ok
        ? '上次检测通过'
        : '上次检测没通过'
      : '还没检测过连不连得上';
  return tile('当前模型', model || '还没配置', {
    tone: !model || (test && !test.ok) ? 'err' : undefined,
    hint,
    onClick: () => go('model'),
  });
}

function actionItems(s: ProxyState): Array<{ text: string; label: string; onClick: () => void }> {
  const out: Array<{ text: string; label: string; onClick: () => void }> = [];
  const model = String(s.overview?.config?.upstream?.model || '');
  if (!model) out.push({ text: '模型还没有配置，代理现在没有可用的模型。', label: '去配置', onClick: () => go('model') });
  else if (s.lastLlmTest && !s.lastLlmTest.ok) {
    out.push({ text: '模型上次检测没有通过。', label: '去模型页', onClick: () => go('model') });
  }
  const tsOn = s.access?.tailscale?.state === 'ready';
  const cfOn = s.access?.cloudflared?.state === 'running';
  if ((tsOn || cfOn) && s.access?.tokenSet === false) {
    out.push({ text: '远程通道已开启，但还没有访问口令，别人可能连得上。', label: '去生成口令', onClick: () => go('access') });
  }
  const ends = Object.values((s.health?.ends || s.overview?.ends || {}) as Record<string, { online?: boolean } | null>);
  const online = ends.filter((e) => e?.online).length;
  const toolCount = Object.values((s.overview?.tools || {}) as Record<string, unknown[]>).reduce(
    (n, list) => n + (Array.isArray(list) ? list.length : 0),
    0,
  );
  if (online > 0 && toolCount === 0) {
    out.push({ text: '有 agent 在线，但还没有工具伸过来。', label: '看 Agent 与工具', onClick: () => go('devices') });
  }
  return out.slice(0, 3);
}

function build(s: ProxyState): HTMLElement {
  // 每次重建都换一棵新树，上一棵里的「已连续运行」节点随之作废
  uptimeNode = null;

  const root = el('div');
  root.appendChild(pageHeader('概览', '现在好不好，有没有要你处理的事'));

  const overview = s.overview;
  if (!overview) {
    // 读不到：说实话 + 给下一步 + 留快捷入口；只有真在等第一次读取才画等待
    if (readFailed(s)) {
      root.appendChild(noDataBox(s));
      root.appendChild(shortcuts());
      return root;
    }
    root.appendChild(statusBox('waiting', '正在读取代理的状态…'));
    root.appendChild(skeleton('list', 4));
    return root;
  }

  // 下面这两句只在「手上还有旧数据」时才成立，所以挪到有数据之后
  if (s.authFailed) {
    root.appendChild(statusBox('err', '访问口令不对，读不到新数据。去「远程访问」页看看口令。'));
  } else if (!s.online) {
    root.appendChild(statusBox('err', '现在连不上代理，这一页显示的是上次读到的数据。'));
  }

  const actions = actionItems(s);
  if (actions.length) {
    const box = card('需要你处理');
    for (const act of actions) {
      const row = el('div', { class: 'row', style: 'align-items:center;justify-content:space-between;gap:10px;margin-top:8px' });
      row.appendChild(note(act.text));
      const btn = button(act.label, 'ghost', act.onClick);
      btn.style.flexShrink = '0';
      row.appendChild(btn);
      box.appendChild(row);
    }
    root.appendChild(box);
  }

  const grid = el('div', { class: 'grid' });
  const up = tile('已连续运行', uptimeText(uptimeSeconds(s)), {
    hint: '从上次启动算起',
    onClick: () => go('ops'),
  });
  // 记住数字所在的节点：轮询只改它的文字，绝不重建整页
  uptimeNode = up.querySelector<HTMLElement>('.v');
  grid.appendChild(up);
  grid.appendChild(
    tile('对话数', String(Number(overview.sessionCount) || 0), {
      hint: '点开看全部对话',
      onClick: () => go('sessions'),
    }),
  );
  const dev = deviceCount(s);
  grid.appendChild(
    tile('在线 Agent', `${dev.online}/${dev.total}`, {
      tone: dev.total === 0 ? undefined : dev.online === dev.total ? 'ok' : 'warn',
      hint: dev.total === 0 ? '还没有 agent 接入' : `一共 ${dev.total} 个`,
      onClick: () => go('devices'),
    }),
  );
  grid.appendChild(modelTile(s));
  root.appendChild(grid);

  const cols = el('div', {
    style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:var(--space-4);align-items:start',
  });
  cols.appendChild(sessionsCard(s));
  cols.appendChild(runsCard(s));
  root.appendChild(cols);

  root.appendChild(shortcuts());

  return root;
}

/** 本页画在 host 里的那棵根节点；被别的页换掉后就不该再往里画 */
let currentRoot: HTMLElement | null = null;
/** 「已连续运行」磁贴里那个装数字的节点；只改它的文字就能跟上涨，不动 DOM 结构 */
let uptimeNode: HTMLElement | null = null;
let off: (() => void) | null = null;
let lastKey = '';

/**
 * 本页「画出来长什么样」的指纹，**故意不含 uptime**。
 *
 * 顶栏每 15 秒轮询一次，而 `uptime` 是 `process.uptime()`，每次都不一样；
 * `health.ends[].lastSeen` 之类的原始字段也可能跟着动。把它们算进指纹，
 * 「没变化」这道闸门就永远关不上，整棵 DOM 会被反复拆掉重建——焦点掉回
 * `<body>`、悬停清空、按下还没抬起的点击直接丢、滚动位置也保不住。
 * 所以这里只放页面上真正会显示出来的东西，uptime 走 `paintUptime` 原地改字。
 */
function stateKey(s: ProxyState): string {
  const dev = deviceCount(s);
  return JSON.stringify([
    s.online,
    s.authFailed,
    // 只有「读不到」那一块会把代理的原话印出来，别的时候它变不变页面看不出来
    readFailed(s) ? s.error : '',
    s.overview ? 1 : 0,
    dev.online,
    dev.total,
    Number(s.overview?.sessionCount) || 0,
    sessionsKey(s),
    String(s.overview?.config?.upstream?.model || ''),
    s.lastLlmTest ? s.lastLlmTest.ok : null,
    s.access?.tokenSet,
    s.access?.tailscale?.state,
    s.access?.cloudflared?.state,
    JSON.stringify(s.overview?.tools || {}),
    runsKey(s),
  ]);
}

/** 「已连续运行」原地更新：只改一个文字节点，焦点、悬停、进行中的点击都不受影响 */
function paintUptime(s: ProxyState): void {
  if (!uptimeNode || !uptimeNode.isConnected) return;
  const next = uptimeText(uptimeSeconds(s));
  if (uptimeNode.textContent !== next) uptimeNode.textContent = next;
}

export async function renderOverview(host: HTMLElement): Promise<void> {
  // 重新进入本页：先退掉上一次的订阅，保证任何时刻只有一个订阅活着
  off?.();
  off = null;
  currentRoot = null;
  uptimeNode = null;
  lastKey = '';

  off = subscribe((s) => {
    // 本页已经被别的页换掉：退订，别去覆盖别人的画面
    if (currentRoot && !currentRoot.isConnected) {
      off?.();
      off = null;
      currentRoot = null;
      uptimeNode = null;
      return;
    }
    const key = stateKey(s);
    if (currentRoot && key === lastKey) {
      // 画出来的东西没变：一棵 DOM 都不许拆，只把走动的秒数原地改掉
      paintUptime(s);
      return;
    }
    let root: HTMLElement;
    try {
      root = build(s);
      // 只有画成功才记住指纹（原来记在 build 之前）。
      // build 抛错时 lastKey 留着上一次成功的那个，「没变化就不重画」那道闸门
      // 就关不上，下一次轮询真的会把这一页重画一遍 —— 下面那句
      // 「下一次刷新会自动重试」才是一句真话。
      lastKey = key;
    } catch (e) {
      // 顶栏也挂在同一个 emit 循环上，这里不能让异常冒出去打断它
      console.error('概览页重绘失败', e);
      uptimeNode = null;
      root = el('div');
      root.appendChild(pageHeader('概览', '现在好不好，有没有要你处理的事'));
      root.appendChild(statusBox('err', '这一页暂时没能画出来，下一次刷新会自动重试。'));
    }
    currentRoot = root;
    host.replaceChildren(root);
  });
}
