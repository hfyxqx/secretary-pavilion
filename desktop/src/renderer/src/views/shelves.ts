import { el, esc } from '../shared.js';
import { pageHeader, segmented } from '../ui.js';
import { renderSkills } from './skills.js';
import { renderHtmlShelf } from './htmlShelf.js';
import { renderWordShelf } from './wordShelf.js';

export type ShelfTab = 'skills' | 'html' | 'word';

const TAB_KEY = 'secretary-pavilion.shelvesTab';

function readTab(): ShelfTab {
  try {
    const v = localStorage.getItem(TAB_KEY);
    if (v === 'html' || v === 'word' || v === 'skills') return v;
  } catch {
    // ignore storage failures
  }
  return 'skills';
}

function saveTab(tab: ShelfTab): void {
  try {
    localStorage.setItem(TAB_KEY, tab);
  } catch {
    // ignore storage failures
  }
}

export async function renderShelves(
  host: HTMLElement,
  opts?: { file?: string; sessionId?: string; shelf?: string },
): Promise<void> {
  const initial: ShelfTab = opts?.shelf === 'html' || opts?.shelf === 'word' || opts?.shelf === 'skills' ? opts.shelf : readTab();
  const root = el('div');
  const autoHint = el('div', { class: 'shelf-auto-hint', role: 'note', title: '聊天里只发一个文件、不附文字时会自动入库，不调用模型' });
  autoHint.appendChild(el('span', { class: 'shelf-auto-hint-badge' }, '单发自动入库'));
  autoHint.appendChild(
    el(
      'div',
      { class: 'shelf-auto-hint-text' },
      `${esc('聊天里只发')}<strong>文件</strong>${esc('、不附文字即可自动存入：')}<code>.html</code> → HTML 书架；<code>.docx/.doc/.rtf/.wps/.pdf/.txt</code> → Word 书架`,
    ),
  );
  root.appendChild(pageHeader('书架', '技能、HTML 学习页和 Word 文档都收在这里', [autoHint]));
  const content = el('div');

  const tabs = segmented(
    [
      { key: 'skills', label: 'Skill 书架' },
      { key: 'html', label: 'HTML 书架' },
      { key: 'word', label: 'Word 书架' },
    ],
    initial,
    (key) => {
      const tab = key as ShelfTab;
      saveTab(tab);
      void paint(tab);
    },
  );
  root.appendChild(tabs.root);
  root.appendChild(content);
  host.replaceChildren(root);

  const paint = async (tab: ShelfTab): Promise<void> => {
    const pane = el('div');
    content.replaceChildren(pane);
    if (tab === 'html') {
      await renderHtmlShelf(pane, { embedded: true });
    } else if (tab === 'word') {
      await renderWordShelf(pane, { embedded: true });
    } else {
      await renderSkills(pane, { embedded: true, file: opts?.file, sessionId: opts?.sessionId });
    }
  };

  await paint(initial);
}
