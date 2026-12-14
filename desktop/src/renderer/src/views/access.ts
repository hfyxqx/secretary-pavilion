import { el } from '../shared.js';
import { pageHeader, note } from '../ui.js';
import { mountAccessPanel } from '../views_access.js';

export async function renderAccessPage2(host: HTMLElement, opts?: { file?: string; sessionId?: string }): Promise<void> {
  void opts;
  const root = el('div');
  root.appendChild(pageHeader('远程访问', '出门在外也能连上代理'));
  root.appendChild(note('这一页还是旧版实现，M4 会重写。'));
  const body = el('div');
  root.appendChild(body);
  host.replaceChildren(root);
  await mountAccessPanel(body);
}
