import { api, el, esc } from '../shared.js';
import {
  badge,
  button,
  card,
  copyField,
  emptyState,
  modal,
  note,
  pageHeader,
  setLoading,
  skeleton,
  statusBox,
  toast,
} from '../ui.js';

interface MigrationItem {
  id: string;
  group: 'comes' | 'changed' | 'skills' | 'stays';
  what: string;
  from?: string;
  to?: string;
  why: string;
  files?: string[];
  rules?: string[];
  skill?: { name?: string; displayName?: string; agentOnly?: boolean; agentOnlyReason?: string };
}

interface MigrationPlan {
  source: { app: string; label?: string; root: string; agent: string };
  items: MigrationItem[];
  budget: Array<{ file: string; chars: number; tokens: number; limit: number; over: number }>;
  truncated: Array<{ what: string; why: string }>;
}

interface SourceAgent {
  id: string;
  name?: string;
  folder: string;
}

interface SourceApp {
  app: string;
  label?: string;
  agents?: SourceAgent[];
}

interface ApplyResult {
  applied?: Array<{ dst?: string; kind?: string; files?: number; bytes?: number; sha256?: string }>;
  skipped?: Array<{ dst?: string; reason?: string }>;
  conflicts?: Array<{ dst?: string; reason?: string }>;
  reference?: Array<{ what?: string; why?: string }>;
  backupDir?: string;
}

const GROUPS: Array<{ key: MigrationItem['group']; label: string; hint: string }> = [
  { key: 'comes', label: '原样搬', hint: '源文件内容原样写入当前意识目录。' },
  { key: 'changed', label: '改一下再搬', hint: '按迁移规则改写路径、称呼或环境后再写入。' },
  { key: 'skills', label: '技能 → Skill 书架', hint: '打包成技能 zip 放进书架，之后可传送给接入的 agent。' },
  { key: 'stays', label: '留下（不搬）', hint: '只列出来说明原因，不会写入任何内容。' },
];

export async function renderMigrate(host: HTMLElement): Promise<void> {
  const root = el('div');
  root.appendChild(pageHeader('迁移', '把别的助手的人格、记忆和技能搬进来'));
  root.appendChild(
    note('三步走：① 扫描来源 → ② 勾选要搬的清单 → ③ 导入并可回滚。导入前会自动备份，源目录只读不改。'),
  );
  const body = el('div');
  root.appendChild(body);
  host.replaceChildren(root);

  let selected: { app: string; root: string; agent: string; label?: string } | null = null;
  let plan: MigrationPlan | null = null;
  let planId = '';
  let checks = new Map<string, boolean>();
  const stepHost = el('div', { class: 'row', style: 'margin:12px 0 4px;gap:8px' });

  const paintSteps = (step: 1 | 2 | 3): void => {
    stepHost.replaceChildren();
    const items: Array<[1 | 2 | 3, string]> = [
      [1, '① 扫描来源'],
      [2, '② 勾选清单'],
      [3, '③ 导入与回滚'],
    ];
    for (const [n, label] of items) {
      const chip = el('span', { class: `tag${n === step ? ' ok' : ''}` }, esc(label));
      stepHost.appendChild(chip);
    }
  };
  body.appendChild(stepHost);
  paintSteps(1);

  // ---------------- ① 扫描来源 ----------------
  const scanCard = card();
  scanCard.appendChild(el('h3', { style: 'margin:0 0 8px;font-size:14px' }, '① 扫描本机来源'));
  scanCard.appendChild(
    note('自动扫描本机安装过的 OpenClaw / Hermes / OpenBot / Orca 等来源；也可以手动填一个旧数据目录（含 人格/ 或资料文件的导出目录）。'),
  );
  const scanRow = el('div', { class: 'row', style: 'margin-top:10px;align-items:flex-end' });
  const scanBtn = button('扫描本机', 'ghost');
  const manualInput = el('input', { placeholder: '或手动填旧数据目录的完整路径', spellcheck: 'false' });
  manualInput.style.flex = '1';
  manualInput.style.minWidth = '260px';
  const genBtn = button('生成搬家清单', 'primary');
  scanRow.append(scanBtn, manualInput, genBtn);
  scanCard.appendChild(scanRow);
  const srcOut = el('div', { style: 'margin-top:10px' });
  scanCard.appendChild(srcOut);
  body.appendChild(scanCard);

  const paintSources = (sources: SourceApp[]): void => {
    srcOut.replaceChildren();
    const flat: Array<{ app: SourceApp; agent: SourceAgent }> = [];
    for (const s of sources) {
      for (const a of s.agents || []) flat.push({ app: s, agent: a });
    }
    if (!flat.length) {
      srcOut.appendChild(
        note('没扫到已知来源。可以手动填目录后再点「生成搬家清单」。', 'warn'),
      );
      return;
    }
    srcOut.appendChild(note(`扫到 ${flat.length} 个来源，点一个选中（再点「生成搬家清单」）：`));
    const list = el('div', { class: 'list', style: 'margin-top:8px' });
    const buttons: HTMLButtonElement[] = [];
    for (const { app, agent } of flat) {
      const item = el('button', {
        type: 'button',
        class: 'list-item',
        style: 'display:block;width:100%;text-align:left;color:inherit;font-size:inherit',
      });
      const head = el('div', { style: 'font-weight:600;font-size:13px' });
      head.textContent = `${app.label || app.app} · ${agent.name || agent.id}`;
      item.appendChild(head);
      item.appendChild(
        el('div', { class: 'muted', style: 'font-size:12px;margin-top:3px' }, `agent: ${esc(agent.id)}`),
      );
      item.appendChild(el('div', { class: 'muted mono', style: 'font-size:11.5px;margin-top:3px;word-break:break-all' }, esc(agent.folder)));
      const isSame = selected && selected.root === agent.folder && selected.agent === agent.id;
      if (isSame) item.classList.add('active');
      item.addEventListener('click', () => {
        selected = { app: app.app, root: agent.folder, agent: agent.id, label: app.label || app.app };
        for (const b of buttons) b.classList.remove('active');
        item.classList.add('active');
        manualInput.value = '';
      });
      buttons.push(item);
      list.appendChild(item);
    }
    srcOut.appendChild(list);
  };

  let scanning = false;
  scanBtn.addEventListener('click', async () => {
    if (scanning) return;
    scanning = true;
    setLoading(scanBtn, '扫描中…');
    srcOut.replaceChildren(skeleton('list', 3));
    const r = await api<{ sources?: SourceApp[] }>('/v1/admin/migration/sources');
    scanning = false;
    setLoading(scanBtn, null);
    if (!r.ok) {
      srcOut.replaceChildren(errorBox(r.error || '扫描失败'));
      return;
    }
    paintSources(Array.isArray(r.data?.sources) ? r.data!.sources! : []);
  });

  let planning = false;
  genBtn.addEventListener('click', async () => {
    if (planning) return;
    const manual = manualInput.value.trim();
    const target = manual ? { app: '', root: manual, agent: '' } : selected;
    if (!target) {
      toast('先点「扫描本机」选一个来源，或手动填目录', { error: true });
      manualInput.focus();
      return;
    }
    planning = true;
    setLoading(genBtn, '正在生成…');
    planCard.style.display = '';
    planOut.replaceChildren(skeleton('detail', 5));
    const r = await api<{ planId?: string; plan?: MigrationPlan; error?: string }>(
      '/v1/admin/migration/plan',
      'POST',
      { app: target.app, root: target.root, agent: target.agent || undefined },
      { timeoutMs: 120000 },
    );
    planning = false;
    setLoading(genBtn, null);
    if (!r.ok || !r.data?.planId || !r.data?.plan) {
      planOut.replaceChildren(errorBox(r.error || '生成清单失败'));
      return;
    }
    planId = r.data.planId;
    plan = r.data.plan;
    paintPlan(planId, plan);
    paintSteps(2);
    planCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  // ---------------- ② 清单 + ③ 导入结果 ----------------
  const planCard = card();
  planCard.style.display = 'none';
  planCard.appendChild(el('h3', { style: 'margin:0 0 8px;font-size:14px' }, '② 勾选要搬的内容'));
  const planOut = el('div');
  planCard.appendChild(planOut);
  const resultHost = el('div');
  const resultCard = card();
  resultCard.style.display = 'none';
  resultCard.appendChild(el('h3', { style: 'margin:0 0 8px;font-size:14px' }, '③ 导入结果与回滚'));
  resultCard.appendChild(resultHost);
  body.append(planCard, resultCard);

  function errorBox(text: string): HTMLElement {
    return statusBox('err', text);
  }

  function paintPlan(id: string, p: MigrationPlan): void {
    planOut.replaceChildren();
    resultCard.style.display = 'none';
    resultHost.replaceChildren();
    checks = new Map<string, boolean>();

    const srcLine = el('div', { class: 'note mono', style: 'word-break:break-all' });
    srcLine.textContent = `来源：${p.source.root}（${p.source.label || p.source.app} · ${p.source.agent}） · 计划 ${id}`;
    planOut.appendChild(srcLine);

    const defaultPick = (it: MigrationItem): boolean => it.group !== 'stays' && !(it.group === 'skills' && it.skill?.agentOnly);
    for (const it of p.items) if (it.group !== 'stays') checks.set(it.id, defaultPick(it));

    const actionsTop = el('div', { class: 'row', style: 'margin-top:10px;gap:8px' });
    const countText = el('span', { class: 'muted', style: 'font-size:12px' });
    const refreshCount = (): void => {
      let n = 0;
      const files = new Set<string>();
      for (const it of p.items) {
        if (it.group === 'stays' || !checks.get(it.id)) continue;
        n += 1;
        for (const f of it.files || []) files.add(f);
      }
      countText.textContent = `已勾选 ${n} 条 · 涉及 ${files.size} 个文件`;
      const pickBtnEl = actionsBottom.querySelector<HTMLButtonElement>('button[data-pick]');
      if (pickBtnEl) {
        pickBtnEl.textContent = `按勾选导入（${n} 条）`;
        pickBtnEl.disabled = n === 0;
      }
    };
    const setAll = (on: boolean): void => {
      for (const it of p.items) {
        if (it.group !== 'stays') checks.set(it.id, on);
      }
      for (const box of Array.from(planOut.querySelectorAll<HTMLInputElement>('input[data-id]'))) {
        box.checked = on;
      }
      refreshCount();
    };
    actionsTop.appendChild(button('全选', 'ghost', () => setAll(true)));
    actionsTop.appendChild(button('清空', 'ghost', () => setAll(false)));
    actionsTop.appendChild(
      button('恢复默认勾选', 'ghost', () => {
        for (const it of p.items) if (it.group !== 'stays') checks.set(it.id, defaultPick(it));
        for (const box of Array.from(planOut.querySelectorAll<HTMLInputElement>('input[data-id]'))) {
          const found = p.items.find((x) => x.id === box.dataset.id);
          box.checked = found ? defaultPick(found) : false;
        }
        refreshCount();
      }),
    );
    actionsTop.appendChild(countText);
    planOut.appendChild(actionsTop);

    for (const g of GROUPS) {
      const items = p.items.filter((i) => i.group === g.key);
      if (!items.length) continue;
      const gHead = el('div', { class: 'row', style: 'align-items:center;gap:8px;margin:16px 0 4px' });
      gHead.appendChild(el('div', { style: 'font-weight:600;font-size:13px' }, `${g.label}（${items.length}）`));
      gHead.appendChild(el('span', { class: 'muted', style: 'font-size:12px' }, g.hint));
      planOut.appendChild(gHead);
      const list = el('div', { class: 'list' });
      for (const it of items) {
        const row = el('div', { class: 'list-item', style: 'cursor:default' });
        const head = el('div', { class: 'row', style: 'align-items:center;gap:6px;flex-wrap:wrap' });
        if (g.key !== 'stays') {
          const box = el('input', { type: 'checkbox' });
          box.dataset.id = it.id;
          box.checked = Boolean(checks.get(it.id));
          box.addEventListener('change', () => {
            checks.set(it.id, box.checked);
            refreshCount();
          });
          head.appendChild(box);
        }
        head.appendChild(el('span', { style: 'font-weight:600;font-size:13px' }, esc(it.what)));
        if (g.key === 'skills' && it.skill?.agentOnly) head.appendChild(badge('agent 专用', 'warn'));
        if (it.to && it.to !== '—') head.appendChild(badge(it.to));
        row.appendChild(head);
        if (it.why) {
          row.appendChild(el('div', { class: 'muted', style: 'font-size:12px;line-height:1.6;margin-top:4px' }, esc(it.why)));
        }
        if (g.key === 'skills' && it.skill?.agentOnly) {
          row.appendChild(
            el(
              'div',
              { class: 'note warn', style: 'margin-top:3px' },
              esc(`默认不勾：${it.skill.agentOnlyReason || '依赖原 agent 软件运行，搬过来不一定能用'}（确需保留可手动勾上）。`),
            ),
          );
        }
        if (it.from || (it.files && it.files.length)) {
          const details = el('details', { style: 'margin-top:6px' });
          details.appendChild(el('summary', { style: 'cursor:pointer;color:var(--muted);font-size:12px' }, '文件与去向'));
          const body = el('div', { class: 'muted mono', style: 'font-size:11.5px;margin-top:4px;line-height:1.7;word-break:break-all' });
          const lines: string[] = [];
          if (it.from) lines.push(`从：${it.from}`);
          if (it.to && it.to !== '—') lines.push(`到：${it.to}`);
          for (const f of it.files || []) lines.push(f);
          body.textContent = lines.join('\n');
          details.appendChild(body);
          if (Array.isArray(it.rules) && it.rules.length) {
            details.appendChild(el('div', { class: 'muted mono', style: 'font-size:11px;margin-top:3px' }, esc(`规则：${it.rules.join(' · ')}`)));
          }
          row.appendChild(details);
        }
        list.appendChild(row);
      }
      planOut.appendChild(list);
    }

    if (Array.isArray(p.budget) && p.budget.length) {
      planOut.appendChild(el('h3', { style: 'margin:16px 0 6px;font-size:13px' }, '注入预算'));
      for (const b of p.budget) {
        planOut.appendChild(
          el('div', { class: 'muted mono', style: 'font-size:11.5px' }, `${esc(b.file)}: ${b.chars} 字符 / ${b.tokens} tokens（上限 ${b.limit}，超 ${b.over}）`),
        );
      }
    }
    if (Array.isArray(p.truncated) && p.truncated.length) {
      planOut.appendChild(el('h3', { style: 'margin:16px 0 6px;font-size:13px' }, `超出 40 条被合并（${p.truncated.length}）`));
      for (const t of p.truncated) {
        planOut.appendChild(el('div', { class: 'muted', style: 'font-size:12px' }, `${esc(t.what)} — ${esc(t.why)}`));
      }
    }

    const actionsBottom = el('div', { class: 'row', style: 'margin-top:16px;gap:8px;align-items:center' });
    const pickBtn = button('按勾选导入', 'primary');
    pickBtn.dataset.pick = '1';
    const allBtn = button('全部导入（含专用）', 'ghost');
    actionsBottom.append(allBtn, pickBtn);
    planOut.appendChild(actionsBottom);
    planOut.appendChild(
      note('导入前会把要覆盖/写入的文件备份到迁移备份目录；导入后可在下方看到逐项结果与回滚命令。'),
    );

    const doApply = async (ids: string[] | 'all', btn: HTMLButtonElement): Promise<void> => {
      setLoading(btn, '正在导入…');
      pickBtn.disabled = true;
      allBtn.disabled = true;
      try {
        const r = await api<ApplyResult & { ok?: boolean; error?: string }>(
          '/v1/admin/migration/apply',
          'POST',
          { planId: id, ids },
          { timeoutMs: 300000 },
        );
        resultCard.style.display = '';
        paintApplyResult(id, r.ok ? r.data || {} : null, r.ok ? '' : r.error || '导入失败');
        resultCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch (e) {
        resultCard.style.display = '';
        paintApplyResult(id, null, e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(btn, null);
        allBtn.disabled = false;
        refreshCount();
      }
    };

    pickBtn.addEventListener('click', () => {
      const ids = [...checks.entries()].filter(([, on]) => on).map(([k]) => k);
      if (!ids.length) {
        toast('一条都没勾', { error: true });
        return;
      }
      void doApply(ids, pickBtn);
    });
    allBtn.addEventListener('click', async () => {
      const ok = await modal({
        title: '全部导入？',
        body: '会把清单里所有「原样搬 / 改一下再搬 / 技能」都导入，包括标了「agent 专用」的技能。冲突文件不会覆盖，导入前仍会先备份。',
        confirmLabel: '全部导入',
        cancelLabel: '取消',
        danger: true,
      });
      if (!ok) return;
      void doApply('all', allBtn);
    });
    refreshCount();
  }

  function paintApplyResult(id: string, d: ApplyResult | null, err: string): void {
    resultHost.replaceChildren();
    if (!d) {
      resultHost.appendChild(errorBox(err || '导入失败'));
      return;
    }
    const applied = Array.isArray(d.applied) ? d.applied : [];
    const skipped = Array.isArray(d.skipped) ? d.skipped : [];
    const conflicts = Array.isArray(d.conflicts) ? d.conflicts : [];
    const reference = Array.isArray(d.reference) ? d.reference : [];
    const skillCount = applied.filter((a) => a.kind === 'skill').length;
    const fileCount = applied.length - skillCount;

    resultHost.appendChild(
      statusBox(
        conflicts.length || skipped.length ? 'waiting' : 'ok',
        `已写入 ${fileCount} 个文件${skillCount ? ` · ${skillCount} 个技能` : ''} · 跳过 ${skipped.length} · 冲突 ${conflicts.length} · 仅参考 ${reference.length}`,
      ),
    );
    if (skillCount) {
      const goShelf = button('去 Skill 书架看看', 'ghost', () => {
        window.dispatchEvent(new CustomEvent('secretary-pavilion:navigate', { detail: { page: 'shelves', shelf: 'skills' } }));
      });
      goShelf.style.marginTop = '10px';
      resultHost.appendChild(goShelf);
    }

    const section = (title: string, rows: Array<[string, string]>): void => {
      if (!rows.length) return;
      resultHost.appendChild(el('h3', { style: 'margin:14px 0 6px;font-size:13px' }, `${title}（${rows.length}）`));
      const list = el('div', { class: 'list' });
      for (const [main, extra] of rows) {
        const row = el('div', { class: 'list-item', style: 'cursor:default' });
        row.appendChild(el('div', { class: 'mono', style: 'font-size:12px;word-break:break-all;color:var(--text-2)' }, esc(main)));
        if (extra) row.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:3px' }, esc(extra)));
        list.appendChild(row);
      }
      resultHost.appendChild(list);
    };

    section(
      '已写入',
      applied.map((a) => [
        String(a.dst || '—'),
        a.kind === 'skill' ? `技能包 · ${a.files ?? 0} 个文件` : `sha256 ${String(a.sha256 || '').slice(0, 16)}`,
      ]),
    );
    section('跳过', skipped.map((s) => [String(s.dst || '—'), String(s.reason || '')]));
    section('冲突（未覆盖）', conflicts.map((s) => [String(s.dst || '—'), String(s.reason || '')]));
    section('仅作参考（未写入）', reference.map((s) => [String(s.what || '—'), String(s.why || '')]));
    if (!applied.length && !skipped.length && !conflicts.length && !reference.length) {
      resultHost.appendChild(emptyState('这一轮没有可导入的条目。'));
    }

    if (d.backupDir) {
      resultHost.appendChild(note(`备份位置：${d.backupDir}`, 'muted'));
    }
    const cmd = `node scripts/import-consciousness.js --rollback ${id}`;
    resultHost.appendChild(copyField('回滚命令', cmd, '在仓库根目录执行；会按备份恢复并移除这次写入的文件。'));
    paintSteps(3);
  }
}
