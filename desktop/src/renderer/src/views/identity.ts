import { api, el, esc, fmtTime } from '../shared.js';
import { errorState } from '../errors.js';
import { writeClipboard } from '../clipboard.js';
import { setDirtyProbe } from '../dirty.js';
import {
  advanced,
  badge,
  button,
  card,
  emptyState,
  injectBar,
  modal,
  note,
  pageHeader,
  segmented,
  skeleton,
  table,
  td,
  toast,
} from '../ui.js';

const DOCS: Array<{ file: string; label: string }> = [
  { file: 'SOUL.md', label: '人格' },
  { file: 'AGENTS.md', label: '做事准则' },
  { file: 'tools.md', label: '软件提示词' },
  { file: 'DREAMS.md', label: '整理日志' },
];

/** 整理日志由整理流程维护，保存时不会触发统一提示词重整。 */
const DREAMS_FILE = 'DREAMS.md';
/** 本页不负责的两份文档：点击注入顺序条时跳到「它记得什么」。 */
const MEMORY_FILES = ['USER.md', 'MEMORY.md'];

interface DocStat {
  file: string;
  chars?: number;
  tokens?: number;
  placeholder?: boolean;
}

interface IdentityList {
  stats?: DocStat[];
}

interface DocDetail {
  file?: string;
  content?: string;
  editable?: boolean;
}

interface CaptureRec {
  content?: string;
  capturedAt?: number;
  software?: string;
  userAgent?: string;
}

interface PromptsInfo {
  unified?: string;
  source?: string;
  meta?: { generatedAt?: number } | null;
  captures?: Record<string, CaptureRec>;
}

interface KeepInfo {
  end?: string;
  content?: string;
}

interface UnifyResult {
  ok?: boolean;
  mode?: string;
  note?: string;
  skipped?: string;
  error?: string;
}

interface ReplacementResult {
  ok?: boolean;
  replacement?: string;
  original?: string;
  error?: string;
}

interface AnalyzeSegment {
  text?: string;
  zh?: string;
  rewrite?: string;
  rewriteZh?: string;
  keep?: boolean;
  label?: string;
}

interface AnalyzeResult {
  ok?: boolean;
  segments?: AnalyzeSegment[];
  software?: string;
  error?: string;
}

/** 一次渲染的身份：过期之后，这次渲染就不许再碰内容区。 */
interface RunGate {
  /** 这次渲染是否已经过期（用户切了分段、跳了别的文档，或者又重试了一次）。 */
  stale(): boolean;
  /** 把这次渲染作废，换一个新的身份重新来过（重试 / 重新生成用）。 */
  renew(): RunGate;
}

/**
 * 未保存修改的守卫：文档列表、注入顺序条跳转、分段切换三条路共用
 * 同一个「有没有没保存的修改」判断和同一个确认弹窗。
 */
interface DirtyGuard {
  /** 文档渲染器登记「当前编辑器有没有没保存的修改」；传 null 表示没有可丢弃的编辑器。 */
  attach(probe: (() => boolean) | null): void;
  /** 有没保存的修改就弹一次确认；返回 true 才可以丢掉编辑器。 */
  confirm(reason: string): Promise<boolean>;
}

interface PageHooks {
  /** 当前打开的文档变了（用来同步注入顺序条的高亮）。 */
  onFile?: (file: string) => void;
  /** 这次渲染的身份：过期了就一个节点都别碰。 */
  run: RunGate;
  /** 页面级的未保存修改守卫。 */
  guard: DirtyGuard;
}

/** 与服务端占位文档同形：`# 标题` + 一行「（空。……）」。 */
const PLACEHOLDER_RE = /^#[^\n]*\n+（空。[^）]*）$/;

/** api() 正常不会抛，但桥接层出问题时把异常转成一次「失败的结果」，交给 errorState 显示。 */
async function safeApi<T>(
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
  try {
    return await api<T>(path, method, body);
  } catch (e) {
    return { ok: false, status: 0, data: null, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 不等结果的后台渲染：真出意外时也要给用户一句话，不能悄悄失败。
 * 已经过期的那次渲染一个节点都不许动——否则会把当前内容区换成没人接手的画面。
 */
function fire(run: () => Promise<void>, body: HTMLElement, isStale: () => boolean): void {
  run().catch((e) => {
    if (isStale()) return;
    body.replaceChildren(
      el('div', { class: 'empty' }, esc(`这一块没能加载出来：${e instanceof Error ? e.message : String(e)}`)),
    );
  });
}

/** 重试 / 重新生成：换一个新的渲染身份重新来过，不要拿上一轮的身份接着画。 */
function renewHooks(hooks: PageHooks): PageHooks {
  return { ...hooks, run: hooks.run.renew() };
}

/**
 * `<textarea>` 会把 CRLF / CR 规整成 LF。比较有没有改动之前先把原文也规整一遍，
 * 否则磁盘上是 CRLF 的文档一打开就算「改过」，而实际上一行都没动。
 */
function normalizeNewlines(text: string): string {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

/** 就地反馈的还原计时器：连点只重置这一个（与 ui.ts#copyField 一致）。 */
let copyRestore: number | null = null;

/**
 * 复制到剪贴板：走统一的 clipboard 模块（file:// 下有 execCommand 兜底）。
 * 只有真的写进去才把按钮改成「已复制 ✓」（1.2s 后恢复），写入没发生就如实报失败
 * （与 ui.ts#copyField 同一套处理）。
 */
function copyText(value: string, btn: HTMLButtonElement): void {
  void writeClipboard(value).then((ok) => {
    if (!ok) {
      toast('复制失败', { error: true });
      return;
    }
    // 就地反馈：按钮自己变成「已复制 ✓」，连点只重置那一个计时器。
    btn.textContent = '已复制 ✓';
    btn.dataset.copied = '1';
    if (copyRestore) window.clearTimeout(copyRestore);
    copyRestore = window.setTimeout(() => {
      copyRestore = null;
      btn.textContent = '复制这段';
      delete btn.dataset.copied;
    }, 1200);
  });
}

import { approxTokens } from '../tokens.js';

function isPlaceholderText(text: string): boolean {
  return PLACEHOLDER_RE.test((text || '').trim());
}

import { collapseContext, lineDiff, renderDiff } from '../diff.js';

interface ToolSection {
  title: string;
  start: number;
  end: number;
}

/** 只把带 `<!-- key: ... -->` 标记的顶层分节当软件分节；软件正文自带的 `## 小标题` 不算。 */
function parseToolSections(text: string): ToolSection[] {
  const out: ToolSection[] = [];
  const re = /^## ([^\n]*)\n<!-- key: ([^\n]+) -->[ \t]*$/gm;
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0;
    out.push({ title: m[1].trim() || m[2].trim(), start, end: start + m[0].length });
  }
  return out;
}

/** textarea 折行后没法按行号算位置：用同宽同字体的隐藏镜像量出目标偏移所在高度。 */
function scrollTextareaToLine(ta: HTMLTextAreaElement, start: number, end: number): void {
  const cs = getComputedStyle(ta);
  const padLeft = parseFloat(cs.paddingLeft) || 0;
  const padRight = parseFloat(cs.paddingRight) || 0;
  const mirror = document.createElement('div');
  Object.assign(mirror.style, {
    position: 'absolute',
    visibility: 'hidden',
    left: '-9999px',
    top: '0',
    width: `${Math.max(0, ta.clientWidth - padLeft - padRight)}px`,
    fontFamily: cs.fontFamily,
    fontSize: cs.fontSize,
    fontWeight: cs.fontWeight,
    fontStyle: cs.fontStyle,
    lineHeight: cs.lineHeight,
    letterSpacing: cs.letterSpacing,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word',
    tabSize: cs.tabSize,
  });
  mirror.appendChild(document.createTextNode(ta.value.slice(0, start)));
  const marker = document.createElement('span');
  marker.textContent = '\u200b';
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  const y = marker.offsetTop;
  document.body.removeChild(mirror);
  ta.focus({ preventScroll: true });
  ta.setSelectionRange(start, end);
  ta.scrollTop = Math.max(0, y - 8);
}

function docByFile(file: string): { file: string; label: string } {
  return DOCS.find((d) => d.file === file) ?? DOCS[0];
}

async function renderDocs(body: HTMLElement, initialFile: string | undefined, hooks: PageHooks): Promise<void> {
  const stale = (): boolean => hooks.run.stale();
  /** 重试：换一个新的渲染身份重新来过。 */
  const rerender = (): void => {
    const next = renewHooks(hooks);
    fire(() => renderDocs(body, initialFile, next), body, next.run.stale);
  };

  // 先看这次渲染还作不作数：过期了就一个节点都别碰，
  // 否则会把当前内容区换成一块永远没人接手的骨架屏。
  if (stale()) return;
  body.replaceChildren(skeleton('detail', 6));

  const list = await safeApi<IdentityList>('/v1/admin/identity');
  if (stale()) return;
  if (!list.ok) {
    body.replaceChildren(errorState(list, rerender));
    return;
  }

  const statMap = new Map<string, DocStat>();
  for (const s of list.data?.stats ?? []) {
    if (s && typeof s.file === 'string') statMap.set(s.file, s);
  }

  // 四份正文一次取回：用来判断「占位 / 已写」，也让切换文档不用再等一次请求
  const loaded = await Promise.all(DOCS.map((d) => safeApi<DocDetail>(`/v1/admin/identity/${encodeURIComponent(d.file)}`)));
  if (stale()) return;

  const contentMap = new Map<string, string>();
  const failedMap = new Map<string, { ok: boolean; status: number; error?: string }>();
  DOCS.forEach((d, i) => {
    const r = loaded[i];
    const content = r.data?.content;
    if (r.ok && typeof content === 'string') contentMap.set(d.file, content);
    else failedMap.set(d.file, r);
  });

  let current = DOCS.some((d) => d.file === initialFile) ? (initialFile as string) : DOCS[0].file;
  let area: HTMLTextAreaElement | null = null;
  let original = '';
  let saveBtn: HTMLButtonElement | null = null;

  const side = el('div', { class: 'side list' });
  const editor = el('div', { class: 'card doc-editor' });
  const split = el('div', { class: 'split doc-split' });
  split.appendChild(side);
  split.appendChild(editor);
  body.replaceChildren(split);

  function paintSide(): void {
    side.replaceChildren();
    for (const d of DOCS) {
      const failed = failedMap.has(d.file);
      const text = contentMap.get(d.file) ?? '';
      const st = statMap.get(d.file);
      const placeholder = st && typeof st.placeholder === 'boolean' ? st.placeholder : isPlaceholderText(text);
      const tokens = st && typeof st.tokens === 'number' ? st.tokens : approxTokens(text);

      const item = el('button', {
        type: 'button',
        class: `list-item${d.file === current ? ' active' : ''}`,
        style: 'display:block;width:100%;text-align:left;font-size:inherit;color:var(--text)',
      });
      const main = el('div', { class: 'doc-main' });
      main.appendChild(el('span', { class: 'doc-name' }, esc(d.label)));
      main.appendChild(badge(failed ? '读不出来' : placeholder ? '占位' : '已写', failed ? 'err' : placeholder ? 'off' : 'ok'));
      item.appendChild(main);
      item.appendChild(
        el(
          'div',
          { class: 'muted mono', style: 'font-size:12px;margin-top:4px' },
          esc(failed ? d.file : `约 ${tokens} tokens`),
        ),
      );
      item.addEventListener('click', () => void openDoc(d.file));
      side.appendChild(item);
    }
  }

  function paintEditor(): void {
    const d = docByFile(current);
    editor.replaceChildren();
    area = null;
    saveBtn = null;
    // textarea 会把 CRLF 规整成 LF：原文先规整一遍，磁盘上是 CRLF 的文档才不会一打开就算「改过」
    original = normalizeNewlines(contentMap.get(d.file) ?? '');

    const failed = failedMap.get(d.file);
    if (failed) {
      hooks.guard.attach(null);
      editor.appendChild(errorState(failed, () => void reloadDoc(d.file)));
      return;
    }

    const st = statMap.get(d.file);
    const tokens = st && typeof st.tokens === 'number' ? st.tokens : approxTokens(original);

    const head = el('div', { class: 'row' });
    head.appendChild(el('h3', { style: 'margin:0' }, esc(d.label)));
    head.appendChild(el('span', { class: 'muted mono', style: 'font-size:12px' }, esc(d.file)));
    head.appendChild(
      el('span', { class: 'muted mono', style: 'font-size:12px;margin-left:auto' }, esc(`约 ${tokens} tokens`)),
    );
    editor.appendChild(head);

    if (d.file === DREAMS_FILE) {
      const warn = note('这份由整理流程维护，手改可能在下次整理时被覆盖。', 'warn');
      warn.style.marginTop = '8px';
      editor.appendChild(warn);
    }

    const jumpRow = d.file === 'tools.md' ? el('div', { class: 'doc-jump' }) : null;
    if (jumpRow) editor.appendChild(jumpRow);

    const ta = el('textarea', {
      rows: '12',
      style: 'font-family:var(--mono);margin-top:12px;flex:1 1 auto;min-height:180px;resize:none',
    });
    ta.value = original;
    ta.setAttribute('spellcheck', 'false');
    editor.appendChild(ta);

    if (jumpRow) {
      let activeIdx = -1;
      let signature = '';
      const paintJump = (): void => {
        const sections = parseToolSections(ta.value);
        const sig = sections.map((s) => s.title).join('\n');
        if (sig === signature) return;
        signature = sig;
        if (activeIdx >= sections.length) activeIdx = -1;
        jumpRow.replaceChildren();
        jumpRow.style.display = sections.length ? '' : 'none';
        if (!sections.length) return;
        jumpRow.appendChild(el('span', { class: 'muted', style: 'font-size:12px' }, '跳到分节'));
        sections.forEach((s, i) => {
          const chip = el('button', { class: `chip${i === activeIdx ? ' active' : ''}`, type: 'button', title: s.title }, esc(s.title));
          chip.addEventListener('click', () => {
            const fresh = parseToolSections(ta.value)[i];
            if (!fresh) return;
            activeIdx = i;
            for (const b of jumpRow.querySelectorAll('.chip')) b.classList.toggle('active', b === chip);
            scrollTextareaToLine(ta, fresh.start, fresh.end);
          });
          jumpRow.appendChild(chip);
        });
      };
      ta.addEventListener('input', paintJump);
      paintJump();
    }

    const row = el('div', { class: 'row', style: 'margin-top:12px' });
    const save = button('保存', 'primary', () => void saveDoc());
    const revert = button('放弃修改', 'ghost', () => {
      ta.value = original;
      sync();
    });
    const meter = el('span', { class: 'muted mono', style: 'font-size:12px;margin-left:auto' });
    row.appendChild(save);
    row.appendChild(revert);
    row.appendChild(meter);
    editor.appendChild(row);
    editor.appendChild(note('保存前会先给你看改了什么；保存是整份替换，代理不会自动备份旧内容。'));

    area = ta;
    saveBtn = save;
    // 把「有没有没保存的修改」登记给页面级守卫：文档列表、注入顺序条、分段切换三条路共用它。
    // 编辑器一旦被换掉或整页被摘出文档（isConnected 为假）就自动算「没改动」，不会拦着用户导航。
    hooks.guard.attach(() => area !== null && area.isConnected && area.value !== original);

    function sync(): void {
      const changed = ta.value !== original;
      save.disabled = !changed;
      revert.disabled = !changed;
      meter.textContent = `约 ${approxTokens(ta.value)} tokens · ${ta.value.length} 字`;
    }
    ta.addEventListener('input', sync);
    sync();
  }

  async function openDoc(file: string): Promise<void> {
    if (file === current) return;
    // 走页面级守卫：与注入顺序条跳转、分段切换是同一个判断、同一个确认弹窗
    if (!(await hooks.guard.confirm(`换到「${docByFile(file).label}」`))) return;
    current = file;
    hooks.onFile?.(current);
    paintSide();
    paintEditor();
  }

  async function reloadDoc(file: string): Promise<void> {
    const r = await safeApi<DocDetail>(`/v1/admin/identity/${encodeURIComponent(file)}`);
    const content = r.data?.content;
    if (r.ok && typeof content === 'string') {
      failedMap.delete(file);
      contentMap.set(file, content);
    } else {
      failedMap.set(file, r);
    }
    paintSide();
    paintEditor();
  }

  async function saveDoc(): Promise<void> {
    const d = docByFile(current);
    const ta = area;
    const save = saveBtn;
    if (!ta || !save) return;
    const next = ta.value;
    if (next === original) return;

    const rows = collapseContext(lineDiff(original, next));
    const added = rows.filter((r) => r.kind === 'add').length;
    const removed = rows.filter((r) => r.kind === 'del').length;

    const box = el('div');
    const head = note(
      `保存会用下面的内容整份替换 ${d.file}：新增 ${added} 行、删除 ${removed} 行。代理不会自动备份旧内容，保存后没法在这里找回。`,
      'warn',
    );
    head.style.marginBottom = '10px';
    box.appendChild(head);
    box.appendChild(renderDiff(rows));

    const ok = await modal({
      title: `确认保存「${d.label}」`,
      body: box,
      confirmLabel: '确认保存',
      cancelLabel: '取消',
      danger: true,
    });
    if (!ok) return;

    save.disabled = true;
    save.textContent = '保存中…';
    const res = await safeApi<{ ok?: boolean; chars?: number }>(`/v1/admin/identity/${encodeURIComponent(d.file)}`, 'PUT', {
      content: next,
      mode: 'replace',
    });
    if (!res.ok || res.data?.ok === false) {
      toast(res.error || '保存失败', { error: true });
      save.textContent = '保存';
      if (area === ta) {
        save.disabled = ta.value === original;
      }
      return;
    }

    contentMap.set(d.file, next);
    original = next;
    // token 数以服务端为准；取不到就退回本地的粗估
    const again = await safeApi<IdentityList>('/v1/admin/identity');
    if (again.ok) {
      statMap.clear();
      for (const s of again.data?.stats ?? []) {
        if (s && typeof s.file === 'string') statMap.set(s.file, s);
      }
    } else {
      statMap.set(d.file, { file: d.file, chars: next.length, tokens: approxTokens(next) });
    }
    toast(
      d.file === DREAMS_FILE ? '已保存。这份不参与统一提示词整理。' : '已保存，代理稍后会自动重新整理统一提示词。',
    );
    paintSide();
    paintEditor();
  }

  hooks.onFile?.(current);
  paintSide();
  paintEditor();
}

async function renderUnified(body: HTMLElement, hooks: PageHooks): Promise<void> {
  const stale = (): boolean => hooks.run.stale();
  /** 重试 / 重新生成：换一个新的渲染身份重新来过。 */
  const rerender = (): void => {
    const next = renewHooks(hooks);
    fire(() => renderUnified(body, next), body, next.run.stale);
  };

  // 先看这次渲染还作不作数：过期了就一个节点都别碰，
  // 否则会把当前内容区换成一块永远没人接手的骨架屏。
  if (stale()) return;
  body.replaceChildren(skeleton('detail', 6));

  const r = await safeApi<PromptsInfo>('/v1/admin/prompts');
  if (stale()) return;
  if (!r.ok) {
    body.replaceChildren(errorState(r, rerender));
    return;
  }

  const info = r.data ?? {};
  const captures = info.captures ?? {};
  const ends = Object.keys(captures).sort();

  body.replaceChildren();
  body.appendChild(note('统一提示词只管"手和环境"，人格与记忆不在这里。'));

  const wrap = el('div', { class: 'split', style: 'grid-template-columns:1fr 1fr' });
  const left = card('各 agent 被截取到的系统提示词');
  const right = card('当前的统一提示词');
  wrap.appendChild(left);
  wrap.appendChild(right);
  body.appendChild(wrap);

  if (!ends.length) {
    left.appendChild(emptyState('还没有截取记录。agent 第一次跟它说话之后，这里会出现那个 agent 的系统提示词。'));
  }
  for (const end of ends) {
    const rec: CaptureRec = captures[end] ?? {};
    const block = el('div', { style: 'margin-bottom:12px' });
    const head = el('div', { class: 'row' });
    head.appendChild(badge(end));
    head.appendChild(
      el(
        'span',
        { class: 'muted', style: 'font-size:12px' },
        esc(rec.capturedAt ? `截取于 ${fmtTime(rec.capturedAt)}` : '截取时间未知'),
      ),
    );
    head.appendChild(
      el(
        'span',
        { class: 'muted mono', style: 'font-size:12px;margin-left:auto' },
        esc(`约 ${approxTokens(rec.content || '')} tokens`),
      ),
    );
    block.appendChild(head);
    const pre = el('div', { class: 'pre', style: 'margin-top:8px;max-height:140px' });
    pre.textContent = rec.content || '';
    block.appendChild(pre);
    const analyzeBtn = button('分析并提取保存段', 'ghost');
    analyzeBtn.style.marginTop = '8px';
    analyzeBtn.style.fontSize = '12px';
    analyzeBtn.style.padding = '3px 9px';
    const analyzeHost = el('div');
    block.appendChild(analyzeBtn);
    block.appendChild(analyzeHost);
    analyzeBtn.addEventListener('click', () => void runAnalyze(end, rec.software || '', analyzeBtn, analyzeHost));
    left.appendChild(block);
  }

  async function runAnalyze(
    end: string,
    software: string,
    btn: HTMLButtonElement,
    host: HTMLElement,
  ): Promise<void> {
    btn.disabled = true;
    btn.textContent = '分析中…';
    host.replaceChildren(skeleton('detail', 2));
    const res = await safeApi<AnalyzeResult>('/v1/admin/prompts/analyze', 'POST', { end });
    if (stale()) return;
    btn.disabled = false;
    btn.textContent = '重新分析并提取';
    host.replaceChildren();
    if (!res.ok || res.data?.error) {
      host.appendChild(note(res.data?.error || res.error || '分析失败', 'err'));
      return;
    }
    const segments = Array.isArray(res.data?.segments) ? res.data!.segments! : [];
    if (!segments.length) {
      host.appendChild(note('没有分析出可保存的段落。'));
      return;
    }
    const box = el('div', { class: 'card', style: 'margin-top:10px;padding:10px' });
    const rows: Array<{ check: HTMLInputElement; ta: HTMLTextAreaElement }> = [];
    for (const seg of segments) {
      const row = el('div', { style: 'margin-top:8px' });
      const head = el('div', { class: 'row', style: 'align-items:center;gap:6px;flex-wrap:wrap' });
      const check = el('input', { type: 'checkbox' });
      check.checked = seg.keep !== false;
      head.appendChild(check);
      head.appendChild(el('span', { class: 'tag' }, esc(seg.label || '段落')));
      if (seg.zh && seg.zh !== seg.text) {
        head.appendChild(el('span', { class: 'muted', style: 'font-size:11.5px' }, esc(seg.zh.slice(0, 120))));
      }
      row.appendChild(head);
      const ta = el('textarea', { rows: '2', spellcheck: 'false' });
      ta.style.width = '100%';
      ta.style.marginTop = '4px';
      ta.style.fontSize = '12px';
      ta.value = String((seg.rewrite && seg.rewrite.trim()) || seg.text || '');
      row.appendChild(ta);
      rows.push({ check, ta });
      box.appendChild(row);
    }
    const out = el('div', { style: 'margin-top:8px' });
    const save = button('保存为已确认段落', 'primary');
    save.addEventListener('click', async () => {
      const parts = rows
        .filter((r) => r.check.checked)
        .map((r) => r.ta.value.trim())
        .filter(Boolean);
      if (!parts.length) {
        out.replaceChildren(note('至少勾选并填写一段再保存。', 'err'));
        return;
      }
      const header = `## ${end} 端${software ? `（客户端：${software}）` : ''}\n\n`;
      save.disabled = true;
      save.textContent = '保存中…';
      const put = await safeApi(`/v1/admin/prompts/keep?end=${encodeURIComponent(end)}`, 'PUT', {
        end,
        content: header + parts.join('\n\n'),
      });
      if (stale()) return;
      save.disabled = false;
      save.textContent = '保存为已确认段落';
      if (!put.ok) {
        out.replaceChildren(note(put.error || '保存失败', 'err'));
        return;
      }
      toast('已保存到「已确认保存的段落」');
      rerender();
    });
    box.appendChild(save);
    box.appendChild(out);
    host.appendChild(box);
  }

  const meta = info.meta ?? null;
  const unified = info.unified || '';
  const toolsManaged = info.source === 'tools';
  right.appendChild(
    el(
      'div',
      { class: 'muted', style: 'font-size:12px' },
      toolsManaged
        ? '来自核心文档 tools.md（按接入的软件分节记录，引导/导入流程维护）'
        : esc(meta?.generatedAt ? `生成于 ${fmtTime(meta.generatedAt)}` : '还没有生成过'),
    ),
  );
  if (unified.trim()) {
    const pre = el('div', { class: 'pre', style: 'margin-top:10px' });
    pre.textContent = unified;
    right.appendChild(pre);
  } else {
    right.appendChild(emptyState('还没有生成过统一提示词。'));
  }
  const btnRow = el('div', { class: 'row', style: 'margin-top:12px' });
  if (toolsManaged) {
    btnRow.appendChild(note('tools.md 由接入/导入流程维护，这里的「重新生成」不会覆盖它；要改请到「它是谁」的软件提示词页签编辑。'));
  } else {
    const unifyBtn = button('重新生成', 'primary', () => void runUnify(unifyBtn));
    btnRow.appendChild(unifyBtn);
  }
  right.appendChild(btnRow);

  const keepCard = card('已确认保存的段落');
  body.appendChild(keepCard);
  if (!ends.length) {
    keepCard.appendChild(emptyState('还没有截取记录，所以也没有可确认保存的段落。'));
    return;
  }

  const keeps = await Promise.all(ends.map((end) => safeApi<KeepInfo>(`/v1/admin/prompts/keep?end=${encodeURIComponent(end)}`)));
  if (stale()) return;

  ends.forEach((end, i) => {
    const k = keeps[i];
    const block = el('div', { style: 'margin-bottom:14px' });
    const out = el('div');
    const head = el('div', { class: 'row' });
    head.appendChild(badge(end));
    const repBtn = button('生成替换提示词', 'ghost', () => void runReplacement(end, repBtn, out));
    repBtn.style.marginLeft = 'auto';
    head.appendChild(repBtn);
    block.appendChild(head);

    if (!k.ok) {
      block.appendChild(errorState(k));
    } else if (!(k.data?.content || '').trim()) {
      block.appendChild(note('这一端还没有确认保存任何段落。'));
    } else {
      const pre = el('div', { class: 'pre', style: 'margin-top:8px;max-height:140px' });
      pre.textContent = k.data?.content || '';
      block.appendChild(pre);
    }
    block.appendChild(out);
    keepCard.appendChild(block);
  });

  async function runUnify(btn: HTMLButtonElement): Promise<void> {
    btn.disabled = true;
    btn.textContent = '生成中…';
    const out = await safeApi<{ ok?: boolean; result?: UnifyResult }>('/v1/admin/prompts/unify', 'POST');
    // 这个请求最长能跑两分钟：用户要是已经切走，这次渲染就过期了，内容区归别人，一个节点都别碰
    if (stale()) return;
    btn.disabled = false;
    btn.textContent = '重新生成';
    if (!out.ok) {
      toast(out.error || '生成失败', { error: true });
      return;
    }
    const result = out.data?.result ?? {};
    if (result.error) {
      toast(`没有生成成功：${result.error}`, { error: true });
      return;
    }
    if (result.skipped === 'running') {
      toast('上一次生成还没跑完，稍后再试。');
      return;
    }
    if (result.skipped === 'unchanged') {
      toast('各端内容没有变化，不需要重新生成。');
      return;
    }
    if (result.skipped === 'empty') {
      toast('还没有可以整理的内容（各端都没有截取或确认的内容）。');
      return;
    }
    toast(result.note || '已重新生成');
    rerender();
  }

  async function runReplacement(end: string, btn: HTMLButtonElement, out: HTMLElement): Promise<void> {
    btn.disabled = true;
    btn.textContent = '生成中…';
    const res = await safeApi<ReplacementResult>('/v1/admin/prompts/replacement', 'POST', { end });
    // 过期了说明内容区已经被换掉，这个 out 早就不在页面上了
    if (stale()) return;
    btn.disabled = false;
    btn.textContent = '生成替换提示词';
    out.replaceChildren();

    if (!res.ok) {
      out.appendChild(errorState(res));
      return;
    }
    const data = res.data ?? {};
    if (data.error) {
      out.appendChild(note(data.error, 'err'));
      return;
    }
    const text = data.replacement || '';
    if (!text) {
      out.appendChild(note('这次没有生成出内容，稍后再试。', 'err'));
      return;
    }

    const box = el('div', { style: 'margin-top:10px' });
    box.appendChild(note('把下面这段填进这个 agent 客户端的系统提示词设置里，这一端以后就交给秘书阁统一管理。'));
    const pre = el('div', { class: 'pre', style: 'margin-top:8px;max-height:200px' });
    pre.textContent = text;
    box.appendChild(pre);
    const row = el('div', { class: 'row', style: 'margin-top:8px' });
    const copyBtn = button('复制这段', 'ghost');
    copyBtn.addEventListener('click', () => copyText(text, copyBtn));
    row.appendChild(copyBtn);
    box.appendChild(row);
    const adv = advanced('原来的提示词备份在哪');
    adv.body.appendChild(
      note(`替换之前，这个 agent 原来的系统提示词会先备份到数据目录的 prompts 文件夹里，文件名形如 backup-${end}-<时间>.md。`),
    );
    box.appendChild(adv.root);
    out.appendChild(box);
  }
}

export async function renderIdentity(host: HTMLElement, opts: { file?: string } = {}): Promise<void> {
  const root = el('div');
  root.appendChild(pageHeader('它是谁', '人格、身份、做事准则，以及它对外说的话'));
  const barHost = el('div');
  root.appendChild(barHost);
  const body = el('div');
  root.appendChild(body);

  // 同一次渲染里只认最后一次请求的结果，避免来回切换时旧结果盖掉新结果
  let activeRun = 0;
  const startRun = (): RunGate => {
    activeRun += 1;
    const id = activeRun;
    return { stale: () => id !== activeRun, renew: () => startRun() };
  };

  // 未保存修改的守卫：文档列表、注入顺序条跳转、分段切换三条路共用同一个判断和同一个确认。
  // 判断和确认都放在页面这一层，文档渲染器只负责登记自己当前编辑器脏不脏。
  let dirtyProbe: (() => boolean) | null = null;
  const guard: DirtyGuard = {
    attach: (probe) => {
      dirtyProbe = probe;
    },
    confirm: async (reason) => {
      if (!dirtyProbe?.()) return true;
      return modal({
        title: '放弃没保存的修改？',
        body: `还有没保存的修改，${reason}会把它们丢掉。`,
        confirmLabel: '放弃修改',
        cancelLabel: '继续编辑',
        danger: true,
      });
    },
  };

  // 外壳离开本页前也会问一次：与页内三条路共用同一个探针。
  // 必须在任何 await 之前同步登记（renderIdentity 本身没有 await，这里就是渲染开头）。
  // 探针只在编辑器还挂在文档里时才可能报脏——页面被换掉后一律报干净。
  setDirtyProbe(() => dirtyProbe?.() === true);

  const paintBar = (active: string): void => {
    barHost.replaceChildren(
      injectBar(active, (file) => {
        jump(file);
      }),
    );
  };

  let activeTab = 'docs';
  let navBusy = false;

  /**
   * 换掉内容区之前先过一遍未保存修改的确认。
   * 用户不点「放弃修改」就一个节点都不动；点了才清掉守卫、交给 go() 去重画。
   */
  const guarded = async (reason: string, go: () => void): Promise<void> => {
    if (navBusy) {
      // 上一次确认还没关：先把分段高亮恢复原位，别让键盘操作把高亮留在没去成的那个分段上
      tabs.set(activeTab);
      return;
    }
    navBusy = true;
    try {
      if (!(await guard.confirm(reason))) {
        tabs.set(activeTab);
        return;
      }
      guard.attach(null);
      go();
    } finally {
      navBusy = false;
    }
  };

  const jump = (file: string): void => {
    const label = MEMORY_FILES.includes(file) ? file : docByFile(file).label;
    void guarded(`换到「${label}」`, () => {
      if (MEMORY_FILES.includes(file)) {
        window.dispatchEvent(new CustomEvent('secretary-pavilion:navigate', { detail: { page: 'memory', file } }));
        return;
      }
      activeTab = 'docs';
      tabs.set('docs');
      const run = startRun();
      body.replaceChildren(skeleton('detail', 6));
      fire(() => renderDocs(body, file, { onFile: paintBar, run, guard }), body, run.stale);
    });
  };

  const tabs = segmented(
    [
      { key: 'docs', label: '核心文档' },
      { key: 'unified', label: '它对外说的话' },
    ],
    'docs',
    (key) => {
      const label = key === 'docs' ? '核心文档' : '它对外说的话';
      void guarded(`切到「${label}」`, () => {
        activeTab = key;
        const run = startRun();
        body.replaceChildren(skeleton('detail', 6));
        if (key === 'docs') {
          fire(() => renderDocs(body, undefined, { onFile: paintBar, run, guard }), body, run.stale);
        } else {
          fire(() => renderUnified(body, { run, guard }), body, run.stale);
        }
      });
    },
  );
  root.insertBefore(tabs.root, body);
  host.replaceChildren(root);

  const initial = DOCS.some((d) => d.file === opts.file) ? (opts.file as string) : DOCS[0].file;
  paintBar(initial);
  const first = startRun();
  body.replaceChildren(skeleton('detail', 6));
  fire(() => renderDocs(body, initial, { onFile: paintBar, run: first, guard }), body, first.stale);
}
