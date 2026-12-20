import { api, el, esc, exportShelfFiles, openLocalPath } from '../shared.js';
import { errorState } from '../errors.js';
import { button, card, emptyState, modal, note, pageHeader, setLoading, skeleton, toast } from '../ui.js';

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.onload = () => {
      const text = String(reader.result || '');
      const idx = text.indexOf(',');
      resolve(idx >= 0 ? text.slice(idx + 1) : text);
    };
    reader.readAsDataURL(file);
  });
}

export interface ShelfFileItem {
  name: string;
  title?: string;
  ext?: string;
  path: string;
  fullPath?: string;
  size?: number;
  mtime?: number;
}

interface ShelfPayload {
  ok?: boolean;
  dir?: string;
  items?: ShelfFileItem[];
}

interface DeleteResult {
  ok?: boolean;
  deleted?: Array<{ name: string; backup?: string; mdBackup?: string }>;
  failed?: Array<{ name?: string; error?: string }>;
  error?: string;
}

export interface FileShelfConfig {
  embedded?: boolean;
  endpoint: string;
  deleteEndpoint: string;
  uploadEndpoint: string;
  exportEndpoint: string;
  accept: string;
  pageTitle: string;
  pageSub: string;
  storageLabel: string;
  itemLabel: string;
  emptyText: string;
  noteText: (dirText: string) => string;
  deleteOneConfirm: (item: ShelfFileItem, title: string) => { title: string; body: string };
  deleteManyConfirm: (count: number) => { title: string; body: string };
  titleOf: (item: ShelfFileItem) => string;
  metaOf: (item: ShelfFileItem) => string;
}

/** HTML / 文档书架共用的文件书架：点卡片打开、单个删除、批量选择删除（删除前备份到 .backups/）。 */
export async function renderFileShelf(host: HTMLElement, cfg: FileShelfConfig): Promise<void> {
  const root = el('div');
  const refreshBtn = button('刷新', 'ghost', () => void load(true));
  const uploadInput = el('input', { type: 'file', multiple: 'multiple', accept: cfg.accept }) as HTMLInputElement;
  uploadInput.style.display = 'none';
  const uploadBtn = button(`上传本地${cfg.itemLabel.trim()}`, 'ghost');
  uploadBtn.classList.add('sm');
  uploadBtn.addEventListener('click', () => uploadInput.click());
  uploadInput.addEventListener('change', async () => {
    const picked = Array.from(uploadInput.files || []);
    uploadInput.value = '';
    if (!picked.length) return;
    const payload: Array<{ filename: string; dataBase64: string }> = [];
    const failedLocal: Array<{ error: string }> = [];
    for (const f of picked) {
      if (f.size > 50 * 1024 * 1024) {
        failedLocal.push({ error: `${f.name} 超过 50MB` });
        continue;
      }
      try {
        payload.push({ filename: f.name, dataBase64: await fileToBase64(f) });
      } catch {
        failedLocal.push({ error: `${f.name} 读取失败` });
      }
    }
    if (!payload.length) {
      toast(`没上传：${failedLocal[0]?.error || '读取文件失败'}`, { error: true });
      return;
    }
    setLoading(uploadBtn, '上传中…');
    const r = await api<{
      ok?: boolean;
      saved?: Array<{ relPath: string; replaced?: boolean; backup?: string; mdRelPath?: string }>;
      failed?: Array<{ name?: string; error?: string }>;
      error?: string;
    }>(cfg.uploadEndpoint, 'POST', { files: payload }, { timeoutMs: 180000 });
    setLoading(uploadBtn, null);
    if (!r.ok || !r.data) {
      toast(r.data?.error || r.error || '上传失败', { error: true });
      return;
    }
    const saved = r.data.saved || [];
    const failed = [...(r.data.failed || []), ...failedLocal];
    if (saved.length) {
      const replaced = saved.filter((s) => s.replaced).length;
      const mds = saved.filter((s) => s.mdRelPath).length;
      toast(
        `已上传 ${saved.length} 个${cfg.itemLabel}${replaced ? `（${replaced} 个同名已先备份旧版再覆盖）` : ''}${mds ? `，并抽出 ${mds} 份 Markdown 建索引` : ''}`,
      );
    }
    if (failed.length) {
      toast(`${failed.length} 个没上传：${failed[0].error || '格式不支持'}${failed.length > 1 ? ` 等 ${failed.length} 个` : ''}`, {
        error: true,
      });
    }
    batchMode = false;
    selected.clear();
    await load(false);
  });
  root.appendChild(uploadInput);
  if (!cfg.embedded) root.appendChild(pageHeader(cfg.pageTitle, cfg.pageSub, [refreshBtn]));
  const body = el('div');
  root.appendChild(body);
  host.replaceChildren(root);

  let items: ShelfFileItem[] = [];
  let dirText = '';
  let batchMode = false;
  const selected = new Set<string>();

  const openItem = async (it: ShelfFileItem): Promise<void> => {
    const ok = await openLocalPath(it.fullPath || it.path);
    if (!ok) toast('没能用默认软件打开这个文件，请检查系统关联或文件是否存在', { error: true });
  };

  const paint = (): void => {
    body.replaceChildren();
    const storageText = dirText ? `存放目录：${dirText}` : `存放目录：${cfg.storageLabel}`;
    body.appendChild(note(cfg.noteText(storageText)));
    const box = card();
    box.style.marginTop = '12px';
    const head = el('div', {
      class: 'row',
      style: 'justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px',
    });
    head.appendChild(el('h3', { style: 'margin:0;font-size:14px' }, esc(`书架里的${cfg.itemLabel}（${items.length} 个）`)));
    const tools = el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;align-items:center' });
    tools.appendChild(uploadBtn);
    if (items.length) {
      if (!batchMode) {
        const bm = button('批量管理', 'ghost', () => {
          batchMode = true;
          selected.clear();
          paint();
        });
        bm.classList.add('sm');
        tools.appendChild(bm);
      } else {
        const allSelected = items.length > 0 && items.every((i) => selected.has(i.path));
        const selAll = button(allSelected ? '取消全选' : '全选', 'ghost', () => {
          if (allSelected) selected.clear();
          else for (const i of items) selected.add(i.path);
          paint();
        });
        selAll.classList.add('sm');
        tools.appendChild(selAll);
        const expSel = button(`导出所选（${selected.size}）`, 'ghost');
        expSel.classList.add('sm');
        expSel.disabled = selected.size === 0;
        expSel.addEventListener('click', async () => {
          const names = [...selected];
          if (!names.length) return;
          setLoading(expSel, '准备导出…');
          const r = await exportShelfFiles({ path: cfg.exportEndpoint, body: { names } });
          setLoading(expSel, null);
          if (r?.canceled) return;
          if (!r?.ok) {
            toast(r?.error || '导出失败', { error: true });
            return;
          }
          const failed = r.failed || [];
          toast(
            failed.length
              ? `已导出 ${r.count ?? names.length} 个文件到 ${r.folder || '所选文件夹'}，${failed.length} 个失败：${failed[0].error || ''}`
              : `已导出 ${r.count ?? names.length} 个文件（原格式）到：${r.folder || '所选文件夹'}`,
            failed.length ? { error: true } : undefined,
          );
        });
        tools.appendChild(expSel);
        const delSel = button(`删除所选（${selected.size}）`, 'ghost', () => void removeItems([...selected]));
        delSel.classList.add('sm');
        delSel.disabled = selected.size === 0;
        tools.appendChild(delSel);
        const exit = button('退出批量', 'ghost', () => {
          batchMode = false;
          selected.clear();
          paint();
        });
        exit.classList.add('sm');
        tools.appendChild(exit);
      }
    }
    if (cfg.embedded) {
      refreshBtn.classList.add('sm');
      tools.appendChild(refreshBtn);
    }
    head.appendChild(tools);
    box.appendChild(head);

    if (!items.length) {
      box.appendChild(emptyState(cfg.emptyText));
      body.appendChild(box);
      return;
    }

    const grid = el('div', { class: 'html-shelf-grid' });
    for (const it of items) {
      const titleText = cfg.titleOf(it);
      const isSel = selected.has(it.path);
      const cardEl = el('div', {
        class: `html-shelf-card${isSel ? ' selected' : ''}`,
        role: 'button',
        tabindex: '0',
        title: batchMode ? `选择：${titleText}` : `用默认软件打开：${titleText}`,
      });
      const top = el('div', { class: 'html-shelf-card-top' });
      if (batchMode) {
        const cb = el('input', { type: 'checkbox', class: 'html-shelf-select' }) as HTMLInputElement;
        cb.checked = isSel;
        cb.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('change', () => {
          if (selected.has(it.path)) selected.delete(it.path);
          else selected.add(it.path);
          paint();
        });
        top.appendChild(cb);
      }
      top.appendChild(el('div', { class: 'html-shelf-title', style: 'flex:1;min-width:0' }, esc(titleText)));
      if (!batchMode) {
        const del = button('删除', 'ghost', () => void removeItems([it.path], it));
        del.classList.add('sm');
        del.style.flexShrink = '0';
        del.addEventListener('click', (e) => e.stopPropagation());
        top.appendChild(del);
      }
      cardEl.appendChild(top);
      cardEl.appendChild(el('div', { class: 'html-shelf-meta' }, esc(cfg.metaOf(it))));
      cardEl.appendChild(el('div', { class: 'html-shelf-meta mono' }, esc(it.path)));
      const act = (): void => {
        if (batchMode) {
          if (selected.has(it.path)) selected.delete(it.path);
          else selected.add(it.path);
          paint();
          return;
        }
        void openItem(it);
      };
      cardEl.addEventListener('click', act);
      cardEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          act();
        }
      });
      grid.appendChild(cardEl);
    }
    box.appendChild(grid);
    body.appendChild(box);
  };

  const removeItems = async (keys: string[], single?: ShelfFileItem): Promise<void> => {
    const list = keys.filter(Boolean);
    if (!list.length) return;
    const copy = single
      ? cfg.deleteOneConfirm(single, cfg.titleOf(single))
      : cfg.deleteManyConfirm(list.length);
    const ok = await modal({
      title: copy.title,
      body: copy.body,
      confirmLabel: list.length > 1 ? `删除 ${list.length} 个` : '删除',
      cancelLabel: '取消',
      danger: true,
    });
    if (!ok) return;
    const r = await api<DeleteResult>(cfg.deleteEndpoint, 'POST', { names: list });
    if (!r.ok || !r.data || r.data.ok === false) {
      toast(r.data?.error || r.error || '删除失败', { error: true });
      return;
    }
    const deleted = r.data.deleted || [];
    const failed = r.data.failed || [];
    if (failed.length) {
      toast(`已删除 ${deleted.length} 个，${failed.length} 个失败：${failed[0].error || '未知原因'}`, { error: true });
    } else {
      toast(list.length > 1 ? `已删除 ${deleted.length} 个${cfg.itemLabel}（已备份到 .backups/）` : `已删除${cfg.itemLabel}（已备份到 .backups/）`);
    }
    for (const k of list) selected.delete(k);
    if (!selected.size) batchMode = false;
    await load(false);
  };

  const load = async (showSkeleton: boolean): Promise<void> => {
    if (showSkeleton) body.replaceChildren(skeleton('list', 4));
    const r = await api<ShelfPayload>(cfg.endpoint);
    if (!root.isConnected) return;
    if (!r.ok) {
      body.replaceChildren(errorState(r, () => void load(true)));
      return;
    }
    items = Array.isArray(r.data?.items) ? r.data!.items! : [];
    dirText = String(r.data?.dir || '');
    for (const k of [...selected]) {
      if (!items.some((i) => i.path === k)) selected.delete(k);
    }
    paint();
  };

  await load(true);
}
