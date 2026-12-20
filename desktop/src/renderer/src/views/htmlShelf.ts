import { api, el, esc, fmtBytes, fmtTime } from '../shared.js';
import { errorState } from '../errors.js';
import { button, card, emptyState, note, pageHeader, skeleton, toast } from '../ui.js';

interface HtmlItem {
  name: string;
  title?: string;
  path: string;
  fullPath?: string;
  size?: number;
  mtime?: number;
}

interface HtmlShelfPayload {
  ok?: boolean;
  dir?: string;
  items?: HtmlItem[];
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

/** HTML 书架：列出 40-知识/html书架/ 下全部 HTML，点击跳转到系统默认软件打开。 */
export async function renderHtmlShelf(host: HTMLElement, opts?: { embedded?: boolean }): Promise<void> {
  const root = el('div');
  const refreshBtn = button('刷新', 'ghost', () => void load(true));
  if (!opts?.embedded) {
    root.appendChild(
      pageHeader('HTML 书架', '伴学攒下来的 HTML 学习页面；点一张卡片就用系统默认软件打开', [refreshBtn]),
    );
  }
  const body = el('div');
  root.appendChild(body);
  host.replaceChildren(root);

  const load = async (showSkeleton: boolean): Promise<void> => {
    if (showSkeleton) body.replaceChildren(skeleton('list', 4));
    const r = await api<HtmlShelfPayload>('/v1/admin/consciousness/kb/html');
    if (!root.isConnected) return;
    if (!r.ok) {
      body.replaceChildren(errorState(r, () => void load(true)));
      return;
    }
    paint(r.data || {});
  };

  const paint = (data: HtmlShelfPayload): void => {
    body.replaceChildren();
    const items = Array.isArray(data.items) ? data.items : [];
    const dirText = data.dir ? `存放目录：${data.dir}` : '存放目录：40-知识/html书架/';
    body.appendChild(
      note(`${dirText}。聊天里单发 .html 附件会自动存进这里；点击卡片由系统默认软件打开，管理端不内嵌预览。`),
    );
    const box = el('div', { class: 'card', style: 'margin-top:12px' });
    const head = el('div', {
      class: 'row',
      style: 'justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px',
    });
    head.appendChild(el('h3', { style: 'margin:0;font-size:14px' }, esc(`书架里的 HTML（${items.length} 个）`)));
    if (opts?.embedded) head.appendChild(refreshBtn);
    box.appendChild(head);

    if (!items.length) {
      box.appendChild(emptyState('书架还是空的。给 agent 发一份 .html 附件（不附文字），会自动存进这里。'));
      body.appendChild(box);
      return;
    }

    const grid = el('div', { class: 'html-shelf-grid' });
    for (const it of items) {
      const titleText = it.title || it.name.replace(/\.html?$/i, '');
      const openTarget = it.fullPath || it.path;
      const open = async (): Promise<void> => {
        const ok = await openInDefaultApp(openTarget);
        if (!ok) toast('没能用默认软件打开这个文件，请检查系统关联或文件是否存在', { error: true });
      };
      const item = el('button', {
        type: 'button',
        class: 'html-shelf-card',
        title: `用默认软件打开：${titleText}`,
        style: 'text-align:left;color:inherit;font:inherit;cursor:pointer',
      });
      item.appendChild(el('div', { class: 'html-shelf-title' }, esc(titleText)));
      const meta = [fmtBytes(it.size), it.mtime ? fmtTime(it.mtime) : ''].filter(Boolean).join(' · ');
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
