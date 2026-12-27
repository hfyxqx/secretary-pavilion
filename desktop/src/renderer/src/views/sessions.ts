import { api, clipOneLine, el, esc, fmtTime } from '../shared.js';
import {
  advanced,
  badge,
  bubble,
  button,
  card,
  emptyState,
  kvList,
  modal,
  note,
  pageHeader,
  segmented,
  setLoading,
  skeleton,
  timeline,
  toast,
  toggle,
} from '../ui.js';
import { errorState } from '../errors.js';
import { illustration } from '../icons.js';

/* ---------- 服务端返回的形状（对照 server/src/routes/sessions.js 与 admin.js） ---------- */

interface ToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface Message {
  id?: string;
  createdAt?: number;
  role?: string;
  content?: string;
  sourceEnd?: string;
  targetEnd?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

interface SessionItem {
  id: string;
  createdAt?: number;
  updatedAt?: number;
  messageCount?: number;
  ends?: string[];
  lastUser?: string;
  sessionKey?: string | null;
  archived?: boolean;
  pinned?: boolean;
  lastActivityAt?: number;
  kind?: string;
}

interface SessionMeta {
  sessionKey?: string | null;
  archived?: boolean;
  pinned?: boolean;
  kind?: string;
}

interface SessionDetail {
  session: {
    id?: string;
    createdAt?: number;
    updatedAt?: number;
    messages?: Message[];
    ends?: Record<string, unknown>;
  };
  meta: SessionMeta | null;
}

interface ApiLike {
  ok: boolean;
  status: number;
  data: any;
  error?: string;
}

interface SyncEndRow {
  id: string;
  name?: string;
  configured?: boolean;
  pending?: number;
  failed?: number;
  lastError?: string;
}

interface CleanupSummary {
  ok?: boolean;
  dryRun?: boolean;
  matched?: number;
  considered?: number;
  withJson?: number;
  withEvents?: number;
  withArchive?: number;
  kbFiles?: number;
  skippedPinned?: number;
  samples?: Array<{
    id?: string;
    title?: string;
    updatedAt?: number;
    events?: number;
    kbFiles?: number;
  }>;
  removed?: {
    sessionJson?: number;
    events?: number;
    nodes?: number;
    archives?: number;
    kbFiles?: number;
    indexSources?: number;
  };
  backupDir?: string;
  error?: string;
}

const PAGE_SIZE = 80;
const PREVIEW_CHARS = 200;

/* ---------- 小工具 ---------- */

function prettyJson(raw: unknown): string {
  const t = String(raw ?? '').trim();
  if (!t) return '';
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return t;
  }
}

/** 工具名形如 `phone__open_app` 或 `proxy__search`，拆成「端 + 工具名」。 */
function parseToolName(name: string): { end: string; tool: string } {
  if (!name) return { end: '', tool: '未知工具' };
  if (name.startsWith('proxy__')) return { end: '代理内置', tool: name.slice('proxy__'.length) };
  const m = /^([A-Za-z0-9_-]+?)__(.+)$/.exec(name);
  if (m) return { end: m[1].toLowerCase(), tool: m[2] };
  return { end: '', tool: name };
}

import { isOkBody, responseError } from '../shared.js';

const actionOk = (r: ApiLike): boolean => isOkBody(r);
const errText = (r: ApiLike): string => responseError(r);

/** 跨页跳转只走事件总线，不 import 别的页面模块。 */
function navigate(page: string): void {
  window.dispatchEvent(new CustomEvent('secretary-pavilion:navigate', { detail: { page } }));
}

/* ---------- 工具调用块 ---------- */

function toolBlock(call: ToolCall, time: string): { root: HTMLElement; setResult(raw: string): void } {
  const { end, tool } = parseToolName(call.function?.name || '');
  const who = end ? `工具 · ${tool} · ${end}` : `工具 · ${tool}`;
  const box = bubble('tool', who, time, '（还没有结果）');

  const details = el('details', { style: 'margin-top:6px' });
  details.appendChild(
    el('summary', { style: 'cursor:pointer;color:var(--accent);font-size:12px' }, '看完整入参和结果'),
  );
  const argsPre = el('div', { class: 'pre' });
  argsPre.textContent = `入参：\n${prettyJson(call.function?.arguments) || '（无）'}`;
  details.appendChild(argsPre);
  const resultPre = el('div', { class: 'pre', style: 'margin-top:6px' });
  resultPre.textContent = '结果：（还没有）';
  details.appendChild(resultPre);
  box.appendChild(details);

  const body = box.querySelector('.body') as HTMLElement | null;
  return {
    root: box,
    setResult(raw: string): void {
      const text = String(raw ?? '');
      if (body) body.textContent = clipOneLine(text, PREVIEW_CHARS) || '（结果为空）';
      resultPre.textContent = `结果：\n${prettyJson(text) || '（空）'}`;
    },
  };
}

/** 把消息数组拼成气泡流；`role: 'tool'` 的结果并进前面那条工具调用块。 */
function buildFlow(messages: Message[]): HTMLElement {
  const wrap = el('div');
  const slots = new Map<string, { setResult(raw: string): void }>();

  for (const m of messages) {
    const role = m.role || '';
    const time = fmtTime(m.createdAt);

    if (role === 'tool') {
      const slot = m.tool_call_id ? slots.get(m.tool_call_id) : undefined;
      if (slot) {
        slot.setResult(m.content || '');
        continue;
      }
      // 落单的工具结果（例如从归档恢复出来的会话）：单独成块
      const orphan = toolBlock({ function: { name: m.name || '工具' } }, time);
      orphan.setResult(m.content || '');
      wrap.appendChild(orphan.root);
      continue;
    }

    if (role === 'assistant') {
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const text = m.content || (calls.length ? '（只调用了工具，没有文字）' : '');
      wrap.appendChild(bubble('assistant', m.targetEnd ? `代理→${m.targetEnd}` : '代理', time, text));
      for (const c of calls) {
        const block = toolBlock(c, time);
        if (c.id) slots.set(c.id, block);
        wrap.appendChild(block.root);
      }
      continue;
    }

    if (role === 'user') {
      wrap.appendChild(bubble('user', `你（${m.sourceEnd || '未知端'}）`, time, m.content || ''));
      continue;
    }

    wrap.appendChild(bubble('tool', role || '其他', time, m.content || ''));
  }

  return wrap;
}

/* ---------- 页面 ---------- */

export async function renderSessions(host: HTMLElement, opts?: { sessionId?: string }): Promise<void> {
  const st = {
    sessions: [] as SessionItem[],
    filter: 'all',
    query: '',
    selectedId: opts?.sessionId || '',
    limit: PAGE_SIZE,
    token: 0,
  };

  const root = el('div');
  const backfillBtn = button('补推同步', 'ghost', () => void run(() => backfillSync(), backfillBtn));
  const cleanupBtn = button('清理', 'ghost', () => void openCleanup());
  const header = pageHeader('对话', '代理替你存下的完整对话，能查、能归档、能恢复', [backfillBtn, cleanupBtn]);
  const syncStatusBox = el('div', { style: 'display:flex;flex-direction:column;gap:8px' });
  const body = el('div');
  root.appendChild(header);
  root.appendChild(syncStatusBox);
  root.appendChild(body);

  const split = el('div', { class: 'split', style: 'grid-template-columns:320px 1fr' });
  const side = el('div', { class: 'side', style: 'display:flex;flex-direction:column;gap:10px' });
  const listBox = el('div', { class: 'list', style: 'flex:1;min-height:0;overflow-y:auto' });
  const detail = card();
  split.appendChild(side);
  split.appendChild(detail);

  const search = el('input', { type: 'search', placeholder: '搜首句或会话 ID' });
  let searchTimer: number | null = null;
  search.addEventListener('input', () => {
    st.query = search.value;
    if (searchTimer !== null) window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      searchTimer = null;
      renderList();
    }, 150);
  });

  const seg = segmented(
    [
      { key: 'all', label: '全部' },
      { key: 'active', label: '进行中' },
      { key: 'archived', label: '已归档' },
      { key: 'pinned', label: '固定' },
      { key: 'scheduled', label: '定时任务' },
    ],
    st.filter,
    (key) => {
      st.filter = key;
      renderList();
    },
  );
  seg.root.style.flexWrap = 'wrap';
  seg.root.style.marginBottom = '0';

  side.appendChild(search);
  side.appendChild(seg.root);
  side.appendChild(listBox);

  // 列表上下键切换（规格 §3.4 ListDetail）
  listBox.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = Array.from(listBox.querySelectorAll('button.list-item')) as HTMLButtonElement[];
    if (!items.length) return;
    e.preventDefault();
    const cur = items.findIndex((b) => b.getAttribute('data-id') === st.selectedId);
    const next = e.key === 'ArrowDown' ? Math.min(items.length - 1, cur + 1) : Math.max(0, cur - 1);
    const target = items[next];
    const id = target.getAttribute('data-id');
    if (!id) return;
    target.focus();
    void openDetail(id, true);
  });

  host.replaceChildren(root);

  let busy = false;
  async function run(fn: () => Promise<void>, btn?: HTMLButtonElement): Promise<void> {
    if (busy) return;
    busy = true;
    if (btn) setLoading(btn, '处理中…');
    try {
      await fn();
    } finally {
      if (btn) setLoading(btn, null);
      busy = false;
    }
  }

  function visible(): SessionItem[] {
    const q = st.query.trim().toLowerCase();
    return st.sessions.filter((s) => {
      if (st.filter === 'active' && s.archived) return false;
      if (st.filter === 'archived' && !s.archived) return false;
      if (st.filter === 'pinned' && !s.pinned) return false;
      if (st.filter === 'scheduled' && (s.kind || 'chat') === 'chat') return false;
      if (!q) return true;
      return (
        String(s.lastUser || '').toLowerCase().includes(q) || String(s.id).toLowerCase().includes(q)
      );
    });
  }

  /** 回到「全部」并清掉搜索词（空态里的出路按钮用）。 */
  function resetFilters(): void {
    st.query = '';
    st.filter = 'all';
    search.value = '';
    seg.set('all');
    renderList();
  }

  /**
   * 「定时任务」这一档在当前服务端上必然落空（session_nodes 的 kind 恒为 'chat'），
   * 所以空列表要给一句人话解释 + 一条出路，而不是把用户丢在一片空白里。
   */
  function scheduledEmpty(): HTMLElement {
    const box = el('div', { class: 'empty' });
    box.appendChild(el('div', {}, '目前没有定时任务会话。'));
    box.appendChild(
      el(
        'div',
        { style: 'margin-top:6px;font-size:12px' },
        '代理现在把每一条对话都记成普通聊天，所以这一栏暂时是空的；等定时任务接进来，会自动出现在这里。',
      ),
    );
    const back = button('看全部对话', 'ghost', resetFilters);
    back.style.marginTop = '10px';
    box.appendChild(back);
    return box;
  }

  function renderList(): void {
    const items = visible();
    if (!items.length) {
      // 「定时任务」那句解释只有在没有搜索词时才算数：搜索把结果筛空是另一回事，
      // 那时候说「代理把每一条对话都记成普通聊天」是在给一个假原因。
      if (st.filter === 'scheduled' && !st.query.trim()) {
        listBox.replaceChildren(scheduledEmpty());
        return;
      }
      listBox.replaceChildren(
        st.sessions.length
          ? emptyState('没有符合条件的对话。', { label: '清除筛选', onClick: resetFilters })
          : emptyState('还没有对话。'),
      );
      return;
    }

    const frag = document.createDocumentFragment();
    for (const s of items) {
      const item = el('button', {
        class: 'list-item',
        type: 'button',
        'data-id': s.id,
        style: 'display:block;width:100%;text-align:left;color:inherit;font-size:inherit',
      });
      if (s.id === st.selectedId) item.classList.add('active');

      item.appendChild(
        el(
          'div',
          {
            style:
              'font-size:13px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden',
          },
          esc(clipOneLine(s.lastUser || s.id, 160)),
        ),
      );
      item.appendChild(
        el(
          'div',
          { class: 'muted', style: 'font-size:12px;margin-top:4px' },
          esc(`${fmtTime(s.lastActivityAt || s.updatedAt)} · ${s.messageCount ?? 0} 条`),
        ),
      );

      const badges = el('div', { class: 'row', style: 'margin-top:6px;gap:6px' });
      for (const endId of s.ends || []) badges.appendChild(badge(endId));
      if (s.pinned) badges.appendChild(badge('固定', 'ok'));
      if (s.archived) badges.appendChild(badge('已归档', 'off'));
      if ((s.kind || 'chat') !== 'chat') badges.appendChild(badge('定时任务'));
      if (badges.childElementCount) item.appendChild(badges);

      item.addEventListener('click', () => void openDetail(s.id, true));
      frag.appendChild(item);
    }
    listBox.replaceChildren(frag);
  }

  /** 只切换选中态，不重建列表（避免把错误态/空态冲掉）。 */
  function highlight(): void {
    for (const node of Array.from(listBox.children)) {
      node.classList.toggle('active', node.getAttribute('data-id') === st.selectedId);
    }
  }

  function renderPlaceholder(): void {
    detail.replaceChildren(emptyState('从左边选一条对话，看看TA都说了什么。'));
  }

  function renderDetail(data: SessionDetail, id: string): void {
    const session = data.session;
    const item = st.sessions.find((s) => s.id === id);
    const pinned = data.meta ? Boolean(data.meta.pinned) : Boolean(item?.pinned);
    const archived = data.meta ? Boolean(data.meta.archived) : Boolean(item?.archived);
    const kind = data.meta?.kind || item?.kind || 'chat';
    const sessionKey = data.meta?.sessionKey ?? item?.sessionKey ?? null;
    const messages = Array.isArray(session.messages) ? session.messages : [];
    const firstUser = messages.find((m) => m.role === 'user')?.content || '';
    const title = clipOneLine(firstUser || item?.lastUser || id, 120);
    const endIds = Object.keys(session.ends || {});
    const ends = endIds.length ? endIds : item?.ends || [];

    const head = el('div');
    head.appendChild(el('div', { style: 'font-weight:600;font-size:15px;line-height:1.5' }, esc(title)));
    head.appendChild(
      el(
        'div',
        { class: 'muted', style: 'font-size:12px;margin-top:4px' },
        esc(`开始于 ${fmtTime(session.createdAt)} · 参与端：${ends.join('、') || '—'} · ${messages.length} 条`),
      ),
    );

    const actions = el('div', { class: 'row', style: 'margin-top:10px' });
    const pinBtn = button(pinned ? '取消固定' : '固定', 'ghost', () =>
      void run(() => togglePin(id, !pinned), pinBtn),
    );
    actions.appendChild(pinBtn);
    if (archived) {
      const restoreBtn = button('恢复', 'ghost', () => void run(() => restore(id), restoreBtn));
      actions.appendChild(restoreBtn);
    } else {
      const archiveBtn = button('归档', 'ghost', () => void run(() => archive(id), archiveBtn));
      actions.appendChild(archiveBtn);
    }
    const syncBtn = button('同步到各端', 'ghost', () => {
      void run(async () => {
        await syncSessionToEnds(id);
        await refreshSyncNotice();
      }, syncBtn);
    });
    actions.appendChild(syncBtn);
    const deleteBtn = button('删除', 'danger', () => void run(() => remove(id, deleteBtn)));
    actions.appendChild(deleteBtn);
    head.appendChild(actions);

    if (pinned) head.appendChild(note('已固定：夜间整理不会碰它。', 'ok'));
    if (archived) head.appendChild(note('已归档：内容已导出到知识库「20-对话」，仍然搜得到。'));

    const adv = advanced('高级');
    adv.body.appendChild(
      kvList([
        ['会话 ID', id],
        ['会话键', sessionKey || '未登记'],
        ['类型', kind],
        ['创建时间', fmtTime(session.createdAt)],
        ['最后活动', fmtTime(item?.lastActivityAt || session.updatedAt)],
      ]),
    );
    head.appendChild(adv.root);

    detail.replaceChildren(head);

    if (!messages.length) {
      detail.appendChild(emptyState('这条对话没有存下任何消息。'));
      return;
    }

    const hidden = messages.length - st.limit;
    if (hidden > 0) {
      const more = button(`显示更早的（还有 ${hidden} 条）`, 'ghost', () => {
        st.limit += PAGE_SIZE;
        renderDetail(data, id);
      });
      more.style.marginBottom = '10px';
      detail.appendChild(more);
    }
    detail.appendChild(buildFlow(messages.slice(Math.max(0, messages.length - st.limit))));
  }

  async function openDetail(id: string, resetLimit: boolean): Promise<void> {
    st.selectedId = id;
    if (resetLimit) st.limit = PAGE_SIZE;
    highlight();
    const token = ++st.token;
    detail.replaceChildren(skeleton('detail', 5));
    const r = await api<SessionDetail>(`/v1/sessions/${encodeURIComponent(id)}`);
    if (token !== st.token) return;
    if (!r.ok || !r.data?.session) {
      detail.replaceChildren(errorState(r, () => void openDetail(id, false)));
      return;
    }
    renderDetail(r.data, id);
  }

  async function syncSessionToEnds(id: string): Promise<{ ok: boolean; error?: string }> {
    const r = await api<{
      ok?: boolean;
      error?: string;
      results?: Array<{ endId: string; ok?: boolean; skipped?: boolean; localId?: string; error?: string }>;
    }>(`/v1/admin/sessions/${encodeURIComponent(id)}/sync`, 'POST', {});
    if (!r.ok) {
      toast(errText(r), { error: true });
      return { ok: false, error: errText(r) };
    }
    const results = Array.isArray(r.data?.results) ? r.data.results : [];
    if (!results.length) {
      const msg = String(r.data?.error || '没有可同步的端（先给端配置会话同步适配器）');
      toast(msg, { error: true });
      return { ok: false, error: msg };
    }
    const okEnds = results.filter((x) => x.ok || x.skipped).map((x) => x.endId);
    const failed = results.filter((x) => !x.ok && !x.skipped);
    if (okEnds.length) toast(`已同步到客户端：${okEnds.join('、')}`);
    if (failed.length) {
      toast(`同步失败：${failed.map((x) => `${x.endId}（${x.error || '失败'}）`).join('；')}`, { error: true });
      if (!okEnds.length) return { ok: false, error: failed.map((x) => `${x.endId}: ${x.error || '失败'}`).join('；') };
    }
    return { ok: okEnds.length > 0, error: failed.length ? `部分端失败：${failed.map((x) => x.endId).join('、')}` : undefined };
  }

  async function refreshSyncNotice(): Promise<void> {
    const r = await api<{ ends?: SyncEndRow[] }>('/v1/admin/session-sync');
    if (!r.ok || !r.data?.ends) {
      syncStatusBox.replaceChildren();
      return;
    }
    const failedEnds = r.data.ends.filter((e) => (e.failed || 0) > 0);
    if (failedEnds.length) {
      syncStatusBox.replaceChildren(
        note(
          `会话同步有失败：${failedEnds
            .map((e) => `${e.name || e.id}（${e.lastError || '同步失败'}）`)
            .join('；')}。修好端侧适配器后可点「补推同步」重试。`,
          'warn',
        ),
      );
    } else {
      syncStatusBox.replaceChildren();
    }
  }

  async function backfillSync(): Promise<void> {
    const r = await api<{
      ok?: boolean;
      error?: string;
      added?: Record<string, number>;
      skipped?: Record<string, string>;
      status?: { ends?: SyncEndRow[] };
    }>('/v1/admin/session-sync/backfill', 'POST', { limit: 20 });
    if (!r.ok) {
      toast(errText(r), { error: true });
      return;
    }
    const added = r.data?.added || {};
    const skipped = r.data?.skipped || {};
    const total = Object.values(added).reduce((sum, n) => sum + (Number(n) || 0), 0);
    const ends = r.data?.status?.ends || [];
    const failedEnds = ends.filter((e) => (e.failed || 0) > 0);
    const pendingEnds = ends.filter((e) => (e.pending || 0) > 0);
    const skippedEnds = Object.entries(skipped);
    if (!total) {
      if (skippedEnds.length) {
        toast(`无法补推：${skippedEnds.map(([id, reason]) => `${id}（${reason}）`).join('；')}`, { error: true });
      } else {
        toast('没有需要补推的会话');
      }
    } else if (failedEnds.length) {
      toast(
        `已尝试补推 ${total} 条，仍有失败：${failedEnds.map((e) => `${e.id}（${e.lastError || '失败'}）`).join('；')}`,
        { error: true },
      );
    } else if (pendingEnds.length) {
      toast(`已排入 ${total} 条，部分端暂未连上：${pendingEnds.map((e) => e.id).join('、')}`);
    } else {
      toast(`已补推 ${total} 条未同步会话到各端`);
    }
    await refreshSyncNotice();
  }

  /* ---------- 操作 ---------- */

  async function togglePin(id: string, next: boolean): Promise<void> {
    const r = await api(`/v1/admin/sessions/${encodeURIComponent(id)}/pin`, 'POST', { pinned: next });
    if (!actionOk(r)) {
      toast(errText(r), { error: true });
      return;
    }
    toast(next ? '已固定：夜间整理不会碰它' : '已取消固定');
    await reload();
  }

  async function archive(id: string): Promise<void> {
    const r = await api(`/v1/admin/sessions/${encodeURIComponent(id)}/archive`, 'POST', {});
    if (!actionOk(r)) {
      toast(errText(r), { error: true });
      return;
    }
    toast('已归档（导出到知识库 20-对话）');
    await reload();
  }

  async function restore(id: string): Promise<void> {
    const r = await api(`/v1/admin/sessions/${encodeURIComponent(id)}/restore`, 'POST', {});
    if (!actionOk(r)) {
      toast(errText(r), { error: true });
      return;
    }
    toast('已从归档恢复');
    await reload();
  }

  async function remove(id: string, btn?: HTMLButtonElement): Promise<void> {
    const confirmed = await modal({
      title: '删除这条对话？',
      body: '会删除这条对话，并同步清理 SQLite 记录、会话 JSON、知识库导出与检索索引；删除前会先备份进「回收站」，可随时还原。不会放进会话归档。',
      confirmLabel: '删除',
      danger: true,
    });
    if (!confirmed) return;
    if (btn) setLoading(btn, '删除中…');
    try {
      const r = await api(`/v1/admin/sessions/${encodeURIComponent(id)}`, 'DELETE');
      if (!actionOk(r)) {
        toast(errText(r), { error: true });
        return;
      }
      toast('已删除（备份已移入回收站）', {
        action: { label: '去回收站', onClick: () => navigate('recycle') },
      });
      // 删除已经成功：详情必须立刻离开这条会话，不能等列表重拉的结果。
      st.selectedId = '';
      st.limit = PAGE_SIZE;
      st.token += 1; // 作废还在飞的详情请求，别让它把已删除的会话画回来
      st.sessions = st.sessions.filter((s) => s.id !== id);
      highlight();
      renderPlaceholder();
      await reload();
    } finally {
      if (btn) setLoading(btn, null);
    }
  }

  async function openCleanup(): Promise<void> {
    let keepPinned = true;
    const form = el('div');
    form.appendChild(
      note('会同步清理 SQLite（会话事件/节点/归档/检索索引）、会话 JSON 和知识库「20-对话」导出及注册表；清理前自动整库备份。'),
    );
    const input = el('input', {
      type: 'search',
      placeholder: '关键词（匹配首句/标题/会话 ID；留空=全部）',
    }) as HTMLInputElement;
    input.style.marginTop = '10px';
    form.appendChild(input);
    const keepWrap = el('div', { style: 'margin-top:10px' });
    keepWrap.appendChild(toggle(true, (next) => { keepPinned = next; }, '保留已固定会话'));
    form.appendChild(keepWrap);

    const ok = await modal({
      title: '清理聊天记录',
      body: form,
      confirmLabel: '下一步：预览',
      cancelLabel: '取消',
    });
    if (!ok) return;
    const keyword = input.value.trim();
    const p = await api<CleanupSummary>('/v1/admin/sessions/cleanup', 'POST', { keyword, keepPinned, dryRun: true });
    if (!p.ok || !p.data || p.data.ok === false) {
      toast(p.error || p.data?.error || '预览失败', { error: true });
      return;
    }
    const d = p.data;
    const matched = Number(d.matched) || 0;
    if (!matched) {
      toast('没有匹配的聊天记录');
      return;
    }
    const box = el('div');
    box.appendChild(note(keyword ? `关键词「${keyword}」` : '未填关键词：将清理全部聊天记录。', keyword ? 'muted' : 'warn'));
    box.appendChild(
      el(
        'div',
        { style: 'margin-top:8px;line-height:1.8;font-size:13px' },
        esc(`匹配 ${matched} 条会话（会话 JSON ${d.withJson ?? 0}、SQLite 事件 ${d.withEvents ?? 0}、归档 ${d.withArchive ?? 0}、知识库导出 ${d.kbFiles ?? 0} 篇）。`),
      ),
    );
    if (d.skippedPinned) {
      box.appendChild(
        el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, esc(`已跳过 ${d.skippedPinned} 条固定会话。`)),
      );
    }
    const samples = Array.isArray(d.samples) ? d.samples : [];
    if (samples.length) {
      const list = el('div', { class: 'list', style: 'margin-top:10px;max-height:180px;overflow-y:auto' });
      for (const s of samples) {
        const row = el('div', { class: 'list-item', style: 'cursor:default;font-size:12px' });
        row.appendChild(el('div', { style: 'font-weight:600;word-break:break-all' }, esc(s.title || s.id || '')));
        row.appendChild(
          el(
            'div',
            { class: 'muted', style: 'font-size:11px;margin-top:3px' },
            esc(`${s.events ?? 0} 条事件 · ${s.kbFiles ?? 0} 篇知识库导出 · ${fmtTime(s.updatedAt)}`),
          ),
        );
        list.appendChild(row);
      }
      box.appendChild(list);
      if (matched > samples.length) {
        box.appendChild(
          el('div', { class: 'muted', style: 'font-size:11.5px;margin-top:4px' }, esc(`仅列出前 ${samples.length} 条，共 ${matched} 条`)),
        );
      }
    }
    box.appendChild(
      note('确认后先备份 SQLite 与相关文件到 data/backups/session-cleanup-*，再同步删除 SQLite、会话 JSON、知识库导出、注册表登记与检索索引。', 'warn'),
    );
    const confirm = await modal({
      title: '确认清理聊天记录？',
      body: box,
      confirmLabel: `清理 ${matched} 条`,
      cancelLabel: '取消',
      danger: true,
    });
    if (!confirm) return;
    const r = await api<CleanupSummary>('/v1/admin/sessions/cleanup', 'POST', { keyword, keepPinned, dryRun: false });
    if (!r.ok || !r.data || r.data.ok === false) {
      toast(r.error || r.data?.error || '清理失败', { error: true });
      return;
    }
    const res = r.data;
    toast(
      `已清理 ${res.matched ?? matched} 条：知识库导出 ${res.removed?.kbFiles ?? 0} 篇、索引源 ${res.removed?.indexSources ?? 0} 个已同步；备份在 ${res.backupDir || '数据目录 backups'}，可在回收站还原`,
      { sticky: true, action: { label: '去回收站', onClick: () => navigate('recycle') } },
    );
    st.selectedId = '';
    st.token += 1;
    renderPlaceholder();
    await reload();
  }

  /* ---------- 载入 ---------- */

  function pageEmpty(): HTMLElement {
    const wrap = card();
    wrap.appendChild(
      emptyState('还没有对话。', { label: '怎么接入 agent', onClick: () => navigate('devices') }, { art: illustration('chat') }),
    );
    const steps = el('div', { style: 'max-width:520px;margin:0 auto' });
    steps.appendChild(
      timeline([
        { time: '第 1 步', title: '选 agent', body: '在「Agent 与工具 → 连接 agent 客户端」里为要接入的 agent 生成专属密钥。' },
        { time: '第 2 步', title: '填地址', body: '把 API 地址和该 agent 的专属密钥填进TA的模型设置；在外面用就去「远程访问」拿远程地址。' },
        { time: '第 3 步', title: '说一句', body: '随便发一句话，代理就会把这次对话存下来。' },
      ]),
    );
    wrap.appendChild(steps);
    return wrap;
  }

  async function reload(): Promise<void> {
    listBox.replaceChildren(skeleton('list', 5));
    const r = await api<{ sessions: SessionItem[] }>('/v1/sessions');
    if (!r.ok || !r.data) {
      listBox.replaceChildren(errorState(r, () => void reload()));
      // 列表没拉到时，详情同样不能残留已删除的会话：没选中就回到占位态。
      if (st.selectedId) await openDetail(st.selectedId, false);
      else renderPlaceholder();
      return;
    }
    st.sessions = (r.data.sessions || [])
      .slice()
      .sort((a, b) => (b.lastActivityAt || b.updatedAt || 0) - (a.lastActivityAt || a.updatedAt || 0));

    if (!st.sessions.length && !st.selectedId) {
      body.replaceChildren(pageEmpty());
      return;
    }
    body.replaceChildren(split);
    renderList();
    if (st.selectedId) await openDetail(st.selectedId, false);
    else renderPlaceholder();
  }

  body.replaceChildren(split);
  detail.replaceChildren(skeleton('detail', 4));
  void refreshSyncNotice();
  await reload();
}
