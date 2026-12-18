import { api, el, fmtTime } from '../shared.js';
import { errorState } from '../errors.js';
import { setDirtyProbe } from '../dirty.js';
import { illustration } from '../icons.js';
import {
  advanced,
  badge,
  bubble,
  button,
  card,
  drawer,
  emptyState,
  field,
  injectBar,
  modal,
  note,
  pageHeader,
  segmented,
  skeleton,
  toast,
  toggle,
} from '../ui.js';

// ---------------------------------------------------------------------------
// 服务端返回形状（对齐 server/src/routes/admin.js 与 consciousness/* 的实际输出）
// ---------------------------------------------------------------------------

type LongFile = 'USER.md' | 'MEMORY.md';

/** GET /v1/admin/consciousness/recall → recallSearch() 的命中行 */
interface RecallHit {
  id?: string;
  path?: string;
  source?: string; // 'sessions' | 'kb'
  startLine?: number;
  endLine?: number;
  text?: string;
  score?: number;
  via?: string; // 'vector' | 'fts' | 'fts-instr' | 'vector+fts' ...
  sessionId?: string;
  archived?: boolean;
  rel?: string;
  date?: string;
  line?: string;
}

/** openOriginal() 的返回 */
interface OriginalPayload {
  kind?: string; // 'session' | 'kb'
  sessionId?: string;
  archived?: boolean;
  deleted?: boolean;
  archive?: ArchiveInfo | null;
  events?: TranscriptEvent[];
  rel?: string;
  content?: string;
}

interface TranscriptEvent {
  seq?: number;
  type?: string;
  content?: string;
  createdAt?: number;
}

interface ArchiveInfo {
  sessionId?: string;
  reason?: string;
  archivedAt?: number;
  eventCount?: number;
  sourceBytes?: number;
  cold?: boolean;
}

interface RecallResponse {
  hits?: RecallHit[];
  memoryJudgement?: string;
  stats?: { vector?: number; fts?: number };
  original?: OriginalPayload | null;
}

/**
 * GET /v1/admin/memory/search → { query, hits }
 * 记忆引擎把两类命中混在一起返回（server/src/engines/builtin.js#recall）：
 *   - 索引分片：带 source（'sessions' | 'kb'）、sessionId / rel、date、line、text
 *   - 每日笔记行：只有 date / line / score，没有 source
 * 所以不能一律当「每日笔记」画。
 */
interface NoteHit {
  date?: string;
  line?: string;
  score?: number;
  source?: string; // 'sessions' | 'kb'（索引分片才有）
  text?: string;
  sessionId?: string;
  rel?: string;
}

interface SearchResponse {
  query?: string;
  hits?: NoteHit[];
}

/** POST /v1/admin/memory/remember → appendMemory() 的结果 */
interface RememberResult {
  ok?: boolean;
  error?: string;
  deduped?: boolean;
  superseded?: boolean;
  replacedLine?: string;
  evicted?: unknown;
  dropped?: unknown;
  entry?: string;
}

interface ApiLike {
  ok: boolean;
  status: number;
  data: unknown;
  error?: string;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** 跨页跳转只走事件总线，不 import 别的页面模块。 */
function jump(detail: { page: string; file?: string; sessionId?: string }): void {
  window.dispatchEvent(new CustomEvent('secretary-pavilion:navigate', { detail }));
}

import { isOkBody, responseError } from '../shared.js';

function bodyError(data: unknown): string {
  return responseError({ data });
}

function isBad(r: ApiLike): boolean {
  return !isOkBody(r);
}

function errResult(r: ApiLike): { ok: boolean; status: number; error?: string } {
  return { ok: false, status: r.status, error: bodyError(r.data) || r.error || `HTTP ${r.status}` };
}

import { approxTokens } from '../tokens.js';

function fmtSize(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function toList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x ?? '').trim()).filter(Boolean);
  if (typeof v === 'string' && v.trim()) return [v.trim()];
  return [];
}

function viaLabel(via?: string): string {
  const parts = String(via || '')
    .split('+')
    .filter(Boolean)
    .map((p) => (p === 'vector' ? '向量' : p === 'fts' ? '关键词' : p === 'fts-instr' ? '关键词（逐字）' : p));
  return parts.length ? parts.join('+') : '关键词';
}

/** 命中片段里的关键词高亮（服务端给的是纯文本，这里自己标）。 */
function highlight(text: string, query: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const raw = String(query || '')
    .split(/[\s,，。;；:：!！?？、]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 6);
  const set = new Set<string>();
  for (const t of raw) {
    set.add(t);
    if (t.length > 3) set.add(t.slice(0, 3));
  }
  const terms = [...set].sort((a, b) => b.length - a.length);
  if (!terms.length || !text) {
    frag.append(text);
    return frag;
  }
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  let last = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) frag.append(text.slice(last, idx));
    const mark = document.createElement('mark');
    mark.textContent = m[0];
    frag.append(mark);
    last = idx + m[0].length;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}

/** 列表上下键切换（只有列表项拿到焦点时生效）。 */
function arrowNav(host: HTMLElement, onPick: (btn: HTMLButtonElement) => void): void {
  host.addEventListener('keydown', (e) => {
    const key = (e as KeyboardEvent).key;
    if (key !== 'ArrowDown' && key !== 'ArrowUp') return;
    const items = Array.from(host.querySelectorAll<HTMLButtonElement>('button.list-item'));
    const idx = items.findIndex((b) => b === document.activeElement);
    if (idx < 0) return;
    e.preventDefault();
    const next = key === 'ArrowDown' ? items[Math.min(items.length - 1, idx + 1)] : items[Math.max(0, idx - 1)];
    if (!next) return;
    next.focus();
    onPick(next);
  });
}

// ---------------------------------------------------------------------------
// 行级 diff（保存前确认用）
// ---------------------------------------------------------------------------

import { collapseContext as collapse, lineDiff, renderDiff } from '../diff.js';

// ---------------------------------------------------------------------------
// 找一找
// ---------------------------------------------------------------------------

function openOriginalDrawer(hit: RecallHit, original: OriginalPayload | null | undefined): void {
  const d = drawer('原文');
  const body = d.body;
  const o = original;
  if (!o || typeof o !== 'object') {
    body.appendChild(emptyState('没能取到原文。'));
    return;
  }

  if (o.kind === 'kb') {
    const head = el('div', { class: 'row' });
    head.appendChild(badge('知识库'));
    body.appendChild(head);
    const pathLine = el('div', { class: 'note mono', style: 'margin-top:8px' });
    pathLine.textContent = o.rel || hit.rel || '';
    body.appendChild(pathLine);
    const range = el('div', { class: 'note' });
    range.textContent = `命中位置：第 ${hit.startLine ?? '?'}–${hit.endLine ?? '?'} 行`;
    body.appendChild(range);
    const pre = el('div', { class: 'pre', style: 'margin-top:8px' });
    pre.textContent = o.content || '（这个文件是空的）';
    body.appendChild(pre);
    const actions = el('div', { class: 'row', style: 'margin-top:12px' });
    // 跳转前先关抽屉：否则遮罩和旧原文会盖在目标页上（外壳不会替我们关）
    actions.appendChild(
      button('到知识库里看', 'ghost', () => {
        d.close();
        jump({ page: 'kb', file: o.rel || hit.rel || '' });
      }),
    );
    body.appendChild(actions);
    return;
  }

  if (o.kind === 'session') {
    const head = el('div', { class: 'row' });
    head.appendChild(badge('会话'));
    if (o.archived || hit.archived) head.appendChild(badge('已归档'));
    body.appendChild(head);

    if (o.deleted) {
      body.appendChild(note('这段对话已经删掉了，原文只留在归档里。', 'warn'));
      const info = o.archive;
      if (info) {
        const kv = el('div', { class: 'note', style: 'margin-top:6px' });
        const when = info.archivedAt ? fmtTime(info.archivedAt) : '时间不详';
        kv.textContent = `归档于 ${when}，共 ${info.eventCount ?? 0} 条消息`;
        body.appendChild(kv);
      }
    } else {
      const events = o.events ?? [];
      const list = el('div', { style: 'margin-top:10px' });
      for (const ev of events) {
        const type = String(ev.type || '');
        const role = type === 'user' ? 'user' : type === 'assistant' ? 'assistant' : 'tool';
        const who = type === 'user' ? '你' : type === 'assistant' ? '它' : type || '事件';
        const when = ev.createdAt ? fmtTime(ev.createdAt) : `#${ev.seq ?? ''}`;
        list.appendChild(bubble(role, who, when, String(ev.content ?? '')));
      }
      if (!events.length) list.appendChild(emptyState('这段对话没有可显示的原文。'));
      body.appendChild(list);
    }

    const sid = o.sessionId || hit.sessionId;
    if (sid) {
      const actions = el('div', { class: 'row', style: 'margin-top:12px' });
      // 跳转前先关抽屉：否则遮罩和旧原文会盖在目标页上（外壳不会替我们关）
      actions.appendChild(
        button('到对话里看', 'ghost', () => {
          d.close();
          jump({ page: 'sessions', sessionId: sid });
        }),
      );
      body.appendChild(actions);
    }
    return;
  }

  body.appendChild(emptyState('没能取到原文。'));
}

function hitRow(hit: RecallHit, query: string, first: boolean, original: OriginalPayload | null | undefined): HTMLElement {
  const row = el('div', { class: 'list-item' });

  const head = el('div', { class: 'row' });
  head.appendChild(badge(hit.source === 'sessions' ? '会话' : '知识库'));
  if (hit.archived) head.appendChild(badge('已归档'));
  head.appendChild(badge(viaLabel(hit.via)));
  if (typeof hit.score === 'number') head.appendChild(badge(`相关度 ${hit.score.toFixed(3)}`));
  row.appendChild(head);

  const snippet = el('div', {
    style: 'margin:8px 0 6px;font-size:13px;line-height:1.65;white-space:pre-wrap;word-break:break-word;color:var(--text-2)',
  });
  snippet.appendChild(highlight(String(hit.text || hit.line || ''), query));
  row.appendChild(snippet);

  const where = el('div', { class: 'note mono' });
  where.textContent = hit.source === 'sessions' ? `对话 ${hit.sessionId || ''}` : String(hit.rel || hit.date || '');
  row.appendChild(where);

  const actions = el('div', { class: 'row', style: 'margin-top:8px' });
  if (first) {
    actions.appendChild(button('看原文', 'ghost', () => openOriginalDrawer(hit, original)));
  } else if (hit.sessionId) {
    actions.appendChild(
      button('到对话里看', 'ghost', () => {
        jump({ page: 'sessions', sessionId: hit.sessionId });
      }),
    );
  } else if (hit.rel) {
    actions.appendChild(button('到知识库里看', 'ghost', () => jump({ page: 'kb', file: hit.rel })));
  }
  if (actions.childElementCount) row.appendChild(actions);
  return row;
}

/** 这条命中到底是会话分片、知识库分片，还是每日笔记里的一行。 */
function searchHitKind(hit: NoteHit): 'session' | 'kb' | 'note' {
  const src = String(hit.source || '');
  if (src === 'sessions') return 'session';
  if (src === 'kb') return 'kb';
  // 没有 source 时按字段兜底：索引分片带 sessionId / rel，笔记行只有 date。
  if (hit.sessionId) return 'session';
  if (hit.rel) return 'kb';
  return 'note';
}

function searchHitBadge(hit: NoteHit): string {
  const kind = searchHitKind(hit);
  return kind === 'session' ? '会话' : kind === 'kb' ? '知识库' : '每日笔记';
}

function keywordRow(hit: NoteHit, query: string): HTMLElement {
  const row = el('div', { class: 'list-item' });
  const kind = searchHitKind(hit);
  const head = el('div', { class: 'row' });
  head.appendChild(badge(searchHitBadge(hit)));
  const where = el('span', { class: 'note mono' });
  where.textContent =
    kind === 'session' ? `对话 ${hit.sessionId || ''}` : kind === 'kb' ? String(hit.rel || '') : `[${hit.date || ''}]`;
  head.appendChild(where);
  row.appendChild(head);

  const text = el('div', {
    style: 'margin:6px 0 0;font-size:13px;line-height:1.65;white-space:pre-wrap;word-break:break-word;color:var(--text-2)',
  });
  text.appendChild(highlight(String(hit.line || hit.text || ''), query));
  row.appendChild(text);

  const actions = el('div', { class: 'row', style: 'margin-top:8px' });
  if (kind === 'session' && hit.sessionId) {
    actions.appendChild(
      button('到对话里看', 'ghost', () => {
        jump({ page: 'sessions', sessionId: hit.sessionId });
      }),
    );
  } else if (kind === 'kb' && hit.rel) {
    actions.appendChild(button('到知识库里看', 'ghost', () => jump({ page: 'kb', file: hit.rel })));
  }
  if (actions.childElementCount) row.appendChild(actions);
  return row;
}

async function renderFind(body: HTMLElement): Promise<void> {
  const wrap = el('div');

  const input = el('input', { type: 'text', placeholder: '用一句话问，比如：我喜欢什么' });
  input.style.flex = '1';
  input.style.minWidth = '240px';
  const runBtn = button('查找', 'primary', () => void run());
  const row = el('div', { class: 'row' });
  row.append(input, runBtn);
  const qField = field('想找什么', row, { hint: '默认同时用语义和关键词找。' });
  wrap.appendChild(qField.root);

  const adv = advanced('高级');
  let keywordOnly = false;
  const kwToggle = toggle(
    false,
    (next) => {
      keywordOnly = next;
      if (input.value.trim()) void run();
      else idle();
    },
    '仅关键词（每日笔记）',
  );
  const topKInput = el('input', { type: 'number', min: '1', max: '20', step: '1' });
  topKInput.value = '8';
  const topKField = field('返回条数上限（1–20）', topKInput);
  const statsLine = el('div', { class: 'note' });
  adv.body.append(kwToggle, topKField.root, statsLine);
  wrap.appendChild(adv.root);

  const resultHost = el('div');
  wrap.appendChild(resultHost);
  body.replaceChildren(wrap);

  const idle = (): void => {
    resultHost.replaceChildren(
      emptyState('输入一句话再查，比如：我喜欢什么。', undefined, { art: illustration('search') }),
    );
    statsLine.textContent = '';
  };
  idle();

  input.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') void run();
  });
  topKInput.addEventListener('change', () => {
    const n = Math.min(20, Math.max(1, Math.round(Number(topKInput.value) || 8)));
    topKInput.value = String(n);
    if (input.value.trim()) void run();
  });

  let token = 0;

  async function run(): Promise<void> {
    const query = input.value.trim();
    if (!query) {
      qField.setError('先写一句要找什么。');
      idle();
      return;
    }
    qField.setError('');
    const mine = (token += 1);
    resultHost.replaceChildren(skeleton('detail', 5));
    runBtn.disabled = true;
    try {
      if (keywordOnly) {
        const r = await api<SearchResponse>(`/v1/admin/memory/search?q=${encodeURIComponent(query)}&limit=12`);
        if (mine !== token) return;
        if (isBad(r)) {
          resultHost.replaceChildren(errorState(errResult(r), () => void run()));
          return;
        }
        const hits = r.data?.hits ?? [];
        statsLine.textContent = `仅关键词：最多 12 条；会话、知识库和每日笔记都会翻到，按来源标在每条上面。`;
        if (!hits.length) {
          resultHost.replaceChildren(
            emptyState('会话、知识库和每日笔记里都没找到。换个说法试试。', undefined, {
              art: illustration('search'),
            }),
          );
          return;
        }
        const list = el('div', { class: 'list' });
        for (const hit of hits) list.appendChild(keywordRow(hit, query));
        resultHost.replaceChildren(list);
        return;
      }

      const topK = Math.min(20, Math.max(1, Math.round(Number(topKInput.value) || 8)));
      const r = await api<RecallResponse>(
        `/v1/admin/consciousness/recall?q=${encodeURIComponent(query)}&topK=${topK}&open=1`,
      );
      if (mine !== token) return;
      if (isBad(r)) {
        resultHost.replaceChildren(errorState(errResult(r), () => void run()));
        return;
      }
      const data = r.data;
      const hits = data?.hits ?? [];
      statsLine.textContent = `向量命中 ${data?.stats?.vector ?? 0} 条 · 关键词命中 ${data?.stats?.fts ?? 0} 条`;
      if (!hits.length) {
        resultHost.replaceChildren(
          emptyState('没找到。换个说法试试，或打开「高级」改成仅关键词。', {
            label: '改成仅关键词',
            onClick: () => kwToggle.click(),
          }),
        );
        return;
      }

      const cols = el('div', {
        style: 'display:grid;grid-template-columns:minmax(0,1fr) 280px;gap:14px;align-items:start',
      });
      const list = el('div', { class: 'list' });
      hits.forEach((hit, i) => list.appendChild(hitRow(hit, query, i === 0, data?.original)));
      cols.appendChild(list);

      const judgement = String(data?.memoryJudgement || '').trim();
      if (judgement) {
        const side = card('它当时的判断');
        const pre = el('div', { class: 'pre' });
        pre.textContent = judgement;
        side.appendChild(pre);
        side.appendChild(note('这是它自己写下的结论，不参与排序。'));
        cols.appendChild(side);
      } else {
        cols.style.gridTemplateColumns = 'minmax(0,1fr)';
      }
      resultHost.replaceChildren(cols);
    } finally {
      if (mine === token) runBtn.disabled = false;
    }
  }
}

// ---------------------------------------------------------------------------
// 每日记忆
// ---------------------------------------------------------------------------

async function renderDaily(body: HTMLElement): Promise<void> {
  const wrap = el('div');
  wrap.appendChild(note('每天自动写；夜间整理会把重要的提升到长期记忆。'));
  const host = el('div');
  wrap.appendChild(host);
  body.replaceChildren(wrap);
  host.replaceChildren(skeleton('list', 5));

  const r = await api<{ dates?: string[] }>('/v1/admin/memory/notes');
  if (isBad(r)) {
    host.replaceChildren(errorState(errResult(r), () => void renderDaily(body)));
    return;
  }
  const dates = (r.data?.dates ?? []).slice().sort().reverse();
  if (!dates.length) {
    host.replaceChildren(emptyState('还没有每日记忆。聊几句就有了。'));
    return;
  }

  const split = el('div', { class: 'split', style: 'margin-top:12px' });
  const side = el('div', { class: 'side list' });
  const detail = el('div');
  split.append(side, detail);
  host.replaceChildren(split);

  let token = 0;

  async function loadDay(date: string): Promise<void> {
    const mine = (token += 1);
    detail.replaceChildren(skeleton('text', 4));
    const res = await api<{ date?: string; content?: string }>(`/v1/admin/memory/notes/${encodeURIComponent(date)}`);
    if (mine !== token) return;
    if (isBad(res)) {
      detail.replaceChildren(errorState(errResult(res), () => void loadDay(date)));
      return;
    }
    const pre = el('div', { class: 'pre' });
    pre.textContent = res.data?.content || '（这一天没有内容）';
    detail.replaceChildren(pre);
  }

  const pick = (date: string): void => {
    for (const b of Array.from(side.children)) b.classList.toggle('active', (b as HTMLElement).dataset.name === date);
    void loadDay(date);
  };

  for (const date of dates) {
    const item = el('button', { class: 'list-item', type: 'button', style: 'width:100%;text-align:left' });
    item.dataset.name = date;
    item.textContent = date;
    item.addEventListener('click', () => pick(date));
    side.appendChild(item);
  }
  arrowNav(side, (btn) => pick(btn.dataset.name || ''));
  pick(dates[0]);
}

// ---------------------------------------------------------------------------
// 项目
// ---------------------------------------------------------------------------

async function renderProjects(body: HTMLElement): Promise<void> {
  const wrap = el('div');
  const host = el('div');
  wrap.appendChild(host);
  body.replaceChildren(wrap);
  host.replaceChildren(skeleton('list', 4));

  const r = await api<{ provider?: string; items?: Array<{ name?: string; size?: number }> }>(
    '/v1/admin/consciousness/projects',
  );
  if (isBad(r)) {
    host.replaceChildren(errorState(errResult(r), () => void renderProjects(body)));
    return;
  }
  const items = (r.data?.items ?? []).filter((it) => Boolean(it?.name));
  if (!items.length) {
    host.replaceChildren(emptyState('还没有项目档案。'));
    return;
  }

  const split = el('div', { class: 'split' });
  const side = el('div', { class: 'side list' });
  const detail = el('div');
  split.append(side, detail);
  host.replaceChildren(split);

  let token = 0;

  async function loadOne(name: string): Promise<void> {
    const mine = (token += 1);
    detail.replaceChildren(skeleton('text', 4));
    const res = await api<{ name?: string; content?: string }>(
      `/v1/admin/consciousness/project?name=${encodeURIComponent(name)}`,
    );
    if (mine !== token) return;
    if (isBad(res)) {
      detail.replaceChildren(errorState(errResult(res), () => void loadOne(name)));
      return;
    }
    const pre = el('div', { class: 'pre' });
    pre.textContent = res.data?.content || '（这个档案是空的）';
    detail.replaceChildren(pre);
  }

  const pick = (name: string): void => {
    for (const b of Array.from(side.children)) b.classList.toggle('active', (b as HTMLElement).dataset.name === name);
    void loadOne(name);
  };

  for (const it of items) {
    const name = String(it.name);
    const item = el('button', { class: 'list-item', type: 'button', style: 'width:100%;text-align:left' });
    item.dataset.name = name;
    const line = el('div', { class: 'row' });
    const label = el('span', { style: 'flex:1' });
    label.textContent = name;
    const size = el('span', { class: 'note mono' });
    size.textContent = fmtSize(Number(it.size ?? 0));
    line.append(label, size);
    item.appendChild(line);
    item.addEventListener('click', () => pick(name));
    side.appendChild(item);
  }
  arrowNav(side, (btn) => pick(btn.dataset.name || ''));
  pick(String(items[0].name));
}

// ---------------------------------------------------------------------------
// 长期记忆（USER.md / MEMORY.md 两个编辑器 + 手动记一条）
// ---------------------------------------------------------------------------

/** 未保存的编辑内容跨重绘保留：{ base=服务端原文, text=框里的内容 } */
interface Draft {
  base: string;
  text: string;
}

async function renderLong(
  body: HTMLElement,
  file?: string,
  onFile?: (f: LongFile) => void,
  drafts: Map<LongFile, Draft> = new Map(),
): Promise<void> {
  let current: LongFile = file === 'USER.md' ? 'USER.md' : 'MEMORY.md';

  const wrap = el('div');
  const seg = segmented(
    [
      { key: 'USER.md', label: '关于你（USER.md）' },
      { key: 'MEMORY.md', label: '长期记忆（MEMORY.md）' },
    ],
    current,
    (key) => {
      current = key === 'USER.md' ? 'USER.md' : 'MEMORY.md';
      onFile?.(current);
      void loadEditor();
    },
  );
  wrap.appendChild(seg.root);

  const editorHost = el('div');
  wrap.appendChild(editorHost);
  wrap.appendChild(note('一条一事、不写推导；写入前自动查重；超过上限会淘汰最旧的一条。'));

  const manual = el('div', { style: 'margin-top:14px' });
  wrap.appendChild(manual);
  body.replaceChildren(wrap);

  let token = 0;

  async function loadEditor(): Promise<void> {
    const target = current;
    const mine = (token += 1);
    editorHost.replaceChildren(skeleton('text', 6));
    const r = await api<{ file?: string; content?: string; editable?: boolean }>(
      `/v1/admin/identity/${encodeURIComponent(target)}`,
    );
    if (mine !== token) return;
    if (isBad(r)) {
      editorHost.replaceChildren(errorState(errResult(r), () => void loadEditor()));
      return;
    }
    paintEditor(target, r.data?.content ?? '');
  }

  function paintEditor(targetFile: LongFile, server: string): void {
    // 有未保存改动时保留框里的内容，把对照基准换成服务端最新原文。
    // 基准换了就等于「文件在用户脚下动了」，必须明说，不能悄悄换。
    const prev = drafts.get(targetFile);
    const prevText = prev && prev.text !== prev.base ? prev.text : null;
    const diverged = prev !== undefined && prevText !== null && prev.base !== server;
    const draft: Draft = prevText !== null ? { base: server, text: prevText } : { base: server, text: server };
    drafts.set(targetFile, draft);

    const box = card(targetFile === 'USER.md' ? '关于你（USER.md）' : '长期记忆（MEMORY.md）');

    const meta = el('div', { class: 'row', style: 'margin-bottom:8px' });
    const tokens = el('span', { class: 'tag mono' });
    meta.appendChild(tokens);
    box.appendChild(meta);
    box.appendChild(note('每轮对话都会注入模型。'));

    // 服务端原文变了而框里还有未保存改动：写在输入框上面，说清楚发生了什么、保存会怎样、去哪核对。
    const warnHost = el('div');
    let divergedNow = diverged;
    if (divergedNow) {
      const w = note(
        `${targetFile} 在你离开的这段时间被改过了（夜间整理、聊天里让它「记住…」，或下面的「手动记一条」都会写它）。` +
          `框里还是你走之前的内容，保存会用它整份替换服务端现在的版本，被替换掉的内容找不回来。` +
          `点「保存」会先给你看差异，先核对再决定。`,
        'warn',
      );
      w.style.marginTop = '8px';
      warnHost.appendChild(w);
    }
    box.appendChild(warnHost);

    const ta = el('textarea', { rows: '14', spellcheck: 'false', style: 'margin-top:8px' });
    ta.value = draft.text;
    box.appendChild(ta);

    const errLine = el('div', { class: 'field-err' });
    const actions = el('div', { class: 'row', style: 'margin-top:10px' });
    const save = button('保存', 'primary', () => void saveNow());
    const revert = button('放弃改动', 'ghost', () => {
      ta.value = draft.base;
      divergedNow = false;
      warnHost.replaceChildren();
      sync();
    });
    actions.append(save, revert);
    box.append(actions, errLine);

    function sync(): void {
      draft.text = ta.value;
      tokens.textContent = `约 ${approxTokens(ta.value)} token`;
      save.disabled = ta.value === draft.base;
      errLine.textContent = '';
    }

    async function saveNow(): Promise<void> {
      const nextText = ta.value;
      if (nextText === draft.base) return;
      const rows = collapse(lineDiff(draft.base, nextText));
      const added = rows.filter((x) => x.kind === 'add').length;
      const removed = rows.filter((x) => x.kind === 'del').length;
      const bodyEl = el('div');
      bodyEl.appendChild(
        note(`保存会把 ${targetFile} 整份替换成下面这份：新增 ${added} 行、删除 ${removed} 行。`, 'warn'),
      );
      if (divergedNow) {
        bodyEl.appendChild(
          note('服务端在你离开期间改过这个文件：下面标成「-」的行就是服务端新写的内容，保存后它们会一起消失。', 'warn'),
        );
      }
      bodyEl.appendChild(
        note(
          '这个文件每轮对话都会注入模型，改完立刻生效。这一步没有撤销，服务端不保留旧版本，被替换掉的内容找不回来。',
          'err',
        ),
      );
      bodyEl.appendChild(note('想留退路：先把框里的文字复制出去，再回来点保存。'));
      bodyEl.appendChild(renderDiff(rows));
      const ok = await modal({
        title: `整份替换 ${targetFile}？`,
        body: bodyEl,
        confirmLabel: '整份替换',
        cancelLabel: '再想想',
        danger: true,
      });
      if (!ok) return;

      save.disabled = true;
      save.textContent = '保存中…';
      const r = await api<{ ok?: boolean; file?: string; chars?: number }>(
        `/v1/admin/identity/${encodeURIComponent(targetFile)}`,
        'PUT',
        { content: nextText, mode: 'replace' },
      );
      if (isBad(r)) {
        save.textContent = '保存';
        save.disabled = false;
        errLine.textContent = bodyError(r.data) || r.error || `保存没成功（HTTP ${r.status}）`;
        return;
      }
      draft.base = nextText;
      draft.text = nextText;
      divergedNow = false;
      warnHost.replaceChildren();
      save.textContent = '保存';
      sync();
      toast('已保存');
    }

    ta.addEventListener('input', sync);
    sync();
    editorHost.replaceChildren(box);
  }

  // ---- 手动记一条 ----
  let target: LongFile = 'MEMORY.md';
  const manualBox = card('手动记一条');
  const input = el('input', { type: 'text', placeholder: '一句话，一条只记一件事' });
  const targetSeg = segmented(
    [
      { key: 'MEMORY.md', label: '长期记忆' },
      { key: 'USER.md', label: '关于你' },
    ],
    target,
    (key) => {
      target = key === 'USER.md' ? 'USER.md' : 'MEMORY.md';
    },
  );
  const feedback = el('div', { style: 'margin-top:10px' });
  const write = button('写入', 'primary', () => void submit());

  async function submit(): Promise<void> {
    const text = input.value.trim();
    const file = target;
    feedback.replaceChildren();
    if (!text) {
      feedback.appendChild(note('先写一条要记的内容。', 'err'));
      return;
    }
    write.disabled = true;
    write.textContent = '写入中…';
    const r = await api<RememberResult>('/v1/admin/memory/remember', 'POST', { text, file });
    write.disabled = false;
    write.textContent = '写入';

    const data = r.data;
    if (isBad(r) || !data) {
      feedback.appendChild(note(bodyError(r.data) || r.error || `写入没成功（HTTP ${r.status}）`, 'err'));
      return;
    }
    if (data.deduped) {
      feedback.appendChild(note('已存在相同条目（未重复写入）。', 'warn'));
      return;
    }
    input.value = '';
    if (data.superseded) {
      feedback.appendChild(note('已有相近的条目，已换成你刚写的这条更具体的。', 'ok'));
      if (data.replacedLine) {
        const old = el('div', { class: 'note' });
        old.textContent = `原条目：${data.replacedLine}`;
        feedback.appendChild(old);
      }
    } else {
      feedback.appendChild(note('已写入。', 'ok'));
    }
    const evicted = [...toList(data.evicted), ...toList(data.dropped)];
    if (evicted.length) {
      feedback.appendChild(note(`超过上限，为腾出空间淘汰了 ${evicted.length} 条：`, 'warn'));
      const ul = el('ul', { style: 'margin:4px 0 0 18px;padding:0' });
      for (const item of evicted) {
        const li = el('li', { class: 'note' });
        li.textContent = item;
        ul.appendChild(li);
      }
      feedback.appendChild(ul);
    }
    // 服务端那份已经变了：正在编辑这个文件就重新取原文（未保存的改动会保留）
    if (file === current) void loadEditor();
  }

  manualBox.append(input, el('div', { style: 'height:10px' }), targetSeg.root, el('div', { style: 'height:10px' }), write, feedback);
  manual.replaceChildren(manualBox);

  await loadEditor();
}

// ---------------------------------------------------------------------------
// 页面入口
// ---------------------------------------------------------------------------

export async function renderMemory(host: HTMLElement, opts: { file?: string } = {}): Promise<void> {
  const startFile: LongFile = opts.file === 'USER.md' ? 'USER.md' : 'MEMORY.md';
  const startTab = opts.file ? 'long' : 'find';

  const root = el('div');
  root.appendChild(pageHeader('它记得什么', '找东西、看每日记忆、手动记一条'));

  const barHost = el('div');
  root.appendChild(barHost);

  const body = el('div');
  let longFile: LongFile = startFile;
  const drafts = new Map<LongFile, Draft>();

  // 外壳离开本页前会问一次「有没有没保存的修改」。
  // 必须在任何 await 之前同步登记（本函数直到最后一行才有第一个 await）。
  // 草稿存在 drafts 里，页内换分段不会丢；页面一旦被换掉（root 不在文档里）
  // 就一律报干净——过期的探针绝不能拦住下一次导航。
  setDirtyProbe(() => {
    if (!root.isConnected) return false;
    for (const draft of drafts.values()) {
      if (draft.text !== draft.base) return true;
    }
    return false;
  });

  const paintBar = (): void => {
    barHost.replaceChildren(
      injectBar(longFile, (file) => {
        if (file === 'USER.md' || file === 'MEMORY.md') {
          longFile = file;
          paintBar();
          tabs.set('long');
          void renderLong(
            body,
            file,
            (f) => {
              longFile = f;
              paintBar();
            },
            drafts,
          );
        } else {
          jump({ page: 'identity', file });
        }
      }),
    );
  };

  const tabs = segmented(
    [
      { key: 'find', label: '找一找' },
      { key: 'daily', label: '每日记忆' },
      { key: 'long', label: '长期记忆' },
      { key: 'projects', label: '项目' },
    ],
    startTab,
    (key) => {
      body.replaceChildren(skeleton('detail', 6));
      void paint(key);
    },
  );
  root.appendChild(tabs.root);
  root.appendChild(body);
  host.replaceChildren(root);

  function paint(key: string): Promise<void> {
    if (key === 'find') return renderFind(body);
    if (key === 'daily') return renderDaily(body);
    if (key === 'long') {
      return renderLong(
        body,
        longFile,
        (f) => {
          longFile = f;
          paintBar();
        },
        drafts,
      );
    }
    return renderProjects(body);
  }

  paintBar();
  body.replaceChildren(skeleton('detail', 6));
  await paint(startTab);
}
