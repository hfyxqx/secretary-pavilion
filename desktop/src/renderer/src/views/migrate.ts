import { el } from '../shared.js';
import { pageHeader, note } from '../ui.js';
import { renderMigrateTab } from './legacy_tabs.js';

export async function renderMigrate(host: HTMLElement, opts?: { file?: string; sessionId?: string }): Promise<void> {
  void opts;
  const root = el('div');
  root.appendChild(pageHeader('迁移', '把别的助手的人格、记忆和技能搬进来'));
  root.appendChild(note('这一页还是旧版实现，M4 会重写。'));
  const body = el('div');
  root.appendChild(body);
  host.replaceChildren(root);
  await renderMigrateTab(body);
}
