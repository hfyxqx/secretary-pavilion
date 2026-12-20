import { api, el, esc, fmtTime } from '../shared.js';
import { errorState } from '../errors.js';
import {
  badge,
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
    if (!host.isConnected) return;
    if (!r.ok) {
      host.replaceChildren(errorState(r, () => renderRegistry(host)));
      return;
    }
    const all = Array.isArray(r.data?.items) ? r.data.items : [];
    if (!all.length) {
      host.replaceChildren(
        emptyState('注册表还是空的'),
        note('知识库里的对象会通过统一写入网关登记到这里；没有 uid 的文件会标出缺失。'),
      );
      return;
    }
    let onlyReview = false;
    const wrap = el('div');
    const controls = el('div', { class: 'row', style: 'align-items:center;gap:10px;margin-bottom:10px' });
    controls.appendChild(
      toggle(false, (next) => {
        onlyReview = next;
        paint();
      }, '只看需审'),
    );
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
    const listRes = await api<{ files?: Array<{ path: string }> }>(
      '/v1/admin/consciousness/kb/list?layer=' + encodeURIComponent('00-规则'),
    );
    if (!host.isConnected) return;
    if (!listRes.ok) {
      host.replaceChildren(errorState(listRes, () => renderRules(host)));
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
    host.appendChild(box);
    const loaded = await Promise.all(
      files.map((f) =>
        api<{ path?: string; content?: string }>(`/v1/admin/consciousness/kb/file?path=${encodeURIComponent(f.path)}`),
      ),
    );
    if (!host.isConnected) return;
    files.forEach((f, i) => {
      const file = loaded[i];
      const block = el('details', { class: 'imp-diff', style: 'margin-top:8px' });
      block.appendChild(el('summary', {}, esc(f.path.split('/').slice(1).join('/') || f.path)));
      const pre = el('div', { class: 'pre', style: 'white-space:pre-wrap;max-height:260px;font-size:11.5px;margin-top:6px' });
      pre.textContent = file.ok ? (file.data?.content || '（空）') : (file.error || '读取失败');
      block.appendChild(pre);
      box.appendChild(block);
    });
  })();
}

interface SearchHit {
  source?: string;
  date?: string;
  line?: string;
  text?: string;
  sessionId?: string;
  rel?: string;
  score?: number;
}

/** 浏览分段：全库关键词搜索 + 按层浏览文件（左列表右原文）。 */
async function renderBrowse(host: HTMLElement, initialFile?: string): Promise<void> {
  host.replaceChildren();

  // ---- 搜索 ----
  const searchCard = card();
  searchCard.appendChild(el('h3', { style: 'margin:0 0 6px;font-size:14px' }, '搜内容'));
  searchCard.appendChild(
    note('关键词搜索：代理会同时翻知识库、会话记录和每日笔记，按来源标在每条结果上；语义召回请到「TA记得什么 → 找一找」。'),
  );
  const searchRow = el('div', { class: 'row', style: 'margin-top:10px' });
  const queryInput = el('input', { type: 'search', placeholder: '关键词，例如：模型 / 光遇 / Bonsai' });
  queryInput.style.flex = '1';
  queryInput.style.minWidth = '220px';
  const searchBtn = button('搜索', 'ghost');
  searchRow.append(queryInput, searchBtn);
  searchCard.appendChild(searchRow);
  const searchOut = el('div', { style: 'margin-top:10px' });
  searchCard.appendChild(searchOut);
  host.appendChild(searchCard);

  let searchToken = 0;
  const runSearch = async (): Promise<void> => {
    const q = queryInput.value.trim();
    if (!q) {
      queryInput.focus();
      toast('先输入关键词', { error: true });
      return;
    }
    const mine = (searchToken += 1);
    searchOut.replaceChildren(skeleton('list', 3));
    const r = await api<{ hits?: SearchHit[] }>(`/v1/admin/memory/search?q=${encodeURIComponent(q)}&limit=12`);
    if (mine !== searchToken || !host.isConnected) return;
    if (!r.ok) {
      searchOut.replaceChildren(errorState(r, () => void runSearch()));
      return;
    }
    const hits = Array.isArray(r.data?.hits) ? r.data!.hits! : [];
    if (!hits.length) {
      searchOut.replaceChildren(emptyState('没有找到相关内容，换个关键词试试。'));
      return;
    }
    const list = el('div', { class: 'list' });
    for (const h of hits) {
      const kind = h.source === 'sessions' ? '会话' : h.source === 'kb' ? '知识库' : '每日笔记';
      const row = el('div', { class: 'list-item', style: 'cursor:default' });
      const head = el('div', { class: 'row', style: 'gap:6px;align-items:center' });
      head.appendChild(badge(kind));
      const where = kind === '会话' ? `对话 ${h.sessionId || ''}` : kind === '知识库' ? String(h.rel || '') : `[${h.date || ''}]`;
      head.appendChild(el('span', { class: 'note mono' }, esc(where)));
      if (typeof h.score === 'number') head.appendChild(badge(`相关度 ${Number(h.score).toFixed(3)}`));
      row.appendChild(head);
      const snippet = el('div', {
        style: 'font-size:13px;line-height:1.65;margin-top:6px;color:var(--text-2);white-space:pre-wrap;word-break:break-word',
      });
      snippet.textContent = String(h.line || h.text || '').slice(0, 320);
      row.appendChild(snippet);
      const actions = el('div', { class: 'row', style: 'margin-top:8px' });
      if (kind === '知识库' && h.rel) {
        const rel = h.rel;
        actions.appendChild(button('在下方浏览里打开', 'ghost', () => void openFile(rel)));
      } else if (kind === '会话' && h.sessionId) {
        const sid = h.sessionId;
        actions.appendChild(
          button('到对话里看', 'ghost', () => {
            window.dispatchEvent(
              new CustomEvent('secretary-pavilion:navigate', { detail: { page: 'sessions', sessionId: sid } }),
            );
          }),
        );
      }
      if (actions.childElementCount) row.appendChild(actions);
      list.appendChild(row);
    }
    searchOut.replaceChildren(list);
  };
  searchBtn.addEventListener('click', () => void runSearch());
  queryInput.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') void runSearch();
  });

  // ---- 按层浏览 ----
  const browseCard = card();
  browseCard.appendChild(el('h3', { style: 'margin:0 0 6px;font-size:14px' }, '按层浏览文件'));
  const browseNote = note('知识库本体是纯 Markdown 镜像层；文件夹可逐级打开，所有文件都会列出，只有 .md 能在这里预览原文（保留 frontmatter）。');
  browseCard.appendChild(browseNote);
  const split = el('div', { class: 'split kb-split' });
  const layerRow = el('div', { class: 'kb-layers' });
  const sideCol = el('div', { class: 'kb-sidecol' });
  const crumbs = el('div', { class: 'kb-crumbs' });
  const side = el('div', { class: 'side list' });
  sideCol.append(crumbs, side);
  const view = el('div', { class: 'pre', style: 'min-height:180px;max-height:520px' });
  view.textContent = '先选一层，再选文件';
  split.append(layerRow, sideCol, view);
  browseCard.appendChild(split);
  host.appendChild(browseCard);

  let layers: Array<{ name: string; count: number }> = [];
  let activeLayer = '';
  let activeDir = '';
  let activePath = '';
  let listToken = 0;
  let fileToken = 0;

  const paintFile = async (filePath: string): Promise<void> => {
    activePath = filePath;
    for (const item of Array.from(side.querySelectorAll<HTMLButtonElement>('button.list-item'))) {
      item.classList.toggle('active', item.dataset.path === filePath);
    }
    const mine = (fileToken += 1);
    view.replaceChildren(skeleton('text', 6));
    const out = await api<{ path?: string; content?: string }>(
      `/v1/admin/consciousness/kb/file?path=${encodeURIComponent(filePath)}`,
    );
    if (mine !== fileToken || !host.isConnected) return;
    view.replaceChildren();
    if (!out.ok) {
      view.appendChild(errorState(out, () => void paintFile(filePath)));
      return;
    }
    const pathLine = el('div', { class: 'muted mono', style: 'font-size:11.5px;margin-bottom:8px;word-break:break-all' });
    pathLine.textContent = filePath;
    view.appendChild(pathLine);
    const pre = el('div', { style: 'white-space:pre-wrap' });
    pre.textContent = out.data?.content || '（这个文件是空的）';
    view.appendChild(pre);
  };

  const showNonMarkdown = (filePath: string, name: string): void => {
    activePath = '';
    for (const item of Array.from(side.querySelectorAll<HTMLButtonElement>('button.list-item'))) {
      item.classList.remove('active');
    }
    fileToken += 1;
    view.replaceChildren();
    const pathLine = el('div', { class: 'muted mono', style: 'font-size:11.5px;margin-bottom:8px;word-break:break-all' });
    pathLine.textContent = filePath;
    view.appendChild(pathLine);
    view.appendChild(
      el(
        'div',
        { style: 'color:var(--text-2);line-height:1.7' },
        esc(`「${name}」不是 Markdown 文件，管理端这里只预览 .md 原文。`),
      ),
    );
  };

  const renderCrumbs = (dir: string): void => {
    crumbs.replaceChildren();
    const segs = dir.split('/').filter(Boolean);
    segs.forEach((seg, i) => {
      if (i > 0) crumbs.appendChild(el('span', { class: 'kb-crumb-sep' }, '/'));
      const target = segs.slice(0, i + 1).join('/');
      const btn = el('button', { type: 'button', class: 'kb-crumb' }, esc(seg));
      btn.classList.toggle('current', i === segs.length - 1);
      btn.addEventListener('click', () => void paintLayerFiles(activeLayer, target));
      crumbs.appendChild(btn);
    });
  };

  const paintLayerFiles = async (layerName: string, dir?: string): Promise<void> => {
    activeLayer = layerName;
    const requestedDir = dir || layerName;
    for (const b of Array.from(layerRow.querySelectorAll<HTMLButtonElement>('button.chip'))) {
      b.classList.toggle('active', b.dataset.layer === layerName);
    }
    const mine = (listToken += 1);
    activePath = '';
    crumbs.replaceChildren();
    side.replaceChildren(skeleton('list', 4));
    view.textContent = '选择左侧文件查看内容';
    const r = await api<{
      layer?: string;
      dir?: string;
      dirs?: Array<{ path: string; name: string; fileCount?: number }>;
      files?: Array<{ path: string; name?: string; size?: number; ext?: string; markdown?: boolean }>;
    }>(
      `/v1/admin/consciousness/kb/list?layer=${encodeURIComponent(layerName)}&dir=${encodeURIComponent(requestedDir)}`,
    );
    if (mine !== listToken || !host.isConnected) return;
    side.replaceChildren();
    if (!r.ok) {
      side.appendChild(errorState(r, () => void paintLayerFiles(layerName, requestedDir)));
      return;
    }
    const dirNow = r.data?.dir || requestedDir;
    activeDir = dirNow;
    renderCrumbs(dirNow);
    const dirs = Array.isArray(r.data?.dirs) ? r.data!.dirs! : [];
    const files = Array.isArray(r.data?.files) ? r.data!.files! : [];
    if (dirNow !== layerName) {
      const parentDir = dirNow.split('/').slice(0, -1).join('/');
      const up = el('button', {
        type: 'button',
        class: 'list-item kb-dir',
        style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;text-align:left;color:inherit;font-size:inherit',
      });
      up.appendChild(el('span', {}, '返回上一级'));
      up.appendChild(el('span', { class: 'muted', style: 'font-size:11.5px' }, '…'));
      up.addEventListener('click', () => void paintLayerFiles(layerName, parentDir));
      side.appendChild(up);
    }
    for (const d of dirs) {
      const item = el('button', {
        type: 'button',
        class: 'list-item kb-dir',
        style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;text-align:left;color:inherit;font-size:inherit',
      });
      item.dataset.dir = d.path;
      item.appendChild(el('span', { style: 'font-size:12.5px;font-weight:600;word-break:break-all' }, `▸ ${esc(d.name)}`));
      item.appendChild(el('span', { class: 'muted', style: 'font-size:11.5px;flex:0 0 auto' }, `${Number(d.fileCount) || 0} 项`));
      item.addEventListener('click', () => void paintLayerFiles(layerName, d.path));
      side.appendChild(item);
    }
    if (!dirs.length && !files.length && dirNow === layerName) {
      side.appendChild(
        el('div', { class: 'muted', style: 'font-size:12.5px;padding:8px' }, '这一层还没有文件。多数层由机制按对话逐步写入。'),
      );
      return;
    }
    if (!dirs.length && !files.length) {
      side.appendChild(el('div', { class: 'muted', style: 'font-size:12.5px;padding:8px' }, '这个文件夹是空的。'));
      return;
    }
    for (const f of files) {
      const name = f.name || f.path.split('/').pop() || f.path;
      const markdown = f.markdown ?? /\.md$/i.test(name);
      const item = el('button', {
        type: 'button',
        class: `list-item${markdown ? '' : ' kb-file-other'}`,
        style: 'display:block;width:100%;text-align:left;color:inherit;font-size:inherit',
      });
      item.dataset.path = f.path;
      if (f.path === activePath) item.classList.add('active');
      item.appendChild(
        el('div', { style: 'font-size:12.5px;word-break:break-all' }, esc(name)),
      );
      const kb = Number(f.size || 0) / 1024;
      const tail = markdown ? `${kb.toFixed(1)} KB` : `${kb.toFixed(1)} KB · ${f.ext || name.split('.').pop() || '文件'}`;
      item.appendChild(el('div', { class: 'muted', style: 'font-size:11.5px;margin-top:3px' }, esc(tail)));
      item.addEventListener('click', () => {
        if (markdown) void paintFile(f.path);
        else showNonMarkdown(f.path, name);
      });
      side.appendChild(item);
    }
  };

  const openFile = async (rel: string): Promise<void> => {
    const layer = rel.split('/')[0] || '';
    if (!layer || !layers.some((l) => l.name === layer)) {
      toast('这个文件所在的层不在当前知识库里', { error: true });
      return;
    }
    const dir = rel.split('/').slice(0, -1).join('/') || layer;
    if (layer !== activeLayer || dir !== activeDir) await paintLayerFiles(layer, dir);
    if (activeLayer === layer && activeDir === dir) await paintFile(rel);
  };

  layerRow.replaceChildren(skeleton('text', 1));
  const treeRes = await api<{ layers?: Array<{ name: string; count: number }>; vault?: string }>(
    '/v1/admin/consciousness/kb',
  );
  if (!host.isConnected) return;
  layerRow.replaceChildren();
  if (!treeRes.ok) {
    layerRow.appendChild(errorState(treeRes, () => void renderBrowse(host, initialFile)));
    return;
  }
  if (treeRes.data?.vault) {
    browseNote.textContent = `知识库本体在 ${treeRes.data.vault}（纯 Markdown 镜像层）；文件夹可逐级打开，所有文件都会列出，只有 .md 能在这里预览原文（保留 frontmatter）。`;
  }
  layers = Array.isArray(treeRes.data?.layers) ? treeRes.data!.layers!.slice() : [];
  if (!layers.length) {
    layerRow.appendChild(emptyState('知识库为空。'));
    return;
  }
  for (const layer of layers) {
    const b = el('button', { type: 'button', class: 'chip' });
    b.dataset.layer = layer.name;
    b.appendChild(el('span', { class: 'kb-layer-name' }, esc(layer.name)));
    b.appendChild(el('span', { class: 'kb-layer-count' }, String(layer.count)));
    b.addEventListener('click', () => void paintLayerFiles(layer.name, layer.name));
    layerRow.appendChild(b);
  }
  if (initialFile) {
    const initialLayer = initialFile.split('/')[0];
    if (layers.some((l) => l.name === initialLayer)) {
      const initialDir = initialFile.split('/').slice(0, -1).join('/') || initialLayer;
      await paintLayerFiles(initialLayer, initialDir);
      await paintFile(initialFile);
      return;
    }
  }
  void paintLayerFiles(layers[0].name, layers[0].name);
}

interface VaultAdapterStatus {
  ready?: boolean;
  prepared?: boolean;
  missing?: string[];
  hints?: string[];
  error?: string;
}

interface VaultAdapterInfo {
  id: string;
  label: string;
  description?: string;
  active?: boolean;
  status?: VaultAdapterStatus;
}

interface VaultAdaptersData {
  activeId?: string;
  active?: VaultAdapterInfo | null;
  adapters?: VaultAdapterInfo[];
}

export async function renderKb(host: HTMLElement, opts?: { file?: string; sessionId?: string }): Promise<void> {
  const root = el('div');
  const adapterBox = el('div');
  let activeAdapter: VaultAdapterInfo | null = null;

  const openBtn = button('打开知识库', 'ghost', async () => {
    if (!activeAdapter) await loadAdapters();
    if (!activeAdapter) {
      toast('还没读到知识库外部编辑器适配器', { error: true });
      return;
    }
    try {
      const r = await api<{ ok?: boolean; error?: string }>(
        `/v1/admin/vault-adapters/${encodeURIComponent(activeAdapter.id)}/open`,
        'POST',
      );
      if (!r.ok || r.data?.ok === false) {
        toast(r.data?.error || r.error || '没能打开知识库外部编辑器', { error: true });
      }
    } catch (e) {
      toast(`打开知识库失败：${e instanceof Error ? e.message : String(e)}`, { error: true });
    }
  });

  async function loadAdapters(): Promise<void> {
    const r = await api<VaultAdaptersData>('/v1/admin/vault-adapters');
    if (!r.ok || !r.data?.active) {
      activeAdapter = null;
      adapterBox.replaceChildren();
      return;
    }
    activeAdapter = r.data.active;
    openBtn.textContent = `用${activeAdapter.label}打开（独立副本）`;
    openBtn.title = '打开项目自带的独立副本，不碰你现有的 Obsidian 笔记';
    const st = activeAdapter.status || {};
    if (st.ready) {
      adapterBox.replaceChildren(note(`知识库外部编辑器：${activeAdapter.label}（已就绪）`));
      return;
    }
    const box = card(`知识库外部编辑器：${activeAdapter.label}`);
    const missing = (st.missing || []).join('；');
    if (missing) box.appendChild(note(`还没准备好：${missing}`, 'warn'));
    const hints = (st.hints || []).join(' ');
    if (hints) box.appendChild(note(hints));
    const prepBtn = button('准备环境', 'ghost', async () => {
      if (!activeAdapter) return;
      prepBtn.setAttribute('disabled', 'disabled');
      prepBtn.textContent = '准备中…';
      try {
        const pr = await api<{ ok?: boolean; error?: string; output?: string }>(
          `/v1/admin/vault-adapters/${encodeURIComponent(activeAdapter.id)}/prepare`,
          'POST',
          {},
          { timeoutMs: 300000 },
        );
        if (!pr.ok || pr.data?.ok === false) {
          toast(pr.data?.error || pr.error || '准备知识库外部编辑器失败', { error: true });
        } else {
          toast('环境准备完成');
        }
      } catch (e) {
        toast(`准备失败：${e instanceof Error ? e.message : String(e)}`, { error: true });
      } finally {
        prepBtn.removeAttribute('disabled');
        prepBtn.textContent = '准备环境';
        void loadAdapters();
      }
    });
    box.appendChild(prepBtn);
    adapterBox.replaceChildren(box);
  }

  root.appendChild(pageHeader('知识库', '人类可读的那一层', [openBtn]));
  root.appendChild(adapterBox);

  const content = el('div');
  root.appendChild(content);
  host.replaceChildren(root);
  void loadAdapters();

  let current = 'browse';
  const paint = (): void => {
    content.replaceChildren();
    if (current === 'browse') void renderBrowse(content, opts?.file);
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
