import { el, esc } from './shared.js';
import { showToast } from './toast.js';
import { writeClipboard } from './clipboard.js';

export type Tone = 'ok' | 'off' | 'warn' | 'err';

export function pageHeader(title: string, sub: string, actions: HTMLElement[] = []): HTMLElement {
  const root = el('div', { class: 'ph' });
  const left = el('div');
  left.appendChild(el('h2', { class: 'ph-title' }, esc(title)));
  left.appendChild(el('p', { class: 'ph-sub' }, esc(sub)));
  root.appendChild(left);
  if (actions.length) {
    const right = el('div', { class: 'ph-actions' });
    for (const a of actions) right.appendChild(a);
    root.appendChild(right);
  }
  return root;
}

export function card(title?: string): HTMLElement {
  const root = el('div', { class: 'card' });
  if (title) root.appendChild(el('h3', { style: 'margin:0 0 12px;font-size:14px' }, esc(title)));
  return root;
}

export function section(title: string, collapsed = false): { root: HTMLElement; body: HTMLElement } {
  const root = el('div', { class: `sect${collapsed ? ' collapsed' : ''}` });
  // 标题是真 button：键盘可达、有焦点环；type="button" 防止它落在 <form> 里时误触发提交
  const head = el('button', { class: 'sect-head', type: 'button' }, esc(title));
  const body = el('div', { class: 'sect-body' });
  head.addEventListener('click', () => root.classList.toggle('collapsed'));
  root.appendChild(head);
  root.appendChild(body);
  return { root, body };
}

export function tile(
  label: string,
  value: string,
  opts: { tone?: Tone; hint?: string; onClick?: () => void } = {},
): HTMLElement {
  const root = el(opts.onClick ? 'button' : 'div', { class: `tile${opts.tone && opts.tone !== 'off' ? ` ${opts.tone}` : ''}` });
  root.appendChild(el('div', { class: 'k' }, esc(label)));
  root.appendChild(el('div', { class: 'v' }, esc(value)));
  if (opts.hint) root.appendChild(el('div', { class: 'hint' }, esc(opts.hint)));
  if (opts.onClick) root.addEventListener('click', opts.onClick);
  return root;
}

export function pill(text: string, tone: Tone = 'off'): HTMLElement {
  return el('span', { class: `pill ${tone}` }, esc(text));
}

/**
 * 中性标签（端名、已归档、固定、来源……）：按规格 §3.4 走 `.tag`，不是带圆点的状态药丸。
 * tone 只决定配色；`plain` 就是不带色调的中性标签。
 */
export function badge(text: string, tone: Tone | 'plain' = 'plain'): HTMLElement {
  return el('span', { class: tone === 'plain' ? 'tag' : `tag ${tone}` }, esc(text));
}

export function emptyState(
  text: string,
  action?: { label: string; onClick: () => void },
  opts?: { art?: string },
): HTMLElement {
  const root = el('div', { class: 'state empty' });
  // 插画是作者手写的 SVG 常量（icons.ts#illustration），只有它走 innerHTML；文案仍然 esc。
  if (opts?.art) root.appendChild(el('div', { class: 'art' }, opts.art));
  root.appendChild(el('div', {}, esc(text)));
  if (action) {
    const btn = button(action.label, 'ghost', action.onClick);
    btn.classList.add('act');
    root.appendChild(btn);
  }
  return root;
}

export function skeleton(kind: 'list' | 'detail' | 'text', rows = 4): HTMLElement {
  const root = el('div');
  for (let i = 0; i < rows; i += 1) {
    const line = el('div', { class: 'skel' });
    line.style.width = kind === 'list' ? '100%' : kind === 'detail' ? `${90 - i * 8}%` : '60%';
    root.appendChild(line);
  }
  return root;
}

export function button(
  label: string,
  variant: 'primary' | 'ghost' | 'danger' = 'primary',
  onClick?: () => void,
  opts?: { type?: 'button' | 'submit' },
): HTMLButtonElement {
  const cls = variant === 'primary' ? 'btn' : variant === 'danger' ? 'btn danger' : 'btn ghost';
  // 默认 type="button"：这些按钮几乎都不在表单里，但一旦落进 <form> 就会变成隐式提交。
  // 真要提交的（模型页的「保存」）自己把 type 改成 submit。
  const btn = el('button', { class: cls, type: opts?.type ?? 'button' }, esc(label));
  if (onClick) btn.addEventListener('click', onClick);
  return btn;
}

/**
 * 就地加载态：按钮自己变成「处理中…」并禁用，结束后原样恢复。
 *
 * - `text` 非 null：第一次进入时把当前文案记进 `data-idle`（已有就不覆盖），再换文案、禁用、
 *   打上 `data-loading="1"`（CSS 可以据此换样式）。
 * - `text` 为 null：把 `data-idle` 的原文案还回去、摘掉 `data-loading`、恢复可点。
 *   没在加载时调用是彻底的 no-op（不改文案、不动 disabled）。
 *
 * `data-idle` 恢复后即删除：按钮文案在两次加载之间可能被改（如「保存」变「已保存」），
 * 留着旧值会让下一次恢复还原成过时的文案。
 */
export function setLoading(btn: HTMLButtonElement, text: string | null): void {
  if (text !== null) {
    if (btn.dataset.idle === undefined) btn.dataset.idle = btn.textContent ?? '';
    btn.textContent = text;
    btn.disabled = true;
    btn.dataset.loading = '1';
    return;
  }
  if (btn.dataset.loading !== '1') return;
  if (btn.dataset.idle !== undefined) {
    btn.textContent = btn.dataset.idle;
    delete btn.dataset.idle;
  }
  delete btn.dataset.loading;
  btn.disabled = false;
}

export function copyField(label: string, value: string, hint?: string): HTMLElement {
  const root = el('div', { class: 'field' });
  root.appendChild(el('label', {}, esc(label)));
  const row = el('div', { class: 'row' });
  const input = el('input', { readonly: 'readonly' });
  input.value = value;
  input.style.flex = '1';
  const IDLE = '复制';
  const btn = button(IDLE, 'ghost');
  let restore: number | null = null;
  btn.addEventListener('click', () => {
    // 只有真的写进剪贴板才说「已复制」；写入没发生就如实报失败。
    void writeClipboard(value).then((ok) => {
      if (!ok) {
        toast('复制失败', { error: true });
        return;
      }
      // 就地反馈：按钮自己变成「已复制 ✓」，1.2s 后恢复；连点只重置那一个计时器。
      btn.textContent = '已复制 ✓';
      btn.dataset.copied = '1';
      if (restore) window.clearTimeout(restore);
      restore = window.setTimeout(() => {
        restore = null;
        btn.textContent = IDLE;
        delete btn.dataset.copied;
      }, 1200);
    });
  });
  row.appendChild(input);
  row.appendChild(btn);
  root.appendChild(row);
  if (hint) root.appendChild(el('div', { class: 'field-hint' }, esc(hint)));
  return root;
}

export function field(
  label: string,
  input: HTMLElement,
  opts: { hint?: string; error?: string } = {},
): { root: HTMLElement; setError(msg: string): void; clearError(): void } {
  const root = el('div', { class: 'field' });
  root.appendChild(el('label', {}, esc(label)));
  root.appendChild(input);
  if (opts.hint) root.appendChild(el('div', { class: 'field-hint' }, esc(opts.hint)));
  const err = el('div', { class: 'field-err' }, esc(opts.error || ''));
  root.appendChild(err);
  const setError = (msg: string): void => {
    err.textContent = msg;
  };
  const clearError = (): void => {
    err.textContent = '';
  };
  // 开始改的那一刻错误就过时了：输入即清，别让用户对着红字改对的东西。
  // 传进来的可能是复合控件（设置页的密度/字号），只有原生输入才挂这个监听。
  if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
    input.addEventListener('input', clearError);
  }
  return { root, setError, clearError };
}

export function segmented(
  options: Array<{ key: string; label: string }>,
  initial: string,
  onChange: (key: string) => void,
): { root: HTMLElement; set(key: string): void } {
  const root = el('div', { class: 'segctl' });
  const buttons = new Map<string, HTMLButtonElement>();
  const set = (key: string): void => {
    for (const [k, b] of buttons) b.classList.toggle('active', k === key);
  };
  for (const opt of options) {
    const b = el('button', {}, esc(opt.label));
    b.addEventListener('click', () => {
      set(opt.key);
      onChange(opt.key);
    });
    buttons.set(opt.key, b);
    root.appendChild(b);
  }
  set(initial);
  return { root, set };
}

export function toggle(checked: boolean, onChange: (next: boolean) => void, label?: string): HTMLElement {
  // 真 button：键盘可达、有焦点环；type="button" 防止落在 <form> 里时误触发提交
  const root = el('button', { class: `switch${checked ? ' on' : ''}`, type: 'button' });
  root.appendChild(el('i'));
  if (label) root.appendChild(el('span', {}, esc(label)));
  let state = checked;
  root.addEventListener('click', () => {
    state = !state;
    root.classList.toggle('on', state);
    onChange(state);
  });
  return root;
}

export function advanced(title = '高级'): { root: HTMLElement; body: HTMLElement } {
  const root = el('div', { class: 'adv' });
  // 真 button：键盘可达、有焦点环；type="button" 防止它落在 <form> 里时误触发提交
  const head = el('button', { class: 'adv-head', type: 'button' }, esc(title));
  const body = el('div', { class: 'adv-body' });
  // grid-template-rows:0fr 只收第一行，多出来的孩子会落进隐式 auto 行撑开高度。
  // body 永远只放这一个孩子（内容都进 inner），收起时整块才收得住。
  const inner = el('div', { class: 'adv-inner' });
  body.appendChild(inner);
  head.addEventListener('click', () => root.classList.toggle('open'));
  root.appendChild(head);
  root.appendChild(body);
  return { root, body: inner };
}

export function table(headers: string[], rows: HTMLElement[][]): HTMLElement {
  const root = el('table', { class: 'tbl' });
  const thead = el('thead');
  const tr = el('tr');
  for (const h of headers) tr.appendChild(el('th', {}, esc(h)));
  thead.appendChild(tr);
  root.appendChild(thead);
  const tbody = el('tbody');
  for (const row of rows) {
    const r = el('tr');
    for (const cell of row) r.appendChild(cell);
    tbody.appendChild(r);
  }
  root.appendChild(tbody);
  // 窗口窄或列多时只让表格自己横向滚动，不把整页撑出横向滚动条
  const wrap = el('div', { class: 'tbl-wrap' });
  wrap.appendChild(root);
  return wrap;
}

export function td(content: string | HTMLElement, cls = ''): HTMLElement {
  const cell = el('td', cls ? { class: cls } : {});
  if (typeof content === 'string') cell.textContent = content;
  else cell.appendChild(content);
  return cell;
}

export function timeline(
  items: Array<{ time?: string; title: string; body?: string; tone?: Tone }>,
): HTMLElement {
  const root = el('div', { class: 'tl' });
  for (const it of items) {
    const row = el('div', { class: `tl-item${it.tone && it.tone !== 'off' ? ` ${it.tone}` : ''}` });
    row.appendChild(el('div', { class: 'time' }, esc(it.time || '')));
    const main = el('div');
    main.appendChild(el('div', { class: 'title' }, esc(it.title)));
    if (it.body) main.appendChild(el('div', { class: 'body' }, esc(it.body)));
    row.appendChild(main);
    root.appendChild(row);
  }
  return root;
}

export function bubble(role: 'user' | 'assistant' | 'tool', who: string, time: string, body: string): HTMLElement {
  const box = el('div', { class: `msg ${role}` });
  box.appendChild(el('div', { class: 'role' }, esc(`${who} · ${time}`)));
  const b = el('div', { class: 'body' });
  b.textContent = body;
  box.appendChild(b);
  return box;
}

export function statusBox(tone: 'ok' | 'err' | 'waiting', text: string): HTMLElement {
  return el('div', { class: `status-box ${tone}` }, esc(text));
}

export function note(text: string, tone: Tone | 'muted' = 'muted'): HTMLElement {
  return el('div', { class: `note${tone === 'muted' || tone === 'off' ? '' : ` ${tone}`}` }, esc(text));
}

export function kvList(pairs: Array<[string, string]>): HTMLElement {
  const root = el('div', { class: 'kv' });
  for (const [k, v] of pairs) {
    root.appendChild(el('div', { class: 'k' }, esc(k)));
    root.appendChild(el('div', { class: 'v' }, esc(v)));
  }
  return root;
}

export function injectBar(active: string, onJump: (file: string) => void): HTMLElement {
  const root = el('div', { class: 'inject-bar' }, '每轮注入顺序：');
  const order: Array<[string, string]> = [
    ['SOUL.md', '人格'],
    ['AGENTS.md', '做事准则'],
    ['USER.md', '关于你'],
    ['MEMORY.md', '长期记忆'],
  ];
  for (const [file, label] of order) {
    const b = el('button', { class: file === active ? 'active' : '' }, esc(label));
    b.addEventListener('click', () => onJump(file));
    root.appendChild(b);
  }
  return root;
}

/** 弹窗内可以接住 Tab 的元素：按钮、链接、表单控件，以及自己声明了可聚焦的非 -1 tabindex。 */
const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** 按文档顺序取出容器里真正能聚焦的元素：跳过 disabled、hidden、aria-hidden 和量不到盒的。 */
function focusablesIn(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((node) => {
    if (node.hasAttribute('disabled')) return false;
    if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return false;
    // display:none 的子树量不到任何盒；管线里藏起来的按钮（style.display = 'none'）也在这里被跳过
    return node.getClientRects().length > 0;
  });
}

/**
 * Tab / Shift+Tab 只在弹窗内循环。
 *
 * 焦点从弹窗里越界（打开瞬间还停在触发按钮上、或用户点了遮罩）时，第一次 Tab 从第一项接住；
 * 到两端就回绕。没有可聚焦元素时把 Tab 吃掉，免得焦点漏到遮罩后面。
 */
function cycleTab(container: HTMLElement, e: KeyboardEvent): void {
  if (e.key !== 'Tab') return;
  const items = focusablesIn(container);
  if (!items.length) {
    e.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  const inside = active !== null && container.contains(active);
  if (e.shiftKey) {
    if (!inside || active === first) {
      e.preventDefault();
      last.focus();
    }
    return;
  }
  if (!inside || active === last) {
    e.preventDefault();
    first.focus();
  }
}

/** 关闭后把焦点还给打开它的那个元素；它已经被换页摘掉了就不还（还了也立刻丢）。 */
function restoreFocus(opener: Element | null): void {
  if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
}

/**
 * 浮层自我关闭：`opener` 是打开浮层的那一刻持有焦点的元素（通常就是那个按钮），
 * 由调用方在加节点之前捕获——关闭时还要靠它把焦点还回去。
 *
 * 一旦那个元素被摘出文档——说明页面已经被换掉——浮层就自己关掉，
 * 免得遮罩和旧内容盖在别的页面上（原文抽屉就是这样盖住目标页的）。
 *
 * 只看 childList：谁被摘掉由 `opener.isConnected` 判断，回调里不做别的。
 * 拿不到 opener（焦点在 <body> 上）就不装观察器：没有可判断的对象。
 */
function watchOpener(opener: Element | null, onDetached: () => void): () => void {
  if (!opener || opener === document.body || !opener.isConnected) return () => {};
  let observer: MutationObserver | null = new MutationObserver(() => {
    if (opener.isConnected) return;
    observer?.disconnect();
    observer = null;
    onDetached();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => {
    observer?.disconnect();
    observer = null;
  };
}

export function drawer(title: string): { root: HTMLElement; body: HTMLElement; close(): void } {
  // 必须在加节点之前捕获：这一刻的 activeElement 才是打开它的那个按钮
  const opener = document.activeElement;
  const mask = el('div', { class: 'drawer-mask' });
  const root = el('div', { class: 'drawer', role: 'dialog', 'aria-modal': 'true' });
  const head = el('div', { class: 'drawer-head' }, esc(title));
  const x = el('button', { class: 'x' }, '×');
  head.appendChild(x);
  const body = el('div', { class: 'drawer-body' });
  root.appendChild(head);
  root.appendChild(body);

  let stopWatch: () => void = () => {};
  let closed = false;
  const close = (): void => {
    // 遮罩、×、Escape、自我关闭可能前后脚都触发：收尾只做一次，焦点也只还一次
    if (closed) return;
    closed = true;
    stopWatch();
    mask.remove();
    root.remove();
    document.removeEventListener('keydown', onKey);
    restoreFocus(opener);
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      close();
      return;
    }
    cycleTab(root, e);
  };
  mask.addEventListener('click', close);
  x.addEventListener('click', close);
  document.addEventListener('keydown', onKey);
  document.body.appendChild(mask);
  document.body.appendChild(root);
  // 焦点立刻移进抽屉：落点还在打开它的按钮上时，第二次 Enter 会再开一层
  root.setAttribute('tabindex', '-1');
  root.focus();
  // 打开它的那个按钮被摘出文档（页面换掉了）就自己关掉
  stopWatch = watchOpener(opener, close);
  return { root, body, close };
}

export function modal(opts: {
  title: string;
  body: string | HTMLElement;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    // 必须在加节点之前捕获：这一刻的 activeElement 才是打开它的那个按钮
    const opener = document.activeElement;
    const mask = el('div', { class: 'modal-mask' });
    const root = el('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' });
    const head = el('div', { class: 'modal-head' }, esc(opts.title));
    const x = el('button', { class: 'x' }, '×');
    head.appendChild(x);
    const body = el('div', { class: 'modal-body' });
    if (typeof opts.body === 'string') body.textContent = opts.body;
    else body.appendChild(opts.body);
    const foot = el('div', { class: 'modal-foot' });
    const cancel = button(opts.cancelLabel || '取消', 'ghost');
    const ok = button(opts.confirmLabel, opts.danger ? 'danger' : 'primary');
    foot.appendChild(cancel);
    foot.appendChild(ok);
    root.appendChild(head);
    root.appendChild(body);
    root.appendChild(foot);

    let settled = false;
    let stopWatch: () => void = () => {};
    const done = (v: boolean): void => {
      // 遮罩、×、取消、确认、Escape、自我关闭只有一个能生效：resolve 严格一次
      if (settled) return;
      settled = true;
      // 先摘观察器再 resolve：确认之后调用方可能立刻重画，把 opener 摘掉
      stopWatch();
      mask.remove();
      root.remove();
      document.removeEventListener('keydown', onKey);
      restoreFocus(opener);
      resolve(v);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        done(false);
        return;
      }
      cycleTab(root, e);
    };
    mask.addEventListener('click', () => done(false));
    x.addEventListener('click', () => done(false));
    cancel.addEventListener('click', () => done(false));
    ok.addEventListener('click', () => done(true));
    document.addEventListener('keydown', onKey);
    document.body.appendChild(mask);
    document.body.appendChild(root);
    // 打开它的那个按钮被摘出文档（页面换掉了）就自己关掉，等同于用户点了取消
    stopWatch = watchOpener(opener, () => done(false));
    cancel.focus();
  });
}

export function dangerZone(
  title: string,
  desc: string,
  action: { label: string; onClick: () => void | Promise<void> },
): HTMLElement {
  const root = el('div', { class: 'danger' });
  root.appendChild(el('h3', {}, esc(title)));
  root.appendChild(el('p', {}, esc(desc)));
  root.appendChild(button(action.label, 'danger', () => void action.onClick()));
  return root;
}

export function toast(
  message: string,
  opts: { error?: boolean; action?: { label: string; onClick: () => void }; sticky?: boolean } = {},
): void {
  showToast(message, opts);
}
