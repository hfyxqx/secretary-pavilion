import { api, el } from '../shared.js';
import { pageHeader, note } from '../ui.js';
import { renderControlTab } from './legacy_tabs.js';
import type { ScheduleStatus } from './legacy_tabs.js';

export async function renderOps(host: HTMLElement, opts?: { file?: string; sessionId?: string }): Promise<void> {
  void opts;
  const root = el('div');
  root.appendChild(pageHeader('夜间回路与健康', '昨晚跑了什么、跑得怎么样、现在手动跑一次'));
  root.appendChild(note('这一页还是旧版实现，M4 会重写。'));
  const body = el('div');
  root.appendChild(body);
  host.replaceChildren(root);
  const st = await api('/v1/admin/consciousness/status');
  renderControlTab(body, (st.ok ? st.data : {}) as ScheduleStatus, () => void renderOps(host));
}
