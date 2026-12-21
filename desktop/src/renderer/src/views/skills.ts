import { api, el, esc, exportShelfFiles, fmtBytes, fmtTime } from '../shared.js';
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

export async function renderSkills(host: HTMLElement, opts?: { file?: string; sessionId?: string; embedded?: boolean }): Promise<void> {
  const root = el('div');
  const refreshBtn = button('刷新', 'ghost', () => void load(false));
  const importBtn = button('导入 ZIP 技能', 'ghost');
  importBtn.classList.add('sm');
  refreshBtn.classList.add('sm');
  const fileInput = el('input', { type: 'file', accept: '.zip,application/zip' }) as HTMLInputElement;
  fileInput.style.display = 'none';
  if (!opts?.embedded) {
    root.appendChild(pageHeader('Skill 书架', '收着你想留下的技能，也能传给接入的 agent 软件', [refreshBtn]));
  }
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

  const pickEndForSkills = async (targetSkills: ShelfSkill[], ends: EndInfo[]): Promise<void> => {
    if (!targetSkills.length) return;
    if (!ends.length) {
      toast('还没有 agent 软件接入代理，先接入一个 agent', { error: true });
      return;
    }
    const multi = targetSkills.length > 1;
    const skill = targetSkills[0];
    let picked = (ends.find((e) => e.mcpConnected) || ends.find((e) => e.online) || ends[0]).id;
    const box = el('div');
    const lead = el('div', { style: 'margin-bottom:10px' });
    lead.appendChild(el('div', {}, multi ? `把所选 ${targetSkills.length} 个技能传给哪个 agent？` : `把「${esc(skill.displayName)}」传给哪个 agent？`));
    const totalBytes = targetSkills.reduce((sum, s) => sum + (Number(s.bytes) || 0), 0);
    const totalFiles = targetSkills.reduce((sum, s) => sum + (Number(s.files) || 0), 0);
    lead.appendChild(
      el(
        'div',
        { class: 'muted', style: 'font-size:12px;margin-top:4px' },
        multi
          ? `${targetSkills.length} 个技能 · ${fmtBytes(totalBytes)}（共 ${totalFiles} 个文件）。桥接已连接的端会直接送达；走端协议的端会等对应 agent 来领取，这里都能看到进度。`
          : `${skill.files} 个文件 · ${fmtBytes(skill.bytes)}。桥接已连接的端会直接送达；走端协议的端会等对应 agent 来领取，这里都能看到进度。`,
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
        text = `${cur.name || cur.id} 的桥接已连接：传送会直接经桥接安装进TA的技能目录，不用TA来领。`;
        tone = 'var(--ok)';
      } else if (cur?.mcpConfigured) {
        text = `${cur.name || cur.id} 的桥接配了但还没连上：先到「Agent 与工具」确认桥接在运行并刷新状态，传送可能会失败。`;
        tone = 'var(--warn)';
      } else if (cur?.endProtocol === false) {
        text = `${cur.name || cur.id} 还没装桥接：传送会停在「待领取」，先到「Agent 与工具」给TA「安装桥接…」再传送。`;
        tone = 'var(--warn)';
      } else if (cur) {
        text = `${cur.name || cur.id} 走了端协议：传送后等TA来 /v1/end/skills 领取。`;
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
      title: multi ? `批量推送 ${targetSkills.length} 个技能` : '传送技能',
      body: box,
      confirmLabel: multi ? `推送 ${targetSkills.length} 个` : '传送',
    });
    if (!confirmed) return;
    if (multi) {
      const r = await api<{
        ok?: boolean;
        error?: string;
        results?: Array<{ skill: string; ok: boolean; existing?: boolean; status?: string; error?: string; delivery?: DeliveryInfo | null }>;
      }>('/v1/admin/skills/deliver-batch', 'POST', { skills: targetSkills.map((s) => s.name), end: picked });
      if (!r.ok || !r.data) {
        toast(r.data?.error || r.error || '批量推送失败', { error: true });
        return;
      }
      const results = r.data.results || [];
      if (!results.length) {
        toast(r.data?.error || '没有推送结果', { error: true });
        return;
      }
      const okN = results.filter((x) => x.ok).length;
      const doneN = results.filter((x) => x.ok && x.delivery?.status === 'done').length;
      const pendingN = results.filter((x) => x.ok && x.delivery?.status !== 'done' && x.delivery?.status !== 'failed').length;
      const failedN = results.length - doneN - pendingN;
      const target = ends.find((e) => e.id === picked)?.name || picked;
      if (!okN) {
        toast(`批量推送失败：${results.find((x) => !x.ok)?.error || '未知原因'}`, { error: true });
      } else {
        toast(
          `已推送到 ${target}：已送达 ${doneN} 个${pendingN ? `、待领取 ${pendingN} 个` : ''}${failedN ? `、失败 ${failedN} 个` : ''}`,
          failedN ? { error: true } : undefined,
        );
      }
      await load(false);
      return;
    }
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
            ? `已安装：${skill.displayName} → ${target}（文件已写入TA的技能目录）`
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

  const pickEnd = (skill: ShelfSkill, ends: EndInfo[]): Promise<void> => pickEndForSkills([skill], ends);

  const removeSkill = async (skill: ShelfSkill): Promise<void> => {
    const confirmed = await modal({
      title: `删除技能「${skill.displayName || skill.name}」？`,
      body: '会从书架删掉它的 zip 技能包并清掉书架元数据；删除后会放进回收站，可还原。已传送到客户端的技能不受影响；还没送达的传送记录会一并取消。',
      confirmLabel: '删除',
      cancelLabel: '取消',
      danger: true,
    });
    if (!confirmed) return;
    const r = await api<{ ok?: boolean; error?: string; backup?: string; recycleName?: string }>(
      `/v1/admin/skills/${encodeURIComponent(skill.name)}`,
      'DELETE',
    );
    if (!r.ok) {
      toast(r.error || '删除失败', { error: true });
      return;
    }
    toast(`已删除「${skill.displayName || skill.name}」${r.data?.recycleName ? '（已进回收站，可还原）' : r.data?.backup ? '（旧包已备份）' : ''}`);
    await load(false);
  };

  const removeSkills = async (namesRaw: string[]): Promise<void> => {
    const names = [...new Set(namesRaw.filter(Boolean))];
    if (!names.length) return;
    const confirmed = await modal({
      title: `删除所选 ${names.length} 个技能？`,
      body: '会从书架删掉所选技能的 zip 并清掉书架元数据；删除后会放进回收站，可还原。已传送到客户端的技能不受影响；还没送达的传送记录会一并取消。',
      confirmLabel: `删除 ${names.length} 个`,
      cancelLabel: '取消',
      danger: true,
    });
    if (!confirmed) return;
    const r = await api<{
      ok?: boolean;
      deleted?: Array<{ name: string; backup?: string }>;
      failed?: Array<{ name?: string; error?: string }>;
      error?: string;
    }>('/v1/admin/skills/delete', 'POST', { names });
    if (!r.ok || !r.data || r.data.ok === false) {
      toast(r.data?.error || r.error || '删除失败', { error: true });
      return;
    }
    const deleted = r.data.deleted || [];
    const failed = r.data.failed || [];
    if (failed.length) {
      toast(`已删除 ${deleted.length} 个，${failed.length} 个失败：${failed[0].error || '未知原因'}`, { error: true });
    } else {
      toast(`已删除 ${deleted.length} 个技能（已进回收站，可还原）`);
    }
    for (const n of names) shelfSelected.delete(n);
    shelfBatch = false;
    await load(false);
  };

  let shelfQuery = '';
  let shelfCategory = '';
  let shelfSort = 'added-desc';
  let shelfView: 'card' | 'list' = readShelfView();
  let shelfBatch = false;
  const shelfSelected = new Set<string>();
  let detailOverlay: { mask: HTMLElement; panel: HTMLElement; close: (immediate?: boolean) => void } | null = null;
  const closeDetail = (immediate = false): void => {
    if (!detailOverlay) return;
    const cur = detailOverlay;
    detailOverlay = null;
    cur.close(immediate);
  };

  const paint = (data: ShelfPayload): void => {
    body.replaceChildren();
    const skills = Array.isArray(data.skills) ? data.skills : [];
    const ends = Array.isArray(data.ends) ? data.ends : [];
    const deliveries = Array.isArray(data.deliveries) ? data.deliveries : [];
    for (const n of [...shelfSelected]) {
      if (!skills.some((s) => s.name === n)) shelfSelected.delete(n);
    }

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
      const deliveryRows: HTMLElement[] = [];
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
        deliveryRows.push(row);
        deliveriesCard.appendChild(row);
      }
      const COLLAPSED = 3;
      if (deliveryRows.length > COLLAPSED) {
        for (let i = COLLAPSED; i < deliveryRows.length; i += 1) deliveryRows[i].style.display = 'none';
        let expanded = false;
        const restCount = deliveryRows.length - COLLAPSED;
        const toggle = button(`展开其余 ${restCount} 条`, 'ghost');
        toggle.classList.add('sm');
        toggle.style.marginTop = '8px';
        toggle.addEventListener('click', () => {
          expanded = !expanded;
          for (let i = COLLAPSED; i < deliveryRows.length; i += 1) {
            deliveryRows[i].style.display = expanded ? '' : 'none';
          }
          toggle.textContent = expanded ? '收起' : `展开其余 ${restCount} 条`;
        });
        deliveriesCard.appendChild(toggle);
      }
    }
    body.appendChild(deliveriesCard);

    const categories = Array.from(new Set(skills.map((s) => s.category || '其他'))).sort((a, b) => a.localeCompare(b, 'zh-CN'));
    if (shelfCategory && !categories.includes(shelfCategory)) shelfCategory = '';

    const shelfCard = el('div', { class: 'card' });
    const shelfHead = el('div', { class: 'row', style: 'justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px' });
    const shelfTitle = el('h3', { style: 'margin:0;font-size:14px' }, '');
    const shelfHeadRight = el('div', { class: 'row', style: 'gap:6px;align-items:center;flex-wrap:wrap' });
    shelfHead.appendChild(shelfTitle);
    shelfHead.appendChild(shelfHeadRight);
    const filtersRow = el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px' });
    const searchInput = el('input', { type: 'search', placeholder: '搜索技能名称 / 描述 / 分类' }) as HTMLInputElement;
    searchInput.value = shelfQuery;
    searchInput.style.cssText = 'min-width:220px;flex:1;max-width:340px';
    filtersRow.appendChild(searchInput);
    const sortSel = el('select') as HTMLSelectElement;
    const SORT_OPTIONS: Array<[string, string]> = [
      ['added-desc', '排序：最近放入'],
      ['added-asc', '排序：最早放入'],
      ['default', '排序：默认（名称）'],
      ['name-asc', '排序：名称 A→Z'],
      ['name-desc', '排序：名称 Z→A'],
      ['category', '排序：按分类'],
      ['files-desc', '排序：文件数 多→少'],
      ['files-asc', '排序：文件数 少→多'],
      ['bytes-desc', '排序：体积 大→小'],
      ['bytes-asc', '排序：体积 小→大'],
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

    const toggleSkillSelect = (name: string): void => {
      if (shelfSelected.has(name)) shelfSelected.delete(name);
      else shelfSelected.add(name);
      renderShelf();
    };

    const openSkillDetail = (s: ShelfSkill, originEl: HTMLElement): void => {
      closeDetail(true);
      const descFull = s.description || s.descriptionOriginal || '（没有描述）';
      const descOriginal = s.descriptionOriginal && s.descriptionOriginal !== s.description ? s.descriptionOriginal : '';
      const mask = el('div', { class: 'skill-detail-mask' });
      const panel = el('div', { class: 'skill-detail', role: 'dialog', 'aria-modal': 'true' });
      const inner = el('div', { class: 'skill-detail-inner' });
      const head = el('div', { class: 'skill-detail-head' });
      const titleWrap = el('div', { class: 'skill-detail-titlewrap' });
      titleWrap.appendChild(el('div', { class: 'skill-detail-title' }, esc(s.displayName || s.name)));
      const sub = el('div', { class: 'skill-detail-sub' });
      sub.appendChild(pill(s.category || '其他', 'off'));
      sub.appendChild(el('span', { class: 'muted mono', style: 'font-size:11.5px' }, esc(s.name)));
      titleWrap.appendChild(sub);
      head.appendChild(titleWrap);
      const x = el('button', { type: 'button', class: 'x' }, '×');
      head.appendChild(x);
      inner.appendChild(head);
      const bodyEl = el('div', { class: 'skill-detail-body' });
      const descHead = el('div', { class: 'row', style: 'align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap' });
      descHead.appendChild(el('div', { class: 'skill-detail-section-label', style: 'margin:0' }, '完整简介'));
      const cjkCount = (descFull.match(/[\u4e00-\u9fff]/g) || []).length;
      const targetLang: 'zh' | 'en' = cjkCount > Math.max(2, descFull.length * 0.2) ? 'en' : 'zh';
      const targetLabel = targetLang === 'en' ? '英文' : '中文';
      const trBtn = button(`翻译成${targetLabel}`, 'ghost');
      trBtn.classList.add('sm');
      if (!descFull.trim()) trBtn.style.display = 'none';
      descHead.appendChild(trBtn);
      bodyEl.appendChild(descHead);
      bodyEl.appendChild(el('div', { class: 'skill-detail-desc' }, esc(descFull)));
      const trHost = el('div');
      bodyEl.appendChild(trHost);
      let translatedText = '';
      let showTranslation = false;
      const renderTranslation = (): void => {
        trHost.replaceChildren();
        if (showTranslation && translatedText) {
          trHost.appendChild(el('div', { class: 'skill-detail-section-label' }, `译文（机器翻译 · ${targetLabel}）`));
          trHost.appendChild(el('div', { class: 'skill-detail-desc', style: 'white-space:pre-wrap' }, esc(translatedText)));
        }
        trBtn.textContent = showTranslation ? '隐藏译文' : translatedText ? '显示译文' : `翻译成${targetLabel}`;
      };
      trBtn.addEventListener('click', async () => {
        if (translatedText) {
          showTranslation = !showTranslation;
          renderTranslation();
          return;
        }
        trBtn.disabled = true;
        trBtn.textContent = '翻译中…';
        const r = await api<{ ok?: boolean; text?: string; error?: string }>(
          '/v1/admin/skills/translate',
          'POST',
          { text: descFull, target: targetLang },
          { timeoutMs: 90000 },
        );
        trBtn.disabled = false;
        if (!r.ok || !r.data?.text) {
          trBtn.textContent = `翻译成${targetLabel}`;
          toast(r.data?.error || r.error || '翻译失败', { error: true });
          return;
        }
        translatedText = String(r.data.text);
        showTranslation = true;
        renderTranslation();
      });
      if (descOriginal) {
        bodyEl.appendChild(el('div', { class: 'skill-detail-section-label' }, '原文简介'));
        bodyEl.appendChild(el('div', { class: 'skill-detail-desc', style: 'color:var(--muted)' }, esc(descOriginal)));
      }
      const last = latestBySkill.get(s.name);
      if (last) {
        const sm = STATUS_META[last.status] || { label: last.status, tone: 'off' as Tone };
        const lastLabel = last.status === 'done' && last.via === 'mcp' ? '已安装' : sm.label;
        bodyEl.appendChild(el('div', { class: 'skill-detail-section-label' }, '最近传送'));
        const stLine = el('div', { class: 'row', style: 'gap:6px;align-items:center;flex-wrap:wrap' });
        stLine.appendChild(pill(lastLabel, sm.tone));
        stLine.appendChild(el('span', { class: 'muted', style: 'font-size:12px' }, esc(deliveryTarget(last))));
        bodyEl.appendChild(stLine);
      }
      const from = s.source?.label || s.source?.app || '';
      const meta = [
        `${s.files} 个文件`,
        fmtBytes(s.bytes),
        from ? `来自 ${from}` : '',
        s.addedAt ? `放入 ${fmtWhen(s.addedAt)}` : '',
      ].filter(Boolean);
      bodyEl.appendChild(el('div', { class: 'skill-detail-section-label' }, '信息'));
      bodyEl.appendChild(el('div', { class: 'muted', style: 'font-size:12px;line-height:1.7' }, esc(meta.join(' · '))));
      inner.appendChild(bodyEl);

      const foot = el('div', { class: 'skill-detail-foot' });
      const delBtn = button('删除', 'ghost', () => {
        closeDetail(true);
        void removeSkill(s);
      });
      const sendBtn = button('传送…', 'primary', () => {
        closeDetail(true);
        void pickEnd(s, ends);
      });
      for (const b of [delBtn, sendBtn]) b.classList.add('skill-detail-btn');
      foot.appendChild(delBtn);
      foot.appendChild(sendBtn);
      inner.appendChild(foot);
      panel.appendChild(inner);

      const originRect = originEl.getBoundingClientRect();
      document.body.appendChild(mask);
      document.body.appendChild(panel);
      const pr = panel.getBoundingClientRect();
      const dx = originRect.left + originRect.width / 2 - (pr.left + pr.width / 2);
      const dy = originRect.top + originRect.height / 2 - (pr.top + pr.height / 2);
      const sx = Math.max(0.06, Math.min(1, originRect.width / Math.max(1, pr.width)));
      const sy = Math.max(0.06, Math.min(1, originRect.height / Math.max(1, pr.height)));
      const vw = window.innerWidth || 1;
      const vh = window.innerHeight || 1;
      const cardCx = originRect.left + originRect.width / 2;
      const cardCy = originRect.top + originRect.height / 2;
      // 按卡片在视口里的相对位置给一点偏好方向的入场倾角，离中心越远越明显
      const tilt = Math.max(-2.6, Math.min(2.6, (cardCx / vw - 0.5) * -4 + (cardCy / vh - 0.5) * 1.6));
      const fromTransform = `translate3d(calc(-50% + ${dx}px), calc(-50% + ${dy}px), 0) scale(${sx}, ${sy}) rotate(${tilt}deg)`;
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const openAnims: Animation[] = [];
      if (!reduce && typeof panel.animate === 'function') {
        // 只动合成层的 transform/opacity：面板从卡片矩形带倾角弹出、轻微过冲回弹再落定；
        // 头/正文/底部按钮分层渐入。大段文字不跟随缩放逐帧重栅格化
        panel.style.willChange = 'transform';
        const moveAnim = panel.animate(
          [
            { transform: fromTransform, offset: 0 },
            { transform: `translate3d(-50%, -50%, 0) scale(1.018) rotate(${-tilt * 0.16}deg)`, offset: 0.72 },
            { transform: 'translate3d(-50%, -50%, 0) scale(0.995) rotate(0deg)', offset: 0.88 },
            { transform: 'translate3d(-50%, -50%, 0) scale(1) rotate(0deg)', offset: 1 },
          ],
          { duration: 460, easing: 'cubic-bezier(0.16, 0.92, 0.28, 1)' },
        );
        openAnims.push(moveAnim);
        mask.animate([{ opacity: 0 }, { opacity: 0.7 }, { opacity: 1 }], { duration: 240, easing: 'ease-out' });
        const stagger: Array<[HTMLElement, number, number, string]> = [
          [head, 70, 10, '0.97'],
          [bodyEl, 120, 16, '1'],
          [foot, 185, 10, '1'],
        ];
        for (const [node, delay, shift, startScale] of stagger) {
          openAnims.push(
            node.animate(
              [
                { opacity: 0, transform: `translate3d(0, ${shift}px, 0) scale(${startScale})` },
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
              ],
              { duration: 260, delay, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' },
            ),
          );
        }
        const clearWillChange = (): void => {
          panel.style.willChange = '';
        };
        moveAnim.finished.then(clearWillChange, clearWillChange);
      }
      const opener = document.activeElement;
      let closed = false;
      let closing = false;
      const onKey = (e: KeyboardEvent): void => {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeDetail();
        }
      };
      let observer: MutationObserver | null = new MutationObserver(() => {
        if (originEl.isConnected) return;
        observer?.disconnect();
        observer = null;
        closeDetail();
      });
      observer.observe(document.body, { childList: true, subtree: true });
      const finish = (): void => {
        if (closed) return;
        closed = true;
        observer?.disconnect();
        observer = null;
        mask.remove();
        panel.remove();
        document.removeEventListener('keydown', onKey);
        if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
      };
      const cleanup = (immediate = false): void => {
        if (closed || closing) return;
        if (!immediate && !reduce && typeof panel.animate === 'function') {
          closing = true;
          for (const a of openAnims) {
            try {
              a.cancel();
            } catch {
              // 已结束
            }
          }
          panel.style.willChange = 'transform';
          panel.style.pointerEvents = 'none';
          mask.style.pointerEvents = 'none';
          const collapse = panel.animate(
            [
              { transform: 'translate3d(-50%, -50%, 0) scale(1) rotate(0deg)', opacity: 1 },
              {
                transform: `translate3d(calc(-50% + ${dx}px), calc(-50% + ${dy}px), 0) scale(${Math.max(sx, 0.2)}, ${Math.max(sy, 0.2)}) rotate(${tilt}deg)`,
                opacity: 0.12,
              },
            ],
            { duration: 190, easing: 'cubic-bezier(0.4, 0, 0.7, 1)' },
          );
          mask.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, easing: 'ease-out' });
          inner.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, easing: 'ease-out' });
          collapse.finished.then(finish, finish);
          return;
        }
        finish();
      };
      detailOverlay = { mask, panel, close: cleanup };
      mask.addEventListener('click', () => closeDetail());
      x.addEventListener('click', () => closeDetail());
      document.addEventListener('keydown', onKey);
      panel.setAttribute('tabindex', '-1');
      panel.focus();
    };

    const buildListRow = (s: ShelfSkill): HTMLElement => {
      const row = el('div', {
        class: `list-item${shelfSelected.has(s.name) ? ' selected' : ''}`,
        style: `cursor:${shelfBatch ? 'pointer' : 'default'};display:flex;align-items:center;justify-content:space-between;gap:12px`,
      });
      if (shelfBatch) {
        const cb = el('input', { type: 'checkbox', class: 'skill-select-box' }) as HTMLInputElement;
        cb.checked = shelfSelected.has(s.name);
        cb.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('change', () => toggleSkillSelect(s.name));
        row.appendChild(cb);
      }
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
      if (!shelfBatch) {
        const rowActions = el('div', { class: 'row', style: 'gap:6px;flex-shrink:0' });
        rowActions.appendChild(button('传送…', 'ghost', () => void pickEnd(s, ends)));
        rowActions.appendChild(button('删除', 'ghost', () => void removeSkill(s)));
        row.appendChild(rowActions);
      } else {
        row.addEventListener('click', (e) => {
          if ((e.target as HTMLElement | null)?.closest('button')) return;
          toggleSkillSelect(s.name);
        });
      }
      return row;
    };

    const buildCard = (s: ShelfSkill): HTMLElement => {
      const box = el('div', {
        class: `skill-card${shelfBatch ? ' selectable' : ''}${shelfSelected.has(s.name) ? ' selected' : ''}`,
      });
      box.title = shelfBatch ? '点击选择 / 取消选择' : '点击查看完整简介';
      const top = el('div', { class: 'skill-card-top' });
      const titleText = s.displayName || s.name;
      if (shelfBatch) {
        const cb = el('input', { type: 'checkbox', class: 'skill-select-box' }) as HTMLInputElement;
        cb.checked = shelfSelected.has(s.name);
        cb.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('change', () => toggleSkillSelect(s.name));
        top.appendChild(cb);
      }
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
      if (!shelfBatch) {
        const footActions = el('div', { class: 'skill-card-actions' });
        const delBtn = button('删除', 'ghost', () => void removeSkill(s));
        const sendBtn = button('传送…', 'ghost', () => void pickEnd(s, ends));
        for (const b of [delBtn, sendBtn]) b.classList.add('skill-card-action');
        footActions.appendChild(delBtn);
        footActions.appendChild(sendBtn);
        foot.appendChild(footActions);
      }
      box.appendChild(foot);
      box.addEventListener('click', (e) => {
        if ((e.target as HTMLElement | null)?.closest('button')) return;
        if (shelfBatch) {
          toggleSkillSelect(s.name);
          return;
        }
        openSkillDetail(s, box);
      });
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
      if (shelfSort === 'added-asc') list.sort((a, b) => cmpAdded(a, b) || cmpName(a, b));
      else if (shelfSort === 'name-asc') list.sort(cmpName);
      else if (shelfSort === 'name-desc') list.sort((a, b) => -cmpName(a, b));
      else if (shelfSort === 'category') list.sort((a, b) => (a.category || '其他').localeCompare(b.category || '其他', 'zh-CN') || cmpName(a, b));
      else if (shelfSort === 'files-desc') list.sort((a, b) => (b.files || 0) - (a.files || 0) || cmpName(a, b));
      else if (shelfSort === 'files-asc') list.sort((a, b) => (a.files || 0) - (b.files || 0) || cmpName(a, b));
      else if (shelfSort === 'bytes-desc') list.sort((a, b) => (b.bytes || 0) - (a.bytes || 0) || cmpName(a, b));
      else if (shelfSort === 'bytes-asc') list.sort((a, b) => (a.bytes || 0) - (b.bytes || 0) || cmpName(a, b));
      else list.sort((a, b) => cmpAdded(b, a) || cmpName(a, b));
      shelfTitle.textContent = `书架里的技能（${list.length}${list.length === skills.length ? '' : ` / ${skills.length}`} 个）`;
      shelfHeadRight.replaceChildren();
      shelfHeadRight.appendChild(importBtn);
      if (skills.length) {
        if (!shelfBatch) {
          const bm = button('批量管理', 'ghost');
          bm.classList.add('sm');
          bm.addEventListener('click', () => {
            shelfBatch = true;
            shelfSelected.clear();
            renderShelf();
          });
          shelfHeadRight.appendChild(bm);
        } else {
          const allSel = list.length > 0 && list.every((s) => shelfSelected.has(s.name));
          const selAll = button(allSel ? '取消全选' : '全选当前', 'ghost');
          selAll.classList.add('sm');
          selAll.disabled = !list.length;
          selAll.addEventListener('click', () => {
            if (allSel) for (const s of list) shelfSelected.delete(s.name);
            else for (const s of list) shelfSelected.add(s.name);
            renderShelf();
          });
          const delSel = button(`删除所选（${shelfSelected.size}）`, 'ghost');
          delSel.classList.add('sm');
          delSel.disabled = shelfSelected.size === 0;
          delSel.addEventListener('click', () => void removeSkills([...shelfSelected]));
          const pushSel = button(`批量推送…（${shelfSelected.size}）`, 'ghost');
          pushSel.classList.add('sm');
          pushSel.disabled = shelfSelected.size === 0 || ends.length === 0;
          if (!ends.length) pushSel.title = '还没有 agent 软件接入代理';
          pushSel.addEventListener('click', () => {
            const chosen = skills.filter((s) => shelfSelected.has(s.name));
            void pickEndForSkills(chosen, ends);
          });
          const expSel = button(`导出所选（${shelfSelected.size}）`, 'ghost');
          expSel.classList.add('sm');
          expSel.disabled = shelfSelected.size === 0;
          expSel.addEventListener('click', async () => {
            const names = [...shelfSelected];
            if (!names.length) return;
            setLoading(expSel, '准备导出…');
            const r = await exportShelfFiles({ path: '/v1/admin/skills/export', body: { names } });
            setLoading(expSel, null);
            if (r?.canceled) return;
            if (!r?.ok) {
              toast(r?.error || '导出失败', { error: true });
              return;
            }
            const failed = r.failed || [];
            toast(
              failed.length
                ? `已导出 ${r.count ?? names.length} 个文件到 ${r.folder || '所选文件夹'}，${failed.length} 个失败：${failed[0].error || ''}`
                : `已导出 ${r.count ?? names.length} 个技能 zip 到：${r.folder || '所选文件夹'}`,
              failed.length ? { error: true } : undefined,
            );
          });
          const exit = button('退出批量', 'ghost');
          exit.classList.add('sm');
          exit.addEventListener('click', () => {
            shelfBatch = false;
            shelfSelected.clear();
            renderShelf();
          });
          shelfHeadRight.append(selAll, pushSel, expSel, delSel, exit);
        }
      }
      if (opts?.embedded) shelfHeadRight.appendChild(refreshBtn);
      shelfList.classList.toggle('skill-grid', shelfView === 'card');
      shelfList.replaceChildren();
      if (!skills.length) {
        shelfList.classList.remove('skill-grid');
        const box = emptyState('书架还是空的');
        const row = el('div', { class: 'row', style: 'justify-content:center;gap:8px;margin-top:10px' });
        row.appendChild(button('去迁移页挑技能', 'ghost', () => gotoPage('migrate')));
        row.appendChild(button('导入 ZIP 技能', 'primary', () => fileInput.click()));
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
      shelfSort = 'added-desc';
      searchInput.value = '';
      sortSel.value = 'added-desc';
      renderShelf();
    });
    renderShelf();
    body.appendChild(shelfCard);
  };

  await load(true);
}
