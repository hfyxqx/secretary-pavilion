import { api, el, esc, fmtTime, getSettings, page, saveSettings, toast } from './shared.js';

export async function renderOverview(main: HTMLElement): Promise<void> {
  const root = page('概览', '代理现在的状态');
  const r = await api('/v1/admin/overview');
  if (!r.ok) {
    root.appendChild(el('div', { class: 'empty' }, esc(r.error)));
    main.replaceChildren(root);
    return;
  }
  const d = r.data;

  const grid = el('div', { class: 'grid' });
  const stats: Array<[string, string]> = [
    ['已连续运行', `${Math.floor((d.uptime || 0) / 60)} 分钟`],
    ['会话数量', String(d.sessionCount ?? 0)],
    ['在线设备', Object.values(d.ends || {}).filter((x: any) => x.online).length.toString()],
    ['当前模型', d.config?.upstream?.model || '-'],
  ];
  for (const [k, v] of stats) {
    const box = el('div', { class: 'stat' });
    box.appendChild(el('div', { class: 'k' }, k));
    box.appendChild(el('div', { class: 'v' }, esc(v)));
    grid.appendChild(box);
  }
  root.appendChild(grid);

  const endsCard = el('div', { class: 'card' });
  endsCard.appendChild(el('h3', {}, '设备'));
  const endsWrap = el('div', { class: 'row' });
  const ends = Object.entries(d.ends || {});
  if (!ends.length) endsWrap.appendChild(el('span', { class: 'muted' }, '还没有设备接入'));
  for (const [id, info] of ends as Array<[string, any]>) {
    endsWrap.appendChild(el('span', { class: `tag ${info.online ? 'ok' : 'off'}` }, `${esc(info.name || id)} · ${info.online ? '在线' : '离线'}`));
  }
  endsCard.appendChild(endsWrap);
  root.appendChild(endsCard);

  const accessRes = await api('/v1/admin/access');
  if (accessRes.ok) {
    const a = accessRes.data;
    const card = el('div', { class: 'card' });
    card.appendChild(el('h3', {}, '远程访问'));
    const row = el('div', { class: 'row' });
    const ts = a?.tailscale || {};
    const cf = a?.cloudflared || {};
    row.appendChild(el('span', { class: `tag ${ts.state === 'ready' ? 'ok' : 'off'}` }, `Tailscale：${ts.state === 'ready' ? '已就绪' : ts.state === 'auth_required' ? '待登录' : '未启用'}`));
    row.appendChild(el('span', { class: `tag ${cf.state === 'running' ? 'ok' : 'off'}` }, `Cloudflare：${cf.state === 'running' ? '已开启' : '未开启'}`));
    card.appendChild(row);
    root.appendChild(card);
  }

  const recent = el('div', { class: 'card' });
  recent.appendChild(el('h3', {}, '最近的对话'));
  const list = el('div', { class: 'list' });
  for (const ssn of d.recentSessions || []) {
    const item = el('div', { class: 'list-item' });
    item.appendChild(el('div', { style: 'font-size:13px' }, esc(ssn.lastUser || ssn.id)));
    item.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, `${fmtTime(ssn.updatedAt)} · ${ssn.messageCount} 条消息`));
    list.appendChild(item);
  }
  if (!(d.recentSessions || []).length) list.appendChild(el('div', { class: 'empty' }, '还没有对话，打开你的客户端聊一句吧'));
  recent.appendChild(list);
  root.appendChild(recent);

  main.replaceChildren(root);
}

export async function renderConfig(main: HTMLElement): Promise<void> {
  const root = page('设置', '模型服务与代理的运行参数');
  const r = await api('/v1/admin/config');
  if (!r.ok) {
    root.appendChild(el('div', { class: 'empty' }, esc(r.error)));
    main.replaceChildren(root);
    return;
  }
  const cfg = r.data.config;

  const card = el('div', { class: 'card' });
  card.appendChild(el('h3', {}, '模型服务'));
  const inputs: Record<string, HTMLInputElement> = {};
  const textField = (key: string, label: string, value: string, placeholder = '') => {
    card.appendChild(el('label', {}, label));
    const input = el('input', { placeholder });
    input.value = value || '';
    inputs[key] = input;
    card.appendChild(input);
  };
  textField('upstream.baseUrl', '模型服务地址', cfg.upstream?.baseUrl || '', '例如 https://opencode.ai/inference/go/v1');
  textField('upstream.model', '模型名称', cfg.upstream?.model || '', '例如 deepseek-chat');
  textField('upstream.apiKey', '密钥（留空则沿用已保存的）', cfg.upstream?.apiKey || '', '粘贴密钥');

  card.appendChild(el('label', {}, '附加请求头（每行「名称: 值」，一般留空；OpenCode Go 会自动适配）'));
  const headerArea = el('textarea', { rows: '2', placeholder: '例如 x-custom-header: value' });
  const existing = cfg.upstream?.extraHeaders || {};
  headerArea.value = Object.entries(existing)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
  card.appendChild(headerArea);

  card.appendChild(el('h3', { style: 'margin-top:18px' }, '运行参数'));
  const numField = (key: string, label: string, value: number) => {
    card.appendChild(el('label', {}, label));
    const input = el('input', { type: 'number' });
    input.value = String(value ?? '');
    inputs[key] = input;
    card.appendChild(input);
  };
  numField('contextLimit', '上下文预算（token 数）', cfg.contextLimit);
  numField('toolTimeoutMs', '工具执行超时（毫秒）', cfg.toolTimeoutMs);
  numField('unifyDebounceMs', '提示词自动重建延迟（毫秒）', cfg.unifyDebounceMs);

  card.appendChild(el('h3', { style: 'margin-top:18px' }, '意识机制'));
  const cons = cfg.consciousness || {};
  card.appendChild(el('label', {}, '人格与记忆引擎'));
  const provider = el('select', {});
  for (const [id, label] of [
    ['builtin', '内置（默认自带整套机制）'],
    ['mem0', 'Mem0 记忆服务（可选）'],
  ] as Array<[string, string]>) {
    const opt = el('option', { value: id }, label);
    if ((cons.provider || 'builtin') === id) opt.setAttribute('selected', 'selected');
    provider.appendChild(opt);
  }
  card.appendChild(provider);
  card.appendChild(el('label', {}, 'Mem0 服务地址（仅 Mem0 引擎使用）'));
  const mem0Base = el('input', { placeholder: 'http://127.0.0.1:18888' });
  mem0Base.value = cons.mem0?.baseUrl || '';
  card.appendChild(mem0Base);
  card.appendChild(el('label', {}, 'Mem0 密钥（留空沿用已保存的）'));
  const mem0Key = el('input', { type: 'password', placeholder: '粘贴密钥' });
  card.appendChild(mem0Key);

  card.appendChild(el('label', {}, '夜间任务时间：会话整理 / 重建索引 / 整理提升（HH:mm）'));
  const scheduleRow = el('div', { class: 'row' });
  const schedTidy = el('input', { placeholder: '23:00' });
  schedTidy.value = cons.schedule?.tidy || '23:00';
  const schedIndex = el('input', { placeholder: '23:15' });
  schedIndex.value = cons.schedule?.index || '23:15';
  const schedDream = el('input', { placeholder: '23:30' });
  schedDream.value = cons.schedule?.dream || '23:30';
  scheduleRow.appendChild(schedTidy);
  scheduleRow.appendChild(schedIndex);
  scheduleRow.appendChild(schedDream);
  card.appendChild(scheduleRow);
  numField('consciousness.consolidateDays', '整理窗口天数', cons.consolidateDays ?? 3);

  card.appendChild(el('h3', { style: 'margin-top:18px' }, '检索与嵌入'));
  card.appendChild(el('label', {}, '嵌入提供方（向量检索）'));
  const embedProvider = el('select', {});
  for (const [id, label] of [
    ['ollama', 'Ollama（本机）'],
    ['openai', 'OpenAI 兼容端点'],
    ['none', '关闭（仅关键词检索）'],
  ] as Array<[string, string]>) {
    const opt = el('option', { value: id }, label);
    if (((cons.embedding || {}).provider || 'ollama') === id) opt.setAttribute('selected', 'selected');
    embedProvider.appendChild(opt);
  }
  card.appendChild(embedProvider);
  card.appendChild(el('label', {}, '服务地址（Ollama 默认 http://127.0.0.1:11434）'));
  const embedBase = el('input', { placeholder: 'http://127.0.0.1:11434' });
  embedBase.value = cons.embedding?.baseUrl || '';
  card.appendChild(embedBase);
  card.appendChild(el('label', {}, '模型与维度'));
  const embedRow = el('div', { class: 'row' });
  const embedModel = el('input', { placeholder: 'bge-m3' });
  embedModel.value = cons.embedding?.model || 'bge-m3';
  const embedDims = el('input', { type: 'number', placeholder: '1024' });
  embedDims.value = String(cons.embedding?.dims || 1024);
  embedRow.appendChild(embedModel);
  embedRow.appendChild(embedDims);
  card.appendChild(embedRow);

  card.appendChild(el('label', {}, '访问口令（客户端接入用的口令，****** 表示已设置）'));
  const tokenInput = el('input', { type: 'password', placeholder: '留空保持不变' });
  card.appendChild(tokenInput);

  const row = el('div', { class: 'row', style: 'margin-top:14px' });
  const saveBtn = el('button', { class: 'btn' }, '保存');
  row.appendChild(saveBtn);
  card.appendChild(row);
  root.appendChild(card);

  const guide = el('div', { class: 'card' });
  guide.appendChild(el('h3', {}, '管理端连接'));
  guide.appendChild(el('div', { class: 'muted', style: 'font-size:12px' }, '管理端访问代理用的地址与口令（只保存在本机）；开启远程访问后代理会要求口令，这里要同步填写。'));
  guide.appendChild(el('label', {}, '代理地址'));
  const baseInput = el('input', { placeholder: 'http://127.0.0.1:18787' });
  baseInput.value = getSettings().baseUrl || 'http://127.0.0.1:18787';
  guide.appendChild(baseInput);
  guide.appendChild(el('label', {}, '访问口令（与「远程访问」页生成的一致）'));
  const localToken = el('input', { type: 'password', placeholder: '未启用鉴权可留空' });
  localToken.value = getSettings().token || '';
  guide.appendChild(localToken);
  const saveConn = el('button', { class: 'btn ghost', style: 'margin-top:10px' }, '保存连接设置');
  guide.appendChild(saveConn);
  saveConn.addEventListener('click', () => {
    saveSettings({ baseUrl: baseInput.value.trim(), token: localToken.value.trim() });
    toast('已保存，正在重新连接');
    window.dispatchEvent(new CustomEvent('secretary-pavilion:open-wizard'));
  });
  root.appendChild(guide);

  const rerunCard = el('div', { class: 'card' });
  rerunCard.appendChild(el('h3', {}, '重新运行引导'));
  rerunCard.appendChild(el('div', { class: 'muted', style: 'font-size:12px' }, '如果重新配置了模型或接入了新设备，可以再走一遍分步引导。'));
  const rerun = el('button', { class: 'btn ghost', style: 'margin-top:10px' }, '重新打开引导');
  rerunCard.appendChild(rerun);
  root.appendChild(rerunCard);

  rerun.addEventListener('click', async () => {
    await api('/v1/admin/setup', 'POST', { completed: false });
    window.dispatchEvent(new CustomEvent('secretary-pavilion:open-wizard'));
  });

  saveBtn.addEventListener('click', async () => {
    const extraHeaders: Record<string, string> = {};
    for (const line of headerArea.value.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx > 0) {
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k) extraHeaders[k] = v;
      }
    }
    const patch: any = {
      upstream: {
        baseUrl: inputs['upstream.baseUrl'].value.trim(),
        model: inputs['upstream.model'].value.trim(),
        apiKey: inputs['upstream.apiKey'].value.trim(),
        extraHeaders,
      },
      contextLimit: Number(inputs.contextLimit.value) || 128000,
      toolTimeoutMs: Number(inputs.toolTimeoutMs.value) || 60000,
      unifyDebounceMs: Number(inputs.unifyDebounceMs.value) || 30000,
      consciousness: {
        provider: provider.value,
        mem0: { baseUrl: mem0Base.value.trim() },
        schedule: {
          tidy: schedTidy.value.trim() || '23:00',
          index: schedIndex.value.trim() || '23:15',
          dream: schedDream.value.trim() || '23:30',
        },
        consolidateDays: Number(inputs['consciousness.consolidateDays'].value) || 3,
        embedding: {
          provider: embedProvider.value,
          baseUrl: embedBase.value.trim(),
          model: embedModel.value.trim() || 'bge-m3',
          dims: Number(embedDims.value) || 1024,
        },
      },
    };
    const mem0KeyVal = mem0Key.value.trim();
    if (mem0KeyVal) patch.consciousness.mem0.apiKey = mem0KeyVal;
    if (tokenInput.value.trim()) patch.authToken = tokenInput.value.trim();
    const out = await api('/v1/admin/config', 'PUT', patch);
    if (out.ok) {
      toast('已保存');
    } else {
      toast(out.error || '保存失败', true);
    }
  });

  main.replaceChildren(root);
}
