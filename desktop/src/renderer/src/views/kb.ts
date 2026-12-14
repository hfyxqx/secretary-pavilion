import { el } from '../shared.js';
import { pageHeader, note } from '../ui.js';
import { renderKbTab } from './legacy_tabs.js';

export async function renderKb(host: HTMLElement, opts?: { file?: string; sessionId?: string }): Promise<void> {
  void opts;
  const root = el('div');
  root.appendChild(pageHeader('知识库', '人类可读的那一层'));
  root.appendChild(note('这一页还是旧版实现，M4 会重写。'));
  const body = el('div');
  root.appendChild(body);
  host.replaceChildren(root);
  await renderKbTab(body);
}
