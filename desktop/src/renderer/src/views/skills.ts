import { api, el, esc, fmtTime } from '../shared.js';
import { errorState } from '../errors.js';
import {
  button,
  card,
  emptyState,
  modal,
  note,
  pageHeader,
  pill,
  setLoading,
  skeleton,
  toast,
  type Tone,
} from '../ui.js';

interface ShelfSkill {
  name: string;
  archive?: string;
  displayName: string;
  category?: string;
  description: string;
  descriptionOriginal?: string;
  files: number;
  bytes: number;
  addedAt?: string | null;
  source?: { app?: string; label?: string; agent?: string; root?: string } | null;
}

interface EndInfo {
  id: string;
  name: string;
  online: boolean;
  endProtocol?: boolean;
  mcpConnected?: boolean;
  mcpConfigured?: boolean;
  mcpStatus?: string;
  lastSeen?: number;
}

type DeliveryStatus = 'pending' | 'pulling' | 'done' | 'failed';

interface DeliveryInfo {
  id: string;
  skill: string;
  displayName: string;
  end: string;
  endName: string;
  status: DeliveryStatus;
  via?: string;
  installedDir?: string;
  fileCount: number;
  bytes: number;
  createdAt?: string | null;
  pulledAt?: string | null;
  ackedAt?: string | null;
  error?: string;
}

interface ShelfPayload {
  ok?: boolean;
  skills?: ShelfSkill[];
  ends?: EndInfo[];
  deliveries?: DeliveryInfo[];
}

const STATUS_META: Record<DeliveryStatus, { label: string; tone: Tone }> = {
  pending: { label: '待领取', tone: 'warn' },
  pulling: { label: '正在领取', tone: 'warn' },
  done: { label: '已送达', tone: 'ok' },
  failed: { label: '失败', tone: 'err' },
};

function fmtBytes(bytes?: number): string {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function fmtWhen(iso?: string | null): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? fmtTime(ts) : iso;
}

function gotoPage(page: string): void {
  window.dispatchEvent(new CustomEvent('secretary-pavilion:navigate', { detail: { page } }));
}

const SHELF_VIEW_KEY = 'secretary-pavilion.skillsView';

function readShelfView(): 'card' | 'list' {
  try {
    return localStorage.getItem(SHELF_VIEW_KEY) === 'list' ? 'list' : 'card';
  } catch {
    return 'card';
  }
}

function saveShelfView(view: 'card' | 'list'): void {
  try {
    localStorage.setItem(SHELF_VIEW_KEY, view);
  } catch {
    // ignore storage failures
  }
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.onload = () => {
      const text = String(reader.result || '');
      const idx = text.indexOf(',');
      resolve(idx >= 0 ? text.slice(idx + 1) : text);
    };
    reader.readAsDataURL(file);
  });
}

export async function renderSkills(host: HTMLElement, opts?: { file?: string; sessionId?: string }): Promise<void> {
  void opts;
  const root = el('div');
  const refreshBtn = button('刷新', 'ghost', () => void load(false));
  const importBtn = button('导入 ZIP 技能', 'ghost');
  const fileInput = el('input', { type: 'file', accept: '.zip,application/zip' }) as HTMLInputElement;
  fileInput.style.display = 'none';
  root.appendChild(pageHeader('Skill 书架', '收着你想留下的技能，也能传给接入的 agent 软件', [importBtn, refreshBtn]));
  root.appendChild(fileInput);
  const body = el('div');
  root.appendChild(body);
  host.replaceChildren(root);

  const importZipFile = async (file: File): Promise<void> => {
    if (!/\.zip$/i.test(file.name)) {
      toast('请选择 .zip 技能压缩包', { error: true });
      return;
    }
    setLoading(importBtn, '读取 zip…');
    let b64 = '';
    try {
      b64 = await fileToBase64(file);
    } catch (e) {
      setLoading(importBtn, null);
      toast(`读取文件失败：${String((e as Error)?.message || e)}`, { error: true });
      return;
    }
    const send = async (overwrite: boolean) => {
      setLoading(importBtn, overwrite ? '覆盖导入…' : '导入中…');
      const r = await api<{ ok?: boolean; conflict?: boolean; name?: string; displayName?: string; files?: number; bytes?: number; skipped?: number }>(
        '/v1/admin/skills/import',
        'POST',
        { filename: file.name, dataBase64: b64, overwrite },
        { timeoutMs: 120000 },
      );
      setLoading(importBtn, null);
      return r;
    };
    let r = await send(false);
    if (!r.ok && r.status === 409) {
      const name = r.data?.name || file.name.replace(/\.zip$/i, '');
      const confirmed = await modal({
        title: `覆盖同名技能「${name}」？`,
        body: '书架里已经有同名技能；覆盖后旧技能包会备份到书架隐藏目录，新内容替换为这个压缩包。',
        confirmLabel: '覆盖导入',
        cancelLabel: '取消',
        danger: true,
      });
      if (!confirmed) return;
      r = await send(true);
    }
    if (!r.ok) {
      toast(r.error || '导入技能失败', { error: true });
      return;
    }
    const d = r.data || {};
    toast(`已导入技能「${d.displayName || d.name || file.name}」：${d.files ?? 0} 个文件，${fmtBytes(d.bytes)}`);
    await load(false);
  };
  importBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file) void importZipFile(file);
  });

  const load = async (first: boolean): Promise<void> => {
    if (first) body.replaceChildren(skeleton('list', 4));
    else setLoading(refreshBtn, '读取中…');
    const r = await api<ShelfPayload>('/v1/admin/skills');
    if (!first) setLoading(refreshBtn, null);
    if (!root.isConnected) return;
    if (!r.ok) {
      body.replaceChildren(errorState(r, () => void load(true)));
      return;
    }
    paint(r.data || {});
  };

  const pickEnd = async (skill: ShelfSkill, ends: EndInfo[]): Promise<void> => {
    if (!ends.length) {
      toast('还没有 agent 软件接入代理，先接入一个 agent', { error: true });
      return;
    }
    let picked = (ends.find((e) => e.mcpConnected) || ends.find((e) => e.online) || ends[0]).id;
    const box = el('div');
    const lead = el('div', { style: 'margin-bottom:10px' });
    lead.appendChild(el('div', {}, `把「${esc(skill.displayName)}」传给哪一只「手」？`));
    lead.appendChild(
      el(
        'div',
        { class: 'muted', style: 'font-size:12px;margin-top:4px' },
        `${skill.files} 个文件 · ${fmtBytes(skill.bytes)}。桥接已连接的端会直接送达；走端协议的端会等它来领取，这里都能看到进度。`,
      ),
    );
    box.appendChild(lead);

    const list = el('div', { class: 'list' });
    const itemEls = new Map<string, HTMLElement>();
    const protoHint = el('div', { class: 'note', style: 'margin-top:8px;font-size:12px' });
    const syncHint = (): void => {
      const cur = ends.find((e) => e.id === picked);
      let text = '';
      let tone = '';
      if (cur?.mcpConnected) {
        text = `${cur.name || cur.id} 的桥接已连接：传送会直接经桥接安装进它的技能目录，不用它来领。`;
        tone = 'var(--ok)';
      } else if (cur?.mcpConfigured) {
        text = `${cur.name || cur.id} 的桥接配了但还没连上：先到「Agent 与工具」确认桥接在运行并刷新状态，传送可能会失败。`;
        tone = 'var(--warn)';
      } else if (cur?.endProtocol === false) {
        text = `${cur.name || cur.id} 还没装桥接：传送会停在「待领取」，先到「Agent 与工具」给它「安装桥接…」再传送。`;
        tone = 'var(--warn)';
      } else if (cur) {
        text = `${cur.name || cur.id} 走了端协议：传送后等它来 /v1/end/skills 领取。`;
      }
      protoHint.style.display = text ? '' : 'none';
      protoHint.textContent = text;
      protoHint.style.color = tone;
    };
    for (const end of ends) {
      const item = el('button', {
        type: 'button',
        class: `list-item${end.id === picked ? ' active' : ''}`,
        style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;border:0;width:100%;text-align:left;color:inherit;font:inherit',
      });
      const left = el('span');
      left.appendChild(el('span', { style: 'font-weight:600' }, esc(end.name || end.id)));
      left.appendChild(el('span', { class: 'muted mono', style: 'font-size:11.5px;margin-left:8px' }, esc(end.id)));
      item.appendChild(left);
      item.appendChild(
        end.mcpConnected
          ? pill('桥接已连接 · 可直推', 'ok')
          : end.mcpConfigured
            ? pill('桥接未连上', 'warn')
            : end.endProtocol === false
              ? pill('未装桥接', 'off')
              : pill(end.online ? '在线' : '离线', end.online ? 'ok' : 'off'),
      );
      item.addEventListener('click', () => {
        picked = end.id;
        for (const [id, node] of itemEls) node.classList.toggle('active', id === picked);
        syncHint();
      });
      itemEls.set(end.id, item);
      list.appendChild(item);
    }
    box.appendChild(list);
    box.appendChild(protoHint);
    syncHint();

    const confirmed = await modal({
      title: '传送技能',
      body: box,
      confirmLabel: '传送',
    });
    if (!confirmed) return;
    const r = await api<{ ok?: boolean; existing?: boolean; delivery?: DeliveryInfo }>('/v1/admin/skills/deliver', 'POST', {
      skill: skill.name,
      end: picked,
    });
    if (!r.ok) {
      toast(r.error || '传送失败', { error: true });
      return;
    }
    const d = r.data?.delivery;
    if (d) {
      const target = d.endName || d.end;
      if (d.status === 'done') {
        toast(
          d.via === 'mcp'
            ? `已安装：${skill.displayName} → ${target}（文件已写入它的技能目录）`
            : `已送达：${skill.displayName} → ${target}（对方已确认领取）`,
        );
      } else if (d.status === 'failed') {
        toast(`传送失败：${d.error || '未知原因'}`, { error: true });
      } else if (d.status === 'pulling') {
        toast(`${target} 正在领取：${skill.displayName}`);
      } else {
        toast(`${r.data?.existing ? '之前已排过，等待' : '已排上，等待'} ${target} 来领取：${skill.displayName}`);
      }
    } else {
      toast(`已排上传送：${skill.displayName}`);
    }
    await load(false);
  };

  let shelfQuery = '';
  let shelfCategory = '';
  let shelfSort = 'default';
  let shelfView: 'card' | 'list' = readShelfView();

  const paint = (data: ShelfPayload): void => {
    body.replaceChildren();
    const skills = Array.isArray(data.skills) ? data.skills : [];
    const ends = Array.isArray(data.ends) ? data.ends : [];
    const deliveries = Array.isArray(data.deliveries) ? data.deliveries : [];

    body.appendChild(
      note('书架里的每个技能统一保存为 .zip 技能包（迁移时勾选的技能也会整份打包到这里，密钥类文件和 .venv 之类的目录会跳过）。可以点右上角「导入 ZIP 技能」手动把本地 zip 放进书架（zip 根目录或单个顶层文件夹里要有 SKILL.md）；选一个技能就能传送给已接入的 agent 软件。'),
    );
    const endsLine = ends.length
      ? `现在接入的 agent 软件：${ends.map((e) => `${e.name || e.id}${e.online ? '（在线）' : '（离线）'}`).join('、')}`
      : '现在还没有 agent 软件接入代理——先让一台连上来，才能传送技能。';
    body.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin:6px 0 16px' }, esc(endsLine)));

    // 每个技能只看最近一条传送，直接标在技能行上，不用翻下面的记录
    const latestBySkill = new Map<string, DeliveryInfo>();
    for (const d of deliveries) {
      if (!latestBySkill.has(d.skill)) latestBySkill.set(d.skill, d);
    }

    const deliveriesCard = card(`最近传送结果（${deliveries.length}）`);
    if (!deliveries.length) {
      deliveriesCard.appendChild(el('div', { class: 'muted', style: 'font-size:12.5px' }, '还没有传送记录。传送后会在这里显示已送达 / 待领取 / 失败原因。'));
    } else {
      for (const d of deliveries) {
        const meta = STATUS_META[d.status] || { label: d.status, tone: 'off' as Tone };
        const row = el('div', { class: 'list-item', style: 'cursor:default' });
        const head = el('div', { class: 'row', style: 'justify-content:space-between' });
        head.appendChild(el('div', {}, `${esc(d.displayName || d.skill)} <span class="muted" style="margin:0 4px">→</span> ${esc(d.endName || d.end)}`));
        head.appendChild(pill(d.status === 'done' && d.via === 'mcp' ? '已安装' : meta.label, meta.tone));
        row.appendChild(head);
        const timeText = d.status === 'done' || d.status === 'failed' ? fmtWhen(d.ackedAt || d.createdAt) : fmtWhen(d.createdAt);
        const viaText = d.status === 'done' ? (d.via === 'mcp' ? `已写入 ${d.installedDir || '技能目录'}` : '端协议已确认') : '';
        const detail = [
          `${d.fileCount} 个文件`,
          fmtBytes(d.bytes),
          viaText,
          timeText,
          d.status === 'failed' && d.error ? `失败原因：${d.error}` : '',
        ].filter(Boolean);
        row.appendChild(
          el('div', { class: 'muted', style: 'font-size:11.5px;margin-top:4px' }, esc(detail.join(' · '))),
        );
        deliveriesCard.appendChild(row);
      }
    }
    body.appendChild(deliveriesCard);

    const categories = Array.from(new Set(skills.map((s) => s.category || '其他'))).sort((a, b) => a.localeCompare(b, 'zh-CN'));
    if (shelfCategory && !categories.includes(shelfCategory)) shelfCategory = '';

    const shelfCard = el('div', { class: 'card' });
    const shelfHead = el('div', { class: 'row', style: 'justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px' });
    const shelfTitle = el('h3', { style: 'margin:0;font-size:14px' }, '');
    shelfHead.appendChild(shelfTitle);
    const filtersRow = el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px' });
    const searchInput = el('input', { type: 'search', placeholder: '搜索技能名称 / 描述 / 分类' }) as HTMLInputElement;
    searchInput.value = shelfQuery;
    searchInput.style.cssText = 'min-width:220px;flex:1;max-width:340px';
    filtersRow.appendChild(searchInput);
    const sortSel = el('select') as HTMLSelectElement;
    const SORT_OPTIONS: Array<[string, string]> = [
      ['default', '排序：默认（名称）'],
      ['name-asc', '排序：名称 A→Z'],
      ['name-desc', '排序：名称 Z→A'],
      ['category', '排序：按分类'],
      ['files-desc', '排序：文件数 多→少'],
      ['files-asc', '排序：文件数 少→多'],
      ['bytes-desc', '排序：体积 大→小'],
      ['bytes-asc', '排序：体积 小→大'],
      ['added-desc', '排序：最近放入'],
      ['added-asc', '排序：最早放入'],
    ];
    for (const [v, label] of SORT_OPTIONS) sortSel.appendChild(el('option', { value: v }, label));
    sortSel.value = shelfSort;
    filtersRow.appendChild(sortSel);
    const viewSwitch = el('div', { class: 'view-switch', role: 'group', 'aria-label': '显示方式' });
    const viewBtns = new Map<'card' | 'list', HTMLButtonElement>();
    for (const [value, label] of [['card', '卡片'], ['list', '列表']] as Array<['card' | 'list', string]>) {
      const vb = el('button', { type: 'button' }, label) as HTMLButtonElement;
      vb.addEventListener('click', () => {
        shelfView = value;
        saveShelfView(value);
        renderShelf();
      });
      viewBtns.set(value, vb);
      viewSwitch.appendChild(vb);
    }
    filtersRow.appendChild(viewSwitch);
    const clearBtn = button('清空筛选', 'ghost');
    clearBtn.style.fontSize = '11.5px';
    filtersRow.appendChild(clearBtn);
    shelfCard.appendChild(shelfHead);
    shelfCard.appendChild(filtersRow);
    const categoryRow = el('div', { class: 'chip-row' });
    const chipEls = new Map<string, HTMLButtonElement>();
    const addChip = (value: string, label: string): void => {
      const chip = el('button', { type: 'button', class: 'chip' }, esc(label)) as HTMLButtonElement;
      chip.addEventListener('click', () => {
        shelfCategory = value;
        renderShelf();
      });
      chipEls.set(value, chip);
      categoryRow.appendChild(chip);
    };
    addChip('', `全部分类（${skills.length}）`);
    for (const c of categories) {
      addChip(c, `${c}（${skills.filter((s) => (s.category || '其他') === c).length}）`);
    }
    shelfCard.appendChild(categoryRow);
    const shelfList = el('div');
    shelfCard.appendChild(shelfList);

    const deliveryTarget = (last: DeliveryInfo): string => {
      const errBit = last.status === 'failed' && last.error ? ` · ${last.error}` : '';
      const viaBit = last.status === 'done' && last.via === 'mcp' ? ' · 已写入技能目录' : '';
      return `→ ${last.endName || last.end}${viaBit}${errBit}`;
    };

    const buildListRow = (s: ShelfSkill): HTMLElement => {
      const row = el('div', {
        class: 'list-item',
        style: 'cursor:default;display:flex;align-items:center;justify-content:space-between;gap:12px',
      });
      const left = el('div', { style: 'min-width:0;flex:1' });
      const titleLine = el('div', { class: 'row', style: 'align-items:center;gap:6px;flex-wrap:wrap' });
      titleLine.appendChild(el('span', { style: 'font-weight:600;font-size:13px' }, esc(s.displayName || s.name)));
      titleLine.appendChild(pill(s.category || '其他', 'off'));
      left.appendChild(titleLine);
      left.appendChild(
        el('div', { style: 'font-size:12.5px;line-height:1.6;margin-top:3px;color:var(--text-2);word-break:break-word' }, esc(s.description || s.descriptionOriginal || '（没有描述）')),
      );
      const from = s.source?.label || s.source?.app || '';
      const meta = [
        `${s.files} 个文件`,
        fmtBytes(s.bytes),
        from ? `来自 ${from}` : '',
        s.addedAt ? `放入 ${fmtWhen(s.addedAt)}` : '',
      ].filter(Boolean);
      left.appendChild(el('div', { class: 'muted', style: 'font-size:11.5px;margin-top:4px' }, esc(meta.join(' · '))));
      const last = latestBySkill.get(s.name);
      if (last) {
        const sm = STATUS_META[last.status] || { label: last.status, tone: 'off' as Tone };
        const lastLine = el('div', { class: 'row', style: 'align-items:center;gap:6px;margin-top:4px;flex-wrap:wrap' });
        const lastLabel = last.status === 'done' && last.via === 'mcp' ? '已安装' : sm.label;
        lastLine.appendChild(pill(`最近：${lastLabel}`, sm.tone));
        lastLine.appendChild(
          el('span', { class: 'muted', style: 'font-size:11.5px' }, esc(deliveryTarget(last))),
        );
        left.appendChild(lastLine);
      }
      row.appendChild(left);
      const sendBtn = button('传送…', 'ghost', () => void pickEnd(s, ends));
      sendBtn.style.flexShrink = '0';
      row.appendChild(sendBtn);
      return row;
    };

    const buildCard = (s: ShelfSkill): HTMLElement => {
      const box = el('div', { class: 'skill-card' });
      const top = el('div', { class: 'skill-card-top' });
      const titleText = s.displayName || s.name;
      top.appendChild(el('div', { class: 'skill-card-title', title: titleText }, esc(titleText)));
      top.appendChild(pill(s.category || '其他', 'off'));
      box.appendChild(top);

      const descText = s.description || s.descriptionOriginal || '（没有描述）';
      box.appendChild(el('div', { class: 'skill-card-desc', title: descText }, esc(descText)));

      const last = latestBySkill.get(s.name);
      if (last) {
        const sm = STATUS_META[last.status] || { label: last.status, tone: 'off' as Tone };
        const lastLabel = last.status === 'done' && last.via === 'mcp' ? '已安装' : sm.label;
        const statusRow = el('div', { class: 'skill-card-status' });
        statusRow.appendChild(pill(`最近：${lastLabel}`, sm.tone));
        statusRow.appendChild(el('span', { class: 'skill-card-target', title: deliveryTarget(last) }, esc(deliveryTarget(last))));
        box.appendChild(statusRow);
      } else {
        box.appendChild(el('div', { class: 'skill-card-status muted' }, '还没传送过'));
      }

      const foot = el('div', { class: 'skill-card-foot' });
      const from = s.source?.label || s.source?.app || '';
      const metaText = [`${s.files} 个文件`, fmtBytes(s.bytes), from ? `来自 ${from}` : '', s.addedAt ? `放入 ${fmtWhen(s.addedAt)}` : '']
        .filter(Boolean)
        .join(' · ');
      foot.appendChild(el('span', { class: 'skill-card-meta', title: metaText }, esc(metaText)));
      const sendBtn = button('传送…', 'ghost', () => void pickEnd(s, ends));
      sendBtn.classList.add('skill-card-send');
      foot.appendChild(sendBtn);
      box.appendChild(foot);
      return box;
    };

    const renderShelf = (): void => {
      for (const [value, chip] of chipEls) chip.classList.toggle('active', (shelfCategory || '') === value);
      for (const [value, vb] of viewBtns) {
        vb.classList.toggle('active', shelfView === value);
        vb.setAttribute('aria-pressed', String(shelfView === value));
      }
      const q = shelfQuery.trim().toLowerCase();
      const list = skills.filter((s) => {
        if (shelfCategory && (s.category || '其他') !== shelfCategory) return false;
        if (!q) return true;
        const hay = [s.name, s.displayName, s.description, s.descriptionOriginal, s.category, s.source?.label, s.source?.app]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      });
      const cmpName = (a: ShelfSkill, b: ShelfSkill) => (a.displayName || a.name).localeCompare(b.displayName || b.name, 'zh-CN');
      const cmpAdded = (a: ShelfSkill, b: ShelfSkill) => (Date.parse(a.addedAt || '') || 0) - (Date.parse(b.addedAt || '') || 0);
      if (shelfSort === 'name-desc') list.sort((a, b) => -cmpName(a, b));
      else if (shelfSort === 'category') list.sort((a, b) => (a.category || '其他').localeCompare(b.category || '其他', 'zh-CN') || cmpName(a, b));
      else if (shelfSort === 'files-desc') list.sort((a, b) => (b.files || 0) - (a.files || 0) || cmpName(a, b));
      else if (shelfSort === 'files-asc') list.sort((a, b) => (a.files || 0) - (b.files || 0) || cmpName(a, b));
      else if (shelfSort === 'bytes-desc') list.sort((a, b) => (b.bytes || 0) - (a.bytes || 0) || cmpName(a, b));
      else if (shelfSort === 'bytes-asc') list.sort((a, b) => (a.bytes || 0) - (b.bytes || 0) || cmpName(a, b));
      else if (shelfSort === 'added-desc') list.sort((a, b) => cmpAdded(b, a) || cmpName(a, b));
      else if (shelfSort === 'added-asc') list.sort((a, b) => cmpAdded(a, b) || cmpName(a, b));
      else list.sort(cmpName);
      shelfTitle.textContent = `书架里的技能（${list.length}${list.length === skills.length ? '' : ` / ${skills.length}`} 个）`;
      shelfList.classList.toggle('skill-grid', shelfView === 'card');
      shelfList.replaceChildren();
      if (!skills.length) {
        shelfList.classList.remove('skill-grid');
        const box = emptyState('书架还是空的');
        const row = el('div', { class: 'row', style: 'justify-content:center;gap:8px;margin-top:10px' });
        row.appendChild(button('导入 ZIP 技能', 'primary', () => fileInput.click()));
        row.appendChild(button('去迁移页挑技能', 'ghost', () => gotoPage('migrate')));
        box.appendChild(row);
        shelfList.appendChild(box);
        return;
      }
      if (!list.length) {
        shelfList.classList.remove('skill-grid');
        shelfList.appendChild(
          el('div', { class: 'muted', style: 'font-size:12.5px;padding:8px 0' }, '没有匹配当前搜索/分类的技能，换个关键词或点「清空筛选」。'),
        );
        return;
      }
      for (const s of list) {
        shelfList.appendChild(shelfView === 'card' ? buildCard(s) : buildListRow(s));
      }
    };
    searchInput.addEventListener('input', () => {
      shelfQuery = searchInput.value;
      renderShelf();
    });
    sortSel.addEventListener('change', () => {
      shelfSort = sortSel.value;
      renderShelf();
    });
    clearBtn.addEventListener('click', () => {
      shelfQuery = '';
      shelfCategory = '';
      shelfSort = 'default';
      searchInput.value = '';
      sortSel.value = 'default';
      renderShelf();
    });
    renderShelf();
    body.appendChild(shelfCard);
  };

  await load(true);
}
