import { api, el, esc, fmtTime } from '../shared.js';
import {
  button,
  card,
  emptyState,
  note,
  pageHeader,
  segmented,
  skeleton,
  statusBox,
  table,
  td,
  toast,
  toggle,
} from '../ui.js';
import { renderKbTab } from './legacy_tabs.js';

interface RegistryItem {
  uid?: string | null;
  type?: string;
  path?: string;
  source?: string;
  state?: string;
  session_id?: string;
  updatedAt?: number;
  missingUid?: boolean;
  needsReview?: boolean;
  review?: string;
}

function needsReview(it: RegistryItem): boolean {
  return Boolean(it.needsReview || it.review === 'needed' || it.state === 'needs-review');
}

function renderRegistry(host: HTMLElement): void {
  host.replaceChildren(skeleton('list', 5));
  void (async () => {
    const r = await api<{ items?: RegistryItem[] }>('/v1/admin/consciousness/kb/objects');
    if (!r.ok) {
      host.replaceChildren(statusBox('err', r.error || '读取知识库注册表失败'));
      return;
    }
    const all = Array.isArray(r.data?.items) ? r.data.items : [];
    if (!all.length) {
      host.replaceChildren(emptyState('注册表还是空的', undefined, { art: undefined }));
      host.appendChild(note('知识库里的对象会通过统一写入网关登记到这里；没有 uid 的文件会标出缺失。'));
      return;
    }
    let onlyReview = false;
    const wrap = el('div');
    const controls = el('div', { class: 'row', style: 'align-items:center;gap:10px;margin-bottom:10px' });
    controls.appendChild(toggle(false, (next) => {
      onlyReview = next;
      paint();
    }, '只看需审'));
    const count = el('span', { class: 'muted', style: 'font-size:12px' });
    controls.appendChild(count);
    wrap.appendChild(controls);
    const body = el('div');
    wrap.appendChild(body);
    host.replaceChildren(wrap);

    const paint = (): void => {
      const items = onlyReview ? all.filter(needsReview) : all;
      count.textContent = `共 ${all.length} 个对象${onlyReview ? ` · 需审 ${items.length} 个` : ''}`;
      if (!items.length) {
        body.replaceChildren(emptyState(onlyReview ? '没有需要审阅的对象。' : '注册表为空。'));
        return;
      }
      const rows = items.map((it) => [
        td(it.uid || '（缺失 uid）'),
        td(it.type || (it.missingUid ? '未登记' : '—')),
        td(it.source || '—'),
        td(it.missingUid ? (it.path || '—') : (it.session_id ? `会话 ${it.session_id}` : it.path || '—')),
        td(it.updatedAt ? fmtTime(it.updatedAt) : '—'),
        td(needsReview(it) ? '需审' : '否'),
      ]);
      body.replaceChildren(table(['UID', '类型', '来源', '路径 / 会话', '更新时间', '是否需审'], rows));
    };
    paint();
  })();
}

function renderRules(host: HTMLElement): void {
  host.replaceChildren(skeleton('detail', 5));
  void (async () => {
    const listRes = await api<{ files?: Array<{ path: string }> }>('/v1/admin/consciousness/kb/list?layer=' + encodeURIComponent('00-规则'));
    if (!listRes.ok) {
      host.replaceChildren(statusBox('err', listRes.error || '读取规则层失败'));
      return;
    }
    const files = Array.isArray(listRes.data?.files) ? listRes.data.files : [];
    host.replaceChildren();
    host.appendChild(note('规则与分区 README 是权威配置：不进检索索引、不参与注册表与巡检 lint。'));
    if (!files.length) {
      host.appendChild(emptyState('还没有规则文件。'));
      return;
    }
    const box = card(`规则文件（${files.length}）`);
    for (const f of files) {
      const file = await api<{ path?: string; content?: string }>(
        `/v1/admin/consciousness/kb/file?path=${encodeURIComponent(f.path)}`,
      );
      const block = el('details', { class: 'imp-diff', style: 'margin-top:8px' });
      const summary = el('summary', {}, esc(f.path.split('/').slice(1).join('/') || f.path));
      block.appendChild(summary);
      const pre = el('div', { class: 'pre', style: 'white-space:pre-wrap;max-height:260px;font-size:11.5px;margin-top:6px' });
      pre.textContent = file.ok ? (file.data?.content || '（空）') : (file.error || '读取失败');
      block.appendChild(pre);
      box.appendChild(block);
    }
    host.appendChild(box);
  })();
}

export async function renderKb(host: HTMLElement, opts?: { file?: string; sessionId?: string }): Promise<void> {
  void opts;
  const root = el('div');
  const openBtn = button('用独立 Obsidian 打开', 'ghost', async () => {
    try {
      const res = await window.secretaryPavilion.openVault?.();
      if (!res?.ok) toast(res?.error || '没能打开独立 Obsidian（请先运行 scripts\\setup-obsidian.ps1）', { error: true });
    } catch (e) {
      toast(`打开独立 Obsidian 失败：${e instanceof Error ? e.message : String(e)}`, { error: true });
    }
  });
  root.appendChild(pageHeader('知识库', '人类可读的那一层', [openBtn]));

  const content = el('div');
  root.appendChild(content);
  host.replaceChildren(root);

  let current = 'browse';
  const paint = (): void => {
    content.replaceChildren();
    if (current === 'browse') void renderKbTab(content);
    else if (current === 'registry') renderRegistry(content);
    else renderRules(content);
  };
  const tabs = segmented(
    [
      { key: 'browse', label: '浏览' },
      { key: 'registry', label: '注册表' },
      { key: 'rules', label: '规则' },
    ],
    current,
    (key) => {
      current = key;
      paint();
    },
  );
  root.insertBefore(tabs.root, content);
  paint();
}
