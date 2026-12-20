import { collapseContext, lineDiff, renderDiff } from './diff.js';
import { el, esc } from './shared.js';
import { modal, note } from './ui.js';

export interface ConfirmDiffOptions {
  title: string;
  /** 支持 {added} / {removed} 占位符，自动替换成实际行数 */
  header?: string;
  before: string;
  after: string;
  extra?: HTMLElement[];
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

/** 统一的「保存前看差异再确认」弹窗：向导编辑器、长期记忆等编辑入口共用。 */
export async function confirmTextDiff(opts: ConfirmDiffOptions): Promise<boolean> {
  const rows = collapseContext(lineDiff(opts.before, opts.after));
  const added = rows.filter((r) => r.kind === 'add').length;
  const removed = rows.filter((r) => r.kind === 'del').length;
  const box = el('div');
  if (opts.header) {
    const head = note(opts.header.replace('{added}', String(added)).replace('{removed}', String(removed)), 'warn');
    head.style.marginBottom = '8px';
    box.appendChild(head);
  }
  for (const extra of opts.extra || []) box.appendChild(extra);
  box.appendChild(renderDiff(rows));
  return modal({
    title: opts.title,
    body: box,
    confirmLabel: opts.confirmLabel || '确认保存',
    cancelLabel: opts.cancelLabel || '取消',
    danger: opts.danger !== false,
  });
}
