import { api, CORE_FILES, el, esc, fmtTime, page, toast } from './shared.js';

export async function renderSessions(main: HTMLElement): Promise<void> {
  const root = page('对话记录', '代理替你保存的完整对话（两边看到的始终一致）');
  const split = el('div', { class: 'split' });
  const side = el('div', { class: 'side list' });
  const detail = el('div', { class: 'card' });
  detail.appendChild(el('div', { class: 'empty' }, '左侧选择一个对话'));
  split.appendChild(side);
  split.appendChild(detail);
  root.appendChild(split);
  main.replaceChildren(root);

  const r = await api('/v1/sessions');
  const sessions = r.data?.sessions || [];
  if (!sessions.length) {
    side.appendChild(el('div', { class: 'empty' }, '还没有对话'));
    return;
  }
  for (const s of sessions) {
    const item = el('div', { class: 'list-item' });
    item.appendChild(el('div', { style: 'font-size:13px' }, esc(String(s.lastUser || s.id).slice(0, 40))));
    item.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, `${fmtTime(s.updatedAt)} · ${s.messageCount} 条`));
    const badges = el('div', { class: 'row', style: 'margin-top:6px' });
    if (s.pinned) badges.appendChild(el('span', { class: 'tag ok' }, '固定'));
    if (s.archived) badges.appendChild(el('span', { class: 'tag' }, '已归档'));
    if ((s.kind || 'chat') !== 'chat') badges.appendChild(el('span', { class: 'tag' }, String(s.kind)));
    if (badges.children.length) item.appendChild(badges);

    const actions = el('div', { class: 'row', style: 'margin-top:6px' });
    const actionBtn = (label: string, fn: () => Promise<void>) => {
      const btn = el('button', { class: 'btn ghost', style: 'font-size:11.5px;padding:2px 8px' }, label);
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        btn.setAttribute('disabled', 'disabled');
        await fn();
        btn.removeAttribute('disabled');
      });
      actions.appendChild(btn);
    };
    actionBtn(s.pinned ? '取消固定' : '固定', async () => {
      const out = await api(`/v1/admin/sessions/${encodeURIComponent(s.id)}/pin`, 'POST', { pinned: !s.pinned });
      toast(out.ok ? '已更新固定状态' : out.error || '操作失败', !out.ok);
      if (out.ok) void renderSessions(main);
    });
    if (!s.archived) {
      actionBtn('归档', async () => {
        const out = await api(`/v1/admin/sessions/${encodeURIComponent(s.id)}/archive`, 'POST', {});
        toast(out.ok ? '已归档（导出到知识库 20-对话）' : out.error || '归档失败', !out.ok);
        if (out.ok) void renderSessions(main);
      });
      actionBtn('删除', async () => {
        if (!window.confirm('删除该会话？内容会先压缩进归档，可随时恢复。')) return;
        const out = await api(`/v1/admin/sessions/${encodeURIComponent(s.id)}`, 'DELETE');
        toast(out.ok ? '已删除（可从归档恢复）' : out.error || '删除失败', !out.ok);
        if (out.ok) void renderSessions(main);
      });
    } else {
      actionBtn('恢复', async () => {
        const out = await api(`/v1/admin/sessions/${encodeURIComponent(s.id)}/restore`, 'POST', {});
        toast(out.ok ? '已从归档恢复' : out.error || '恢复失败', !out.ok);
        if (out.ok) void renderSessions(main);
      });
    }
    item.appendChild(actions);

    item.addEventListener('click', async () => {
      detail.replaceChildren(el('div', { class: 'muted' }, '加载中…'));
      const out = await api(`/v1/sessions/${encodeURIComponent(s.id)}`);
      if (!out.ok) {
        detail.replaceChildren(el('div', { class: 'empty' }, esc(out.error)));
        return;
      }
      detail.replaceChildren();
      detail.appendChild(el('h3', {}, '对话详情'));
      detail.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:10px' }, `开始于 ${fmtTime(out.data.session.createdAt)}`));
      for (const m of out.data.session.messages || []) {
        if (m.role === 'tool') continue;
        const box = el('div', { class: `msg ${m.role}` });
        const who = m.role === 'user' ? `你（${m.sourceEnd || '设备'}）` : '代理';
        box.appendChild(el('div', { class: 'role' }, `${who} · ${fmtTime(m.createdAt)}`));
        const body = el('div', { class: 'body' });
        body.textContent = m.content || (m.tool_calls?.length ? `（调用了 ${m.tool_calls.map((t: any) => t.function?.name).join('、')}）` : '');
        box.appendChild(body);
        detail.appendChild(box);
      }
    });
    side.appendChild(item);
  }
}

export async function renderIdentity(main: HTMLElement): Promise<void> {
  const root = page('人格与身份', '代理的核心文档：它是谁、怎么做事、记得你什么。内容平时由它自己维护，也可以在这里微调');
  const split = el('div', { class: 'split' });
  const side = el('div', { class: 'side list' });
  const editor = el('div', { class: 'card' });
  split.appendChild(side);
  split.appendChild(editor);
  root.appendChild(split);
  main.replaceChildren(root);

  const names: Record<string, string> = {
    'SOUL.md': '人格',
    'IDENTITY.md': '身份',
    'AGENTS.md': '做事准则',
    'USER.md': '关于你',
    'MEMORY.md': '长期记忆',
    'DREAMS.md': '整理日志',
  };

  const statsRes = await api('/v1/admin/identity');
  const stats: any[] = statsRes.data?.stats || [];
  const statMap = new Map(stats.map((s) => [s.file, s]));

  for (const file of CORE_FILES) {
    const st = statMap.get(file);
    const item = el('div', { class: 'list-item' });
    item.appendChild(el('div', {}, esc(names[file] || file)));
    item.appendChild(el('div', { class: 'muted', style: 'font-size:12px' }, st ? `约 ${st.tokens} 字` : ''));
    item.addEventListener('click', () => void openFile(file));
    side.appendChild(item);
  }

  async function openFile(file: string): Promise<void> {
    editor.replaceChildren(el('div', { class: 'muted' }, '加载中…'));
    const out = await api(`/v1/admin/identity/${encodeURIComponent(file)}`);
    if (!out.ok) {
      editor.replaceChildren(el('div', { class: 'empty' }, esc(out.error)));
      return;
    }
    editor.replaceChildren();
    editor.appendChild(el('h3', {}, esc(names[file] || file)));
    const area = el('textarea', { rows: '16' });
    area.value = out.data.content || '';
    editor.appendChild(area);
    const row = el('div', { class: 'row', style: 'margin-top:12px' });
    const save = el('button', { class: 'btn' }, '保存');
    row.appendChild(save);
    editor.appendChild(row);
    save.addEventListener('click', async () => {
      const r = await api(`/v1/admin/identity/${encodeURIComponent(file)}`, 'PUT', { content: area.value, mode: 'replace' });
      toast(r.ok ? '已保存' : r.error || '保存失败', !r.ok);
      if (r.ok) toast('代理会在后台自动更新统一提示词');
    });
  }
}

export async function renderMemory(main: HTMLElement): Promise<void> {
  const root = page('记忆', '代理每天把值得记住的事写进每日记忆，夜间按规则整理提升进长期记忆与用户画像');
  const card = el('div', { class: 'card' });
  card.appendChild(el('h3', {}, '查找'));
  const row = el('div', { class: 'row' });
  const searchInput = el('input', { placeholder: '比如：我喜欢什么' });
  const searchBtn = el('button', { class: 'btn ghost' }, '查找');
  const consolidateBtn = el('button', { class: 'btn' }, '现在整理一次');
  row.appendChild(searchInput);
  row.appendChild(searchBtn);
  row.appendChild(consolidateBtn);
  card.appendChild(row);
  root.appendChild(card);

  const rememberCard = el('div', { class: 'card' });
  rememberCard.appendChild(el('h3', {}, '手动记一条'));
  rememberCard.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:8px' }, '只记一件事、不写原因；会走与梦境相同的写入规则（查重、上限淘汰）。对话里以「记住：…」开头也会自动写入。'));
  const rememberRow = el('div', { class: 'row' });
  const rememberInput = el('input', { placeholder: '例如：用户偏好本地部署' });
  const rememberBtn = el('button', { class: 'btn ghost' }, '写入长期记忆');
  rememberRow.appendChild(rememberInput);
  rememberRow.appendChild(rememberBtn);
  rememberCard.appendChild(rememberRow);
  rememberBtn.addEventListener('click', async () => {
    const text = rememberInput.value.trim();
    if (!text) return;
    rememberBtn.setAttribute('disabled', 'disabled');
    const out = await api('/v1/admin/memory/remember', 'POST', { text });
    rememberBtn.removeAttribute('disabled');
    if (out.ok) {
      rememberInput.value = '';
      toast(out.data?.deduped ? '已存在相同条目（未重复写入）' : '已写入长期记忆');
    } else {
      toast(out.error || '写入失败', true);
    }
  });
  root.appendChild(rememberCard);

  const results = el('div', { class: 'card' });
  results.appendChild(el('h3', {}, '每日记忆'));
  const split = el('div', { class: 'split' });
  const side = el('div', { class: 'side list' });
  const view = el('div', { class: 'pre' }, '选择左侧日期查看当天笔记；上面的搜索框可以跨天查找');
  split.appendChild(side);
  split.appendChild(view);
  results.appendChild(split);
  root.appendChild(results);
  main.replaceChildren(root);

  consolidateBtn.addEventListener('click', async () => {
    consolidateBtn.setAttribute('disabled', 'disabled');
    consolidateBtn.textContent = '整理中…';
    const r = await api('/v1/admin/memory/consolidate', 'POST');
    consolidateBtn.removeAttribute('disabled');
    consolidateBtn.textContent = '现在整理一次';
    if (r.ok) {
      const p = r.data?.result?.promoted;
      toast(p ? `整理完成：记住 ${p.memory} 条，关于你 ${p.user} 条` : '整理完成');
      void loadDates();
    } else {
      toast(r.error || '整理失败', true);
    }
  });

  searchBtn.addEventListener('click', async () => {
    const q = searchInput.value.trim();
    if (!q) return;
    const r = await api(`/v1/admin/memory/search?q=${encodeURIComponent(q)}`);
    view.textContent =
      (r.data?.hits || [])
        .map((h: any) => {
          const src = h.source ? `（${h.source === 'sessions' ? '会话' : '知识库'}${h.archived ? '·已归档' : ''}）` : '';
          return `[${h.date}]${src} ${h.line}`;
        })
        .join('\n') || '（没有找到相关记忆）';
  });

  async function loadDates(): Promise<void> {
    side.replaceChildren(el('div', { class: 'muted' }, '加载中…'));
    const r = await api('/v1/admin/memory/notes');
    const dates: string[] = r.data?.dates || [];
    side.replaceChildren();
    if (!dates.length) {
      side.appendChild(el('div', { class: 'empty' }, '还没有笔记'));
      return;
    }
    for (const date of dates) {
      const item = el('div', { class: 'list-item mono' }, esc(date));
      item.addEventListener('click', async () => {
        const out = await api(`/v1/admin/memory/notes/${encodeURIComponent(date)}`);
        view.textContent = out.data?.content || '（空）';
      });
      side.appendChild(item);
    }
  }
  void loadDates();
}

export async function renderPrompts(main: HTMLElement): Promise<void> {
  const root = page('统一提示词', '代理自己整理出来的「底稿」：人格 + 记忆 + 你确认保存的内容，每台设备自动共用');
  const r = await api('/v1/admin/prompts');
  if (!r.ok) {
    root.appendChild(el('div', { class: 'empty' }, esc(r.error)));
    main.replaceChildren(root);
    return;
  }
  const d = r.data;

  const capCard = el('div', { class: 'card' });
  capCard.appendChild(el('h3', {}, '各设备保存的内容'));
  const caps = Object.entries(d.captures || {}) as Array<[string, any]>;
  if (!caps.length) {
    capCard.appendChild(el('div', { class: 'empty' }, '还没有截取记录'));
  }
  for (const [end, rec] of caps) {
    const sec = el('div', { style: 'margin-bottom:12px' });
    sec.appendChild(el('div', { class: 'row' }, `<span class="tag">${esc(end)}</span><span class="muted" style="font-size:12px">${fmtTime(rec.capturedAt)}</span>`));
    const pre = el('div', { class: 'pre', style: 'margin-top:8px;max-height:140px' });
    pre.textContent = rec.content || '';
    sec.appendChild(pre);
    capCard.appendChild(sec);
  }
  root.appendChild(capCard);

  const uniCard = el('div', { class: 'card' });
  const head = el('div', { class: 'row' });
  head.appendChild(el('h3', { style: 'margin:0' }, '当前的统一提示词'));
  head.appendChild(el('span', { class: 'muted mono', style: 'font-size:12px' }, d.meta ? `生成于 ${fmtTime(d.meta.generatedAt)}` : '尚未生成'));
  uniCard.appendChild(head);
  const pre = el('div', { class: 'pre', style: 'margin-top:12px' });
  pre.textContent = d.unified || '（尚未生成）';
  uniCard.appendChild(pre);
  const row = el('div', { class: 'row', style: 'margin-top:12px' });
  const btn = el('button', { class: 'btn' }, '重新生成');
  row.appendChild(btn);
  uniCard.appendChild(row);
  root.appendChild(uniCard);

  btn.addEventListener('click', async () => {
    btn.setAttribute('disabled', 'disabled');
    btn.textContent = '整理中…';
    const out = await api('/v1/admin/prompts/unify', 'POST');
    btn.removeAttribute('disabled');
    btn.textContent = '重新生成';
    if (out.ok) {
      toast('已重新生成');
      void renderPrompts(main);
    } else {
      toast(out.error || '生成失败', true);
    }
  });

  main.replaceChildren(root);
}
