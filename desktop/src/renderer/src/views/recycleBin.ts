import { api, el, esc, fmtBytes, fmtTime } from '../shared.js';
import { setDirtyProbe } from '../dirty.js';
import { errorState } from '../errors.js';
import {
  badge,
  button,
  card,
  emptyState,
  modal,
  note,
  pageHeader,
  setLoading,
  skeleton,
  toast,
} from '../ui.js';

interface RecycleItem {
  name: string;
  kind?: string;
  label?: string;
  restorable?: boolean;
  createdAt?: number;
  expiresAt?: number;
  sizeBytes?: number;
  sessionCount?: number;
  kbFileCount?: number;
}

interface RecyclePayload {
  ok?: boolean;
  retentionDays?: number;
  items?: RecycleItem[];
  totalBytes?: number;
  removed?: string[];
  restored?: {
    sessions?: number;
    sessionsSkipped?: number;
    kbFiles?: number;
    kbFilesSkipped?: number;
    events?: number;
    nodes?: number;
    archives?: number;
    files?: number;
    filesSkipped?: number;
    filesOverwritten?: number;
  };
  warnings?: string[];
  error?: string;
}

export async function renderRecycleBin(host: HTMLElement): Promise<void> {
  const root = el('div');
  const refreshBtn = button('刷新', 'ghost', () => void load(false));
  root.appendChild(pageHeader('回收站', '管理删除留下的备份：可还原、彻底删除，或设置自动彻底删除时间', [refreshBtn]));
  const body = el('div');
  root.appendChild(body);
  host.replaceChildren(root);

  const load = async (initial: boolean): Promise<void> => {
    if (initial) body.replaceChildren(skeleton('detail', 4));
    else setLoading(refreshBtn, '读取中…');
    const r = await api<RecyclePayload>('/v1/admin/recycle-bin');
    if (!initial) setLoading(refreshBtn, null);
    if (!root.isConnected) return;
    if (!r.ok || !r.data || r.data.ok === false) {
      body.replaceChildren(errorState(r, () => void load(true)));
      return;
    }
    paint(r.data);
  };

  const paint = (data: RecyclePayload): void => {
    body.replaceChildren();
    const items = Array.isArray(data.items) ? data.items : [];
    const days = Math.max(0, Number(data.retentionDays) || 0);

    // ---- 自动彻底删除设置 ----
    const settingsCard = card('自动彻底删除');
    settingsCard.appendChild(
      note('超过保留天数的删除备份会被服务端定时自动彻底删除；填 0 表示永不自动删除。保存设置后会立即检查并清理已过期备份。'),
    );
    const row = el('div', { class: 'row', style: 'margin-top:10px;align-items:center;gap:8px' });
    const daysInput = el('input', { type: 'number', min: '0', max: '3650', step: '1' }) as HTMLInputElement;
    daysInput.value = String(days);
    daysInput.style.width = '96px';
    setDirtyProbe(() => Number(daysInput.value) !== days && daysInput.value.trim() !== '');
    row.appendChild(daysInput);
    row.appendChild(el('span', { class: 'muted', style: 'font-size:12.5px' }, '天后自动彻底删除（0 = 不自动）'));
    const saveBtn = button('保存设置', 'primary');
    saveBtn.addEventListener('click', async () => {
      const raw = Number(daysInput.value);
      if (!Number.isFinite(raw) || raw < 0 || raw > 3650) {
        toast('保留天数需为 0–3650 的整数', { error: true });
        return;
      }
      setLoading(saveBtn, '保存中…');
      const r = await api<RecyclePayload>('/v1/admin/recycle-bin/settings', 'PUT', { retentionDays: Math.floor(raw) });
      setLoading(saveBtn, null);
      if (!r.ok || !r.data || r.data.ok === false) {
        toast(r.error || r.data?.error || '保存设置失败', { error: true });
        return;
      }
      const removed = Array.isArray(r.data.removed) ? r.data.removed.length : 0;
      toast(removed ? `已保存；并立即清除了 ${removed} 份过期备份` : '已保存');
      await load(false);
    });
    row.appendChild(saveBtn);
    settingsCard.appendChild(row);
    body.appendChild(settingsCard);

    // ---- 删除备份列表 ----
    const listCard = card(`删除备份（${items.length}）`);
    listCard.appendChild(
      note(
        items.length
          ? `共 ${items.length} 份，合计 ${fmtBytes(data.totalBytes || 0)}。删除备份还原只补回当前不存在的文件；旧版备份（覆盖前）还原会覆盖当前同名文件。`
          : '清理聊天记录、删除书架条目等操作留下的备份会出现在这里，可还原或彻底删除。',
      ),
    );
    if (!items.length) {
      listCard.appendChild(emptyState('回收站是空的。'));
      body.appendChild(listCard);
      return;
    }
    const list = el('div', { class: 'list', style: 'margin-top:10px' });
    for (const item of items) {
      const box = el('div', { class: 'list-item', style: 'cursor:default;padding:12px' });
      const head = el('div', { class: 'row', style: 'justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap' });
      const headLeft = el('div', { class: 'row', style: 'gap:6px;align-items:center;flex-wrap:wrap;min-width:0' });
      headLeft.appendChild(badge(item.label || '删除备份', item.kind === 'session-cleanup' ? 'off' : 'plain'));
      headLeft.appendChild(el('span', { class: 'mono muted', style: 'font-size:11.5px;word-break:break-all' }, esc(item.name)));
      head.appendChild(headLeft);
      const actions = el('div', { class: 'row', style: 'gap:6px;flex:0 0 auto' });
      if (item.restorable) {
        const restoreBtn = button('还原', 'ghost');
        restoreBtn.classList.add('sm');
        restoreBtn.addEventListener('click', async () => {
          if (String(item.kind || '').startsWith('shelf-old-')) {
            const ok = await modal({
              title: `还原旧版「${item.name}」？`,
              body: '会用这份旧版备份覆盖当前同名文件，当前新版不会另行备份。',
              confirmLabel: '覆盖还原',
              cancelLabel: '取消',
              danger: true,
            });
            if (!ok) return;
          }
          setLoading(restoreBtn, '还原中…');
          const r = await api<RecyclePayload>('/v1/admin/recycle-bin/restore', 'POST', { name: item.name });
          setLoading(restoreBtn, null);
          if (!r.ok || !r.data || r.data.ok === false) {
            toast(r.error || r.data?.error || '还原失败', { error: true });
            return;
          }
          const re = r.data.restored || {};
          const bits = [];
          if (re.sessions) bits.push(`会话 ${re.sessions} 条`);
          if (re.kbFiles) bits.push(`知识库导出 ${re.kbFiles} 篇`);
          if (re.events) bits.push(`事件 ${re.events} 条`);
          if (re.files) bits.push(`文件 ${re.files} 个${re.filesOverwritten ? `（覆盖 ${re.filesOverwritten} 个）` : ''}`);
          toast(`已还原${bits.length ? `：${bits.join('、')}` : ''}${r.data.warnings?.length ? `（${r.data.warnings[0]}）` : ''}`);
          await load(false);
        });
        actions.appendChild(restoreBtn);
      }
      const purgeBtn = button('彻底删除', 'ghost');
      purgeBtn.classList.add('sm');
      purgeBtn.addEventListener('click', async () => {
        const ok = await modal({
          title: `彻底删除「${item.name}」？`,
          body: '会永久删除这份备份目录，删除后无法再从回收站恢复。里面保存的会话、知识库导出和状态库副本都会一起消失。',
          confirmLabel: '彻底删除',
          cancelLabel: '取消',
          danger: true,
        });
        if (!ok) return;
        setLoading(purgeBtn, '删除中…');
        const r = await api<RecyclePayload>('/v1/admin/recycle-bin/purge', 'POST', { name: item.name });
        setLoading(purgeBtn, null);
        if (!r.ok || !r.data || r.data.ok === false) {
          toast(r.error || r.data?.error || '彻底删除失败', { error: true });
          return;
        }
        toast('已彻底删除备份');
        await load(false);
      });
      actions.appendChild(purgeBtn);
      head.appendChild(actions);
      box.appendChild(head);

      const metaBits = [`创建于 ${fmtTime(item.createdAt)}`, fmtBytes(item.sizeBytes || 0)];
      if (item.kind === 'session-cleanup' || item.kind === 'session-delete') {
        metaBits.push(`会话 ${item.sessionCount || 0} 条`, `知识库导出 ${item.kbFileCount || 0} 篇`);
      } else if (item.kbFileCount) {
        metaBits.push(`文件 ${item.kbFileCount} 篇`);
      }
      box.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' }, esc(metaBits.join(' · '))));
      box.appendChild(
        el(
          'div',
          { class: 'muted', style: 'font-size:11.5px;margin-top:4px' },
          esc(item.expiresAt ? `将于 ${fmtTime(item.expiresAt)} 自动彻底删除` : '不会自动彻底删除'),
        ),
      );
      list.appendChild(box);
    }
    listCard.appendChild(list);
    body.appendChild(listCard);
  };

  await load(true);
}
