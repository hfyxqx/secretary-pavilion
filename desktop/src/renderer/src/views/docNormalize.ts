import { api, el } from '../shared.js';
import { button, card, modal, note, toast } from '../ui.js';

interface NormalizeChange {
  type?: string;
  file?: string;
  heading?: string;
  value?: string;
  lineNo?: number;
  reason?: string;
  target?: { key?: string; title?: string };
  preview?: string[];
}

interface NormalizePreview {
  nothingToDo?: boolean;
  summary?: Record<string, number>;
  files?: Record<string, { beforeChars?: number; afterChars?: number }>;
  changes?: NormalizeChange[];
}

const TYPE_LABEL: Record<string, string> = {
  'move-section': '整节搬出',
  'move-line': '条目搬出',
  'rewrite-line': '改写为指针',
  'fix-missing-ref': '清理失效引用',
  'remove-missing-index': '清理失效索引',
};

const TYPE_TONE: Record<string, string> = {
  'move-section': 'move',
  'move-line': 'move',
  'rewrite-line': 'rewrite',
  'fix-missing-ref': 'clean',
  'remove-missing-index': 'clean',
};

/** 夜间回路页的「文档整理」卡片：预览 → 确认 → 备份后执行（服务端完成全部搬运/清理）。 */
export function renderDocNormalizeCard(onSaved?: () => void): HTMLElement {
  const root = card('文档整理（拆分搬运）');
  root.appendChild(
    note(
      '把核心文档（AGENTS.md / MEMORY.md）里的本机路径、软件专属说明搬到 tools.md 对应分节（只对该 agent 注入），并清理指向不存在项目文件的索引。执行前自动备份到 archive/normalize-*，可随时找回。',
    ),
  );
  const box = el('div', { style: 'margin-top:10px' });
  root.appendChild(box);
  const actions = el('div', { class: 'row', style: 'margin-top:10px' });
  const refreshBtn = button('刷新预览', 'ghost');
  const applyBtn = button('备份并整理', 'primary');
  applyBtn.disabled = true;
  actions.appendChild(refreshBtn);
  actions.appendChild(applyBtn);
  root.appendChild(actions);

  let current: NormalizePreview | null = null;

  const renderChange = (c: NormalizeChange): HTMLElement => {
    const item = el('div', { class: 'list-item', style: 'cursor:default;align-items:stretch' });
    const tone = TYPE_TONE[c.type || ''] || 'clean';
    const head = el('div', { class: 'row' });
    head.appendChild(el('span', { class: `tag ${tone}` }, TYPE_LABEL[c.type || ''] || c.type || '改动'));
    const fileLabel = c.file || '';
    const targetLabel = c.target?.title ? ` → ${c.target.title}` : '';
    const extra = c.heading ? ` · ${c.heading}` : c.value ? ` · ${c.value}` : '';
    const where = el('span', { class: 'muted', style: 'font-size:12px' }, `${fileLabel}${extra}${targetLabel}`);
    head.appendChild(where);
    item.appendChild(head);
    if (c.preview?.length) {
      const pre = el('div', { class: 'pre', style: 'margin-top:6px;font-size:11.5px;white-space:pre-wrap;max-height:140px;overflow:auto' });
      pre.textContent = c.preview.join('\n');
      item.appendChild(pre);
    }
    return item;
  };

  const renderPreview = (p: NormalizePreview): void => {
    box.replaceChildren();
    const changes = p.changes || [];
    if (p.nothingToDo || !changes.length) {
      applyBtn.disabled = true;
      box.appendChild(el('div', { class: 'status-box ok' }, '文档已整洁，没有要搬运或清理的条目。'));
      return;
    }
    const s = p.summary || {};
    const fileBits = Object.entries(p.files || {})
      .filter(([, f]) => (f.beforeChars ?? 0) !== (f.afterChars ?? 0))
      .map(([name, f]) => `${name} ${f.beforeChars}→${f.afterChars} 字符`);
    box.appendChild(
      el(
        'div',
        { class: 'status-box ok' },
        `待整理 ${changes.length} 处：整节 ${s.moveSections || 0} · 条目 ${s.moveLines || 0} · 改写 ${s.rewriteLines || 0} · 失效引用 ${s.fixMissingRefs || 0} · 失效索引 ${s.removeMissingIndex || 0}${fileBits.length ? `（${fileBits.join('；')}）` : ''}`,
      ),
    );
    const list = el('div', { style: 'margin-top:8px;max-height:260px;overflow:auto' });
    for (const c of changes) list.appendChild(renderChange(c));
    box.appendChild(list);
    applyBtn.disabled = false;
  };

  const load = async (): Promise<void> => {
    refreshBtn.disabled = true;
    box.replaceChildren(el('div', { class: 'muted', style: 'font-size:12px' }, '正在检查…'));
    const r = await api<NormalizePreview>('/v1/admin/consciousness/docs/normalize');
    refreshBtn.disabled = false;
    if (!r.ok) {
      applyBtn.disabled = true;
      box.replaceChildren(el('div', { class: 'status-box err' }, r.error || '读取预览失败'));
      return;
    }
    current = r.data || {};
    renderPreview(current);
  };

  refreshBtn.addEventListener('click', () => void load());
  applyBtn.addEventListener('click', async () => {
    if (!current?.changes?.length) return;
    const s = current.summary || {};
    const msg = el('div', { style: 'white-space:pre-wrap;line-height:1.8;font-size:12.5px' });
    msg.textContent =
      `将执行 ${current.changes.length} 处改动：\n` +
      `· 整节搬出 ${s.moveSections || 0} 处\n` +
      `· 条目/路径搬出 ${s.moveLines || 0} 条\n` +
      `· 改写为指针 ${s.rewriteLines || 0} 条\n` +
      `· 清理失效引用 ${s.fixMissingRefs || 0} 条\n` +
      `· 清理失效索引 ${s.removeMissingIndex || 0} 条\n\n` +
      '执行前会自动备份原文档到 archive/normalize-*。';
    const ok = await modal({ title: '确认整理文档', body: msg, confirmLabel: '备份并执行' });
    if (!ok) return;
    applyBtn.disabled = true;
    const r = await api('/v1/admin/consciousness/docs/normalize', 'POST', { apply: true });
    if (!r.ok) {
      toast(r.error || '文档整理失败', { error: true });
      await load();
      return;
    }
    const total = r.data?.summary?.total ?? 0;
    const ledger = r.data?.ledger ? `（记录：${r.data.ledger}）` : '';
    toast(r.data?.applied ? `文档整理完成：${total} 处${ledger}` : '没有需要整理的条目');
    await load();
    onSaved?.();
  });

  void load();
  return root;
}
