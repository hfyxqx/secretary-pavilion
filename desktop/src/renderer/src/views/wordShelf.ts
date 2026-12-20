import { api, el, esc, fmtBytes, fmtTime } from '../shared.js';
import { errorState } from '../errors.js';
import { button, emptyState, note, pageHeader, skeleton, toast } from '../ui.js';

interface WordItem {
  name: string;
  title?: string;
  ext?: string;
  path: string;
  fullPath?: string;
  size?: number;
  mtime?: number;
}

interface WordShelfPayload {
  ok?: boolean;
  dir?: string;
  items?: WordItem[];
}

async function openInDefaultApp(target: string): Promise<boolean> {
  const bridge = window.secretaryPavilion as unknown as { openPath?: (t: string) => Promise<boolean> };
  if (typeof bridge?.openPath !== 'function') return false;
  try {
    return (await bridge.openPath(target)) === true;
  } catch {
    return false;
  }
}

/** Word 书架：列出知识库根目录 文本/ 下全部文档，点击跳转到系统默认软件打开。 */
export async function renderWordShelf(host: HTMLElement, opts?: { embedded?: boolean }): Promise<void> {
  const root = el('div');
  const refreshBtn = button('刷新', 'ghost', () => void load(true));
  if (!opts?.embedded) {
    root.appendChild(
      pageHeader('Word 书架', '收着单发的 Word / PDF / 文本等文档；点一张卡片就用系统默认软件打开', [refreshBtn]),
    );
  }
  const body = el('div');
  root.appendChild(body);
  host.replaceChildren(root);

  const load = async (showSkeleton: boolean): Promise<void> => {
    if (showSkeleton) body.replaceChildren(skeleton('list', 4));
    const r = await api<WordShelfPayload>('/v1/admin/consciousness/kb/word');
    if (!root.isConnected) return;
    if (!r.ok) {
      body.replaceChildren(errorState(r, () => void load(true)));
      return;
    }
    paint(r.data || {});
  };

  const paint = (data: WordShelfPayload): void => {
    body.replaceChildren();
    const items = Array.isArray(data.items) ? data.items : [];
    const dirText = data.dir ? `存放目录：${data.dir}` : '存放目录：文本/';
    body.appendChild(
      note(`${dirText}。聊天里单发 .docx/.doc/.rtf/.wps/.pdf/.txt 文档附件会自动存进这里；点击卡片由系统默认软件打开，管理端不内嵌预览。`),
    );
    const box = el('div', { class: 'card', style: 'margin-top:12px' });
    const head = el('div', {
      class: 'row',
      style: 'justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px',
    });
    head.appendChild(el('h3', { style: 'margin:0;font-size:14px' }, esc(`书架里的文档（${items.length} 个）`)));
    if (opts?.embedded) head.appendChild(refreshBtn);
    box.appendChild(head);

    if (!items.length) {
      box.appendChild(
        emptyState('书架还是空的。给 agent 发一份 Word / PDF / TXT 等文档附件（不附文字），会自动存进这里。'),
      );
      body.appendChild(box);
      return;
    }

    const grid = el('div', { class: 'html-shelf-grid' });
    for (const it of items) {
      const titleText = it.title || it.name.replace(/\.[^.]+$/, '');
      const openTarget = it.fullPath || it.path;
      const open = async (): Promise<void> => {
        const ok = await openInDefaultApp(openTarget);
        if (!ok) toast('没能用默认软件打开这个文件，请检查系统关联或文件是否存在', { error: true });
      };
      const item = el('button', {
        type: 'button',
        class: 'html-shelf-card',
        title: `用默认软件打开：${it.name}`,
        style: 'text-align:left;color:inherit;font:inherit;cursor:pointer',
      });
      item.appendChild(el('div', { class: 'html-shelf-title' }, esc(titleText)));
      const meta = [it.ext ? it.ext.toUpperCase() : '', fmtBytes(it.size), it.mtime ? fmtTime(it.mtime) : '']
        .filter(Boolean)
        .join(' · ');
      item.appendChild(el('div', { class: 'html-shelf-meta' }, esc(meta)));
      item.appendChild(el('div', { class: 'html-shelf-meta mono' }, esc(it.path)));
      item.addEventListener('click', () => void open());
      grid.appendChild(item);
    }
    box.appendChild(grid);
    body.appendChild(box);
  };

  await load(true);
}
