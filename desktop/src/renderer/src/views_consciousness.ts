import { api, el, esc, page, toast } from './shared.js';

interface EngineInfo {
  id?: string;
  label?: string;
  ready: boolean;
  error?: string;
  details?: Record<string, any>;
  personaPreview?: string;
}

const DOC_NAMES: Record<string, string> = {
  'SOUL.md': '人格',
  'IDENTITY.md': '身份',
  'AGENTS.md': '做事准则',
  'USER.md': '关于你',
  'MEMORY.md': '长期记忆',
  'DREAMS.md': '整理日志',
};

const TABS = [
  { key: 'persona', label: '人格' },
  { key: 'daily', label: '每日记忆' },
  { key: 'projects', label: '项目档案' },
  { key: 'kb', label: '知识库' },
  { key: 'control', label: '控制' },
] as const;

type TabKey = (typeof TABS)[number]['key'];

export async function renderConsciousness(main: HTMLElement): Promise<void> {
  const root = page('智能体意识', '代理的意识本体：人格、记忆、知识库与接入引擎，都在这里看和管');
  main.replaceChildren(root);

  const data = await api('/v1/admin/consciousness');
  if (!data.ok) {
    root.appendChild(el('div', { class: 'empty' }, esc(data.error || '读取意识状态失败')));
    return;
  }
  const provider = (data.data?.provider || 'builtin') as string;
  const info = (data.data?.info || { ready: false }) as EngineInfo;
  const details = info.details || {};

  const head = el('div', { class: 'card' });
  const titleRow = el('div', { class: 'row' });
  titleRow.appendChild(el('h3', { style: 'margin:0' }, esc(info.label || provider)));
  titleRow.appendChild(el('span', { class: `tag ${info.ready ? 'ok' : 'off'}` }, info.ready ? '已就绪' : '未就绪'));
  head.appendChild(titleRow);
  const tags = el('div', { class: 'row', style: 'margin-top:10px' });
  if (typeof details.persona === 'number') tags.appendChild(el('span', { class: 'tag' }, `人格 ${details.persona} 份`));
  if (typeof details.daily === 'number') tags.appendChild(el('span', { class: 'tag' }, `每日记忆 ${details.daily} 篇`));
  if (typeof details.projects === 'number') tags.appendChild(el('span', { class: 'tag' }, `项目档案 ${details.projects} 篇`));
  if (typeof details.kb === 'number') tags.appendChild(el('span', { class: 'tag' }, `知识库 ${details.kb} 篇`));
  if (!tags.children.length) tags.appendChild(el('span', { class: 'muted', style: 'font-size:12px' }, '代理自己维护（内置），尚无外部文档'));
  head.appendChild(tags);
  if (details.root) head.appendChild(el('div', { class: 'muted mono', style: 'font-size:12px;margin-top:8px' }, esc(String(details.root))));
  if (info.error) head.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px;color:var(--err)' }, esc(info.error)));
  root.appendChild(head);

  const tabRow = el('div', { class: 'tabs' });
  const body = el('div');
  let active: TabKey = 'persona';

  const paint = (): void => {
    for (const btn of tabRow.querySelectorAll('button')) {
      btn.classList.toggle('active', (btn as HTMLElement).dataset.tab === active);
    }
    body.replaceChildren();
    if (active === 'persona') void renderPersonaTab(body, provider);
    else if (active === 'daily') void renderDailyTab(body);
    else if (active === 'projects') void renderProjectsTab(body, provider);
    else if (active === 'kb') void renderKbTab(body, provider);
    else renderControlTab(body, () => void renderConsciousness(main));
  };

  for (const t of TABS) {
    const btn = el('button', { 'data-tab': t.key }, t.label);
    btn.addEventListener('click', () => {
      active = t.key;
      paint();
    });
    tabRow.appendChild(btn);
  }
  root.appendChild(tabRow);
  root.appendChild(body);
  paint();
}

function loading(): HTMLElement {
  return el('div', { class: 'muted', style: 'padding:16px 4px' }, '加载中…');
}

async function renderPersonaTab(body: HTMLElement, provider: string): Promise<void> {
  body.replaceChildren(loading());
  const r = await api('/v1/admin/identity');
  if (!r.ok) {
    body.replaceChildren(el('div', { class: 'empty' }, esc(r.error || '读取人格文档失败')));
    return;
  }
  const stats: Array<{ file: string; chars: number; tokens: number }> = r.data?.stats || [];
  const engine = r.data?.engine || {};
  body.replaceChildren();

  if (engine.editable === false) {
    const note = el('div', { class: 'card', style: 'margin-bottom:14px' });
    note.appendChild(el('div', { class: 'muted', style: 'font-size:12px;line-height:1.7' }, `文档来源：${esc(engine.label || '意识层')}（只读，代理不会写入）。要修改请到意识层/OpenClaw 侧编辑。`));
    body.appendChild(note);
  }

  const split = el('div', { class: 'split' });
  const side = el('div', { class: 'side list' });
  const view = el('div', { class: 'card' });
  view.appendChild(el('div', { class: 'empty' }, '左侧选择一份文档查看'));
  split.appendChild(side);
  split.appendChild(view);
  body.appendChild(split);

  let selected = '';
  const openFile = async (file: string): Promise<void> => {
    selected = file;
    for (const item of side.querySelectorAll('.list-item')) {
      item.classList.toggle('active', (item as HTMLElement).dataset.file === file);
    }
    view.replaceChildren(loading());
    const out = await api(`/v1/admin/identity/${encodeURIComponent(file)}`);
    if (!out.ok) {
      view.replaceChildren(el('div', { class: 'empty' }, esc(out.error || '读取失败')));
      return;
    }
    view.replaceChildren();
    const headRow = el('div', { class: 'row' });
    headRow.appendChild(el('h3', { style: 'margin:0' }, esc(DOC_NAMES[file] || file)));
    headRow.appendChild(el('span', { class: 'muted mono', style: 'font-size:12px' }, esc(file)));
    view.appendChild(headRow);
    const editable = out.data?.editable !== false;
    const area = el('textarea', { rows: '18', style: 'margin-top:12px' });
    area.value = out.data?.content || '';
    if (!editable) area.setAttribute('readonly', 'readonly');
    view.appendChild(area);
    if (!editable) {
      view.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:8px' }, '意识层文档只读：请到意识层/OpenClaw 侧修改。'));
      return;
    }
    const row = el('div', { class: 'row', style: 'margin-top:12px' });
    const save = el('button', { class: 'btn' }, '保存');
    row.appendChild(save);
    view.appendChild(row);
    save.addEventListener('click', async () => {
      save.setAttribute('disabled', 'disabled');
      const res = await api(`/v1/admin/identity/${encodeURIComponent(file)}`, 'PUT', { content: area.value, mode: 'replace' });
      save.removeAttribute('disabled');
      toast(res.ok ? '已保存，统一提示词会自动更新' : res.error || '保存失败', !res.ok);
    });
  };

  for (const st of stats) {
    const item = el('div', { class: 'list-item', 'data-file': st.file });
    item.appendChild(el('div', {}, esc(DOC_NAMES[st.file] || st.file)));
    item.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, `约 ${st.chars} 字 · ${st.tokens} tokens`));
    item.addEventListener('click', () => void openFile(st.file));
    side.appendChild(item);
  }
  if (!stats.length) side.appendChild(el('div', { class: 'empty' }, '没有文档'));
  void provider;
}

async function renderDailyTab(body: HTMLElement): Promise<void> {
  body.replaceChildren();

  const searchCard = el('div', { class: 'card' });
  searchCard.appendChild(el('h3', { style: 'margin-top:0' }, '跨层检索（每日 + 项目 + 知识库）'));
  const row = el('div', { class: 'row' });
  const input = el('input', { placeholder: '关键词，例如：微信 / ComfyUI / 生日' });
  const btn = el('button', { class: 'btn ghost' }, '查找');
  row.appendChild(input);
  row.appendChild(btn);
  searchCard.appendChild(row);
  const hits = el('div', { style: 'margin-top:12px' });
  searchCard.appendChild(hits);
  body.appendChild(searchCard);

  const runSearch = async (): Promise<void> => {
    const q = input.value.trim();
    if (!q) return;
    hits.replaceChildren(loading());
    const r = await api(`/v1/admin/memory/search?q=${encodeURIComponent(q)}&limit=12`);
    hits.replaceChildren();
    const list: any[] = r.data?.hits || [];
    if (!list.length) {
      hits.appendChild(el('div', { class: 'empty' }, '没有找到相关记忆'));
      return;
    }
    for (const h of list) {
      const item = el('div', { class: 'list-item', style: 'cursor:default' });
      item.appendChild(el('div', { class: 'row' }, `<span class="tag">${esc(h.date)}</span><span class="muted" style="font-size:12px">相关度 ${h.score}</span>`));
      item.appendChild(el('div', { style: 'font-size:12.5px;line-height:1.6;margin-top:6px;word-break:break-word' }, esc(String(h.line || '').slice(0, 220))));
      hits.appendChild(item);
    }
  };
  btn.addEventListener('click', () => void runSearch());
  input.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') void runSearch();
  });

  const results = el('div', { class: 'card' });
  results.appendChild(el('h3', { style: 'margin-top:0' }, '每日记忆'));
  const split = el('div', { class: 'split' });
  const side = el('div', { class: 'side list' });
  const view = el('div', { class: 'pre' }, '选择左侧日期查看当天记忆；检索结果也可能来自项目档案与知识库');
  split.appendChild(side);
  split.appendChild(view);
  results.appendChild(split);
  body.appendChild(results);

  side.replaceChildren(loading());
  const r = await api('/v1/admin/memory/notes');
  side.replaceChildren();
  const dates: string[] = r.data?.dates || [];
  if (!dates.length) {
    side.appendChild(el('div', { class: 'empty' }, '还没有每日记忆'));
    return;
  }
  const openDate = async (date: string): Promise<void> => {
    for (const item of side.querySelectorAll('.list-item')) {
      item.classList.toggle('active', (item as HTMLElement).dataset.date === date);
    }
    view.textContent = '加载中…';
    const out = await api(`/v1/admin/memory/notes/${encodeURIComponent(date)}`);
    view.textContent = out.data?.content || '（空）';
    view.scrollTop = 0;
  };
  for (const date of dates) {
    const item = el('div', { class: 'list-item mono', 'data-date': date }, esc(date));
    item.addEventListener('click', () => void openDate(date));
    side.appendChild(item);
  }
  void openDate(dates[0]);
}

async function renderProjectsTab(body: HTMLElement, provider: string): Promise<void> {
  body.replaceChildren();
  if (provider !== 'layer') {
    body.appendChild(el('div', { class: 'empty' }, '当前引擎没有项目档案（项目档案来自「意识层」）'));
    return;
  }
  const card = el('div', { class: 'card' });
  card.appendChild(el('h3', { style: 'margin-top:0' }, '项目档案（只读）'));
  const split = el('div', { class: 'split' });
  const side = el('div', { class: 'side list' });
  const view = el('div', { class: 'pre' }, '选择左侧项目查看档案');
  split.appendChild(side);
  split.appendChild(view);
  card.appendChild(split);
  body.appendChild(card);

  side.replaceChildren(loading());
  const r = await api('/v1/admin/consciousness/projects');
  side.replaceChildren();
  const items: Array<{ name: string; size: number }> = r.data?.items || [];
  if (!items.length) {
    side.appendChild(el('div', { class: 'empty' }, '还没有项目档案'));
    return;
  }
  const open = async (name: string): Promise<void> => {
    for (const item of side.querySelectorAll('.list-item')) {
      item.classList.toggle('active', (item as HTMLElement).dataset.name === name);
    }
    view.textContent = '加载中…';
    const out = await api(`/v1/admin/consciousness/project?name=${encodeURIComponent(name)}`);
    view.textContent = out.ok ? out.data?.content || '（空）' : out.error || '读取失败';
    view.scrollTop = 0;
  };
  for (const it of items) {
    const item = el('div', { class: 'list-item', 'data-name': it.name });
    item.appendChild(el('div', {}, esc(it.name)));
    item.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, `${(it.size / 1024).toFixed(1)} KB`));
    item.addEventListener('click', () => void open(it.name));
    side.appendChild(item);
  }
  void open(items[0].name);
}

async function renderKbTab(body: HTMLElement, provider: string): Promise<void> {
  body.replaceChildren();
  if (provider !== 'layer') {
    body.appendChild(el('div', { class: 'empty' }, '当前引擎没有知识库（知识库来自「意识层」）'));
    return;
  }

  const searchCard = el('div', { class: 'card' });
  searchCard.appendChild(el('h3', { style: 'margin-top:0' }, '知识库检索'));
  const row = el('div', { class: 'row' });
  const input = el('input', { placeholder: '关键词，例如：模型 / 光遇 / Bonsai' });
  const btn = el('button', { class: 'btn ghost' }, '查找');
  row.appendChild(input);
  row.appendChild(btn);
  searchCard.appendChild(row);
  const hits = el('div', { style: 'margin-top:12px' });
  searchCard.appendChild(hits);
  body.appendChild(searchCard);
  const runSearch = async (): Promise<void> => {
    const q = input.value.trim();
    if (!q) return;
    hits.replaceChildren(loading());
    const r = await api(`/v1/admin/memory/search?q=${encodeURIComponent(q)}&limit=10`);
    hits.replaceChildren();
    const list: any[] = r.data?.hits || [];
    if (!list.length) {
      hits.appendChild(el('div', { class: 'empty' }, '没有找到相关内容'));
      return;
    }
    for (const h of list) {
      const item = el('div', { class: 'list-item', style: 'cursor:default' });
      item.appendChild(el('div', { class: 'row' }, `<span class="tag">${esc(String(h.date))}</span><span class="muted" style="font-size:12px">相关度 ${h.score}</span>`));
      item.appendChild(el('div', { style: 'font-size:12.5px;line-height:1.6;margin-top:6px;word-break:break-word' }, esc(String(h.line || '').slice(0, 220))));
      hits.appendChild(item);
    }
  };
  btn.addEventListener('click', () => void runSearch());
  input.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') void runSearch();
  });

  const browse = el('div', { class: 'card' });
  browse.appendChild(el('h3', { style: 'margin-top:0' }, '按层浏览（只读）'));
  const layerRow = el('div', { class: 'row' });
  browse.appendChild(layerRow);
  const split = el('div', { class: 'split', style: 'margin-top:12px' });
  const side = el('div', { class: 'side list' });
  const view = el('div', { class: 'pre' }, '先选一层，再选文件');
  split.appendChild(side);
  split.appendChild(view);
  browse.appendChild(split);
  body.appendChild(browse);

  layerRow.replaceChildren(loading());
  const treeRes = await api('/v1/admin/consciousness/kb');
  layerRow.replaceChildren();
  const layers: Array<{ name: string; count: number }> = treeRes.data?.layers || [];
  if (!layers.length) {
    layerRow.appendChild(el('div', { class: 'empty' }, '知识库为空'));
    return;
  }
  const openFile = async (filePath: string): Promise<void> => {
    for (const item of side.querySelectorAll('.list-item')) {
      item.classList.toggle('active', (item as HTMLElement).dataset.path === filePath);
    }
    view.textContent = '加载中…';
    const out = await api(`/v1/admin/consciousness/kb/file?path=${encodeURIComponent(filePath)}`);
    view.textContent = out.ok ? out.data?.content || '（空）' : out.error || '读取失败';
    view.scrollTop = 0;
  };
  const openLayer = async (layerName: string): Promise<void> => {
    for (const b of layerRow.querySelectorAll('button')) {
      b.classList.toggle('active', (b as HTMLElement).dataset.layer === layerName);
    }
    side.replaceChildren(loading());
    view.textContent = '选择左侧文件查看内容';
    const r = await api(`/v1/admin/consciousness/kb/list?layer=${encodeURIComponent(layerName)}`);
    side.replaceChildren();
    const files: Array<{ path: string; size: number }> = r.data?.files || [];
    if (!files.length) {
      side.appendChild(el('div', { class: 'empty' }, '这一层还没有文件'));
      return;
    }
    for (const f of files) {
      const item = el('div', { class: 'list-item', 'data-path': f.path });
      item.appendChild(el('div', { style: 'font-size:12.5px;word-break:break-all' }, esc(f.path.split('/').slice(1).join('/'))));
      item.appendChild(el('div', { class: 'muted', style: 'font-size:11.5px;margin-top:3px' }, `${(f.size / 1024).toFixed(1)} KB`));
      item.addEventListener('click', () => void openFile(f.path));
      side.appendChild(item);
    }
  };
  for (const layer of layers) {
    const b = el('button', { class: 'chip', 'data-layer': layer.name }, `${esc(layer.name)} · ${layer.count}`);
    b.addEventListener('click', () => void openLayer(layer.name));
    layerRow.appendChild(b);
  }
  void openLayer(layers[0].name);
}

function renderControlTab(body: HTMLElement, onSaved: () => void): void {
  body.replaceChildren();
  void (async () => {
    const data = await api('/v1/admin/consciousness');
    if (!data.ok) {
      body.appendChild(el('div', { class: 'empty' }, esc(data.error || '读取配置失败')));
      return;
    }
    const cons = data.data?.config || {};
    const current = cons.provider || 'builtin';
    const engines: Array<{ id: string; label: string }> = data.data?.engines || [];

    const card = el('div', { class: 'card' });
    card.appendChild(el('h3', { style: 'margin-top:0' }, '接入引擎'));
    const descs: Record<string, string> = {
      builtin: '代理自己维护人格与记忆：每日笔记 + 定期整理进 MEMORY/USER。',
      layer: '直接读取独立的意识层目录（只读）：人格、每日记忆、项目档案、知识库全套可用。',
      mem0: '人格仍由本地文档提供，记忆的写入与检索交给 Mem0 服务。',
    };
    const select = el('select', {});
    for (const eng of engines) {
      const opt = el('option', { value: eng.id }, eng.label);
      if (eng.id === current) opt.setAttribute('selected', 'selected');
      select.appendChild(opt);
    }
    card.appendChild(el('label', {}, '人格与记忆引擎'));
    card.appendChild(select);
    const desc = el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px;line-height:1.7' });
    const syncDesc = (): void => {
      desc.textContent = descs[select.value] || '';
      layerBox.style.display = select.value === 'layer' ? '' : 'none';
      mem0Box.style.display = select.value === 'mem0' ? '' : 'none';
    };
    card.appendChild(desc);

    const layerBox = el('div');
    layerBox.appendChild(el('label', {}, '外部意识目录（旧模式，后续版本移除）'));
    const rootInput = el('input', { placeholder: 'data/consciousness' });
    rootInput.value = cons.layer?.root || '';
    layerBox.appendChild(rootInput);
    card.appendChild(layerBox);

    const mem0Box = el('div');
    mem0Box.appendChild(el('label', {}, 'Mem0 服务地址'));
    const mem0Base = el('input', { placeholder: 'http://127.0.0.1:18888' });
    mem0Base.value = cons.mem0?.baseUrl || '';
    mem0Box.appendChild(mem0Base);
    mem0Box.appendChild(el('label', {}, 'Mem0 密钥（留空沿用已保存的）'));
    const mem0Key = el('input', { type: 'password', placeholder: '粘贴密钥' });
    mem0Box.appendChild(mem0Key);
    card.appendChild(mem0Box);
    select.addEventListener('change', syncDesc);
    syncDesc();

    const actions = el('div', { class: 'row', style: 'margin-top:14px' });
    const testBtn = el('button', { class: 'btn ghost' }, '检查连接');
    const saveBtn = el('button', { class: 'btn' }, '保存并应用');
    actions.appendChild(testBtn);
    actions.appendChild(saveBtn);
    card.appendChild(actions);
    const resultBox = el('div', { style: 'margin-top:12px' });
    card.appendChild(resultBox);
    body.appendChild(card);

    const showInfo = (info: EngineInfo): void => {
      resultBox.replaceChildren();
      if (!info.ready) {
        resultBox.appendChild(el('div', { class: 'status-box err' }, esc(info.error || '引擎未就绪')));
        return;
      }
      resultBox.appendChild(el('div', { class: 'status-box ok' }, esc(`${info.label || ''}可用`)));
      const d = info.details || {};
      if (typeof d.persona === 'number') {
        resultBox.appendChild(
          el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' }, `人格文档 ${d.persona} 份 · 每日记忆 ${d.daily ?? 0} 篇 · 项目档案 ${d.projects ?? 0} 篇 · 知识库 ${d.kb ?? 0} 篇`),
        );
      }
      if (info.personaPreview) {
        const pre = el('div', { class: 'pre', style: 'max-height:160px;margin-top:10px' });
        pre.textContent = info.personaPreview;
        resultBox.appendChild(pre);
      }
    };

    testBtn.addEventListener('click', async () => {
      testBtn.setAttribute('disabled', 'disabled');
      testBtn.textContent = '检查中…';
      const r = await api('/v1/admin/consciousness/test', 'POST', {
        provider: select.value,
        root: rootInput.value.trim(),
        baseUrl: mem0Base.value.trim(),
      });
      testBtn.removeAttribute('disabled');
      testBtn.textContent = '检查连接';
      if (!r.ok) {
        resultBox.replaceChildren(el('div', { class: 'status-box err' }, esc(r.error || '检查失败')));
        return;
      }
      showInfo((r.data?.info || { ready: false }) as EngineInfo);
    });

    saveBtn.addEventListener('click', async () => {
      saveBtn.setAttribute('disabled', 'disabled');
      saveBtn.textContent = '保存中…';
      const patch: any = {
        consciousness: {
          provider: select.value,
          layer: { root: rootInput.value.trim() },
          mem0: { baseUrl: mem0Base.value.trim() },
        },
      };
      const key = mem0Key.value.trim();
      if (key) patch.consciousness.mem0.apiKey = key;
      const r = await api('/v1/admin/config', 'PUT', patch);
      saveBtn.removeAttribute('disabled');
      saveBtn.textContent = '保存并应用';
      if (!r.ok) {
        toast(r.error || '保存失败', true);
        return;
      }
      toast('已切换意识引擎');
      onSaved();
    });
  })();
}
