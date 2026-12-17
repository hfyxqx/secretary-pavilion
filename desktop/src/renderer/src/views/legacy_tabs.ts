import { api, el, esc, fmtTime, toast } from '../shared.js';
import { renderTidyPolicyCard } from '../tidyPolicy.js';
import { renderDocNormalizeCard } from './docNormalize.js';
import { renderEmbeddingPanel, renderIndexPanel } from './opsPanels.js';

interface EngineInfo {
  id?: string;
  label?: string;
  ready: boolean;
  error?: string;
  details?: Record<string, any>;
  personaPreview?: string;
}

export interface ScheduleStatus {
  enabled?: boolean;
  running?: string | null;
  times?: { tidy?: string; index?: string; knowledge?: string; dream?: string; health?: string; profile?: string };
  eventsMinutes?: number;
  catchUp?: boolean;
  db?: { ready?: boolean; reason?: string; file?: string };
  index?: { sources?: number; chunks?: number; lastRun?: any };
  lastRuns?: Record<string, any>;
}

function loading(): HTMLElement {
  return el('div', { class: 'muted', style: 'padding:16px 4px' }, '加载中…');
}

export async function renderKbTab(body: HTMLElement): Promise<void> {
  body.replaceChildren();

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
  browse.appendChild(el('h3', { style: 'margin-top:0' }, '按层浏览（data/wiki · 可用独立 Obsidian 打开）'));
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

interface MigrationItem {
  id: string;
  group: 'comes' | 'changed' | 'skills' | 'stays';
  what: string;
  from?: string;
  to?: string;
  why: string;
  files: string[];
  rules: string[];
  skill?: { name?: string; agentOnly?: boolean; agentOnlyReason?: string };
}

interface MigrationPlan {
  source: { app: string; label?: string; root: string; agent: string };
  items: MigrationItem[];
  budget: Array<{ file: string; chars: number; tokens: number; limit: number; over: number }>;
  truncated: Array<{ what: string; why: string }>;
}

const GROUP_LABELS: Record<string, string> = {
  comes: '原样搬',
  changed: '改一下再搬',
  skills: '技能 → skill 书架',
  stays: '留下（不搬）',
};

export async function renderMigrateTab(body: HTMLElement): Promise<void> {
  body.replaceChildren();
  const scanCard = el('div', { class: 'card' });
  scanCard.appendChild(el('h3', { style: 'margin-top:0' }, '从别的助手迁移'));
  scanCard.appendChild(
    el(
      'div',
      { class: 'muted', style: 'font-size:12px;line-height:1.7' },
      '先扫描本机的 OpenClaw 数据（或手动填一个旧数据目录），生成搬家清单；清单里每条都有一句理由，勾选后才会落盘。启用的技能会整份放进「Skill 书架」，之后可以在那里传送给接入的 agent 软件；标「agent 专用」的依赖原软件，默认不勾选。搬前自动备份，回滚可用命令行 --rollback。',
    ),
  );
  const srcRow = el('div', { class: 'row', style: 'margin-top:10px' });
  const scanBtn = el('button', { class: 'btn ghost' }, '扫描来源');
  const manualInput = el('input', { placeholder: '或手动填旧数据目录（含 人格/ 的导出目录）', style: 'flex:1;min-width:280px' });
  srcRow.appendChild(scanBtn);
  srcRow.appendChild(manualInput);
  scanCard.appendChild(srcRow);
  const srcList = el('div', { style: 'margin-top:10px' });
  scanCard.appendChild(srcList);
  body.appendChild(scanCard);

  let selected: { app: string; root: string; agent: string } | null = null;

  const paintSources = (sources: any[]): void => {
    srcList.replaceChildren();
    if (!sources.length) {
      srcList.appendChild(el('div', { class: 'empty' }, '没扫到已知来源。可手动填目录后直接生成计划。'));
      return;
    }
    for (const s of sources) {
      for (const a of s.agents || []) {
        const item = el('div', { class: 'list-item' });
        item.appendChild(el('div', {}, `${esc(s.label || s.app)} · ${esc(a.name)} <span class="muted" style="font-size:12px">agent: ${esc(a.id)}</span>`));
        item.appendChild(el('div', { class: 'muted mono', style: 'font-size:11.5px;margin-top:4px' }, esc(a.folder)));
        item.addEventListener('click', () => {
          for (const other of srcList.querySelectorAll('.list-item')) other.classList.remove('active');
          item.classList.add('active');
          selected = { app: s.app, root: a.folder, agent: a.id };
        });
        srcList.appendChild(item);
      }
    }
  };

  scanBtn.addEventListener('click', async () => {
    scanBtn.setAttribute('disabled', 'disabled');
    scanBtn.textContent = '扫描中…';
    const r = await api('/v1/admin/migration/sources');
    scanBtn.removeAttribute('disabled');
    scanBtn.textContent = '扫描来源';
    if (!r.ok) {
      toast(r.error || '扫描失败', true);
      return;
    }
    paintSources(r.data?.sources || []);
  });

  const planCard = el('div', { class: 'card', style: 'margin-top:14px' });
  planCard.appendChild(el('h3', { style: 'margin-top:0' }, '搬家清单'));
  const planBody = el('div');
  planCard.appendChild(planBody);
  body.appendChild(planCard);

  const genBtn = el('button', { class: 'btn' }, '生成计划');
  srcRow.appendChild(genBtn);
  genBtn.addEventListener('click', async () => {
    const manual = manualInput.value.trim();
    const target: { app: string; root: string; agent: string } | null = manual ? { app: '', root: manual, agent: '' } : selected;
    if (!target) {
      toast('先扫描并选中一个来源，或手动填目录', true);
      return;
    }
    genBtn.setAttribute('disabled', 'disabled');
    genBtn.textContent = '生成中…';
    const r = await api('/v1/admin/migration/plan', 'POST', { app: target.app, root: target.root, agent: target.agent || undefined }, { timeoutMs: 90000 });
    genBtn.removeAttribute('disabled');
    genBtn.textContent = '生成计划';
    if (!r.ok) {
      toast(r.error || '生成失败', true);
      return;
    }
    renderPlan(r.data.planId, r.data.plan as MigrationPlan);
  });

  const renderPlan = (planId: string, plan: MigrationPlan): void => {
    planBody.replaceChildren();
    planBody.appendChild(el('div', { class: 'muted', style: 'font-size:12px' }, `来源：${esc(plan.source.root)}（${esc(plan.source.label || plan.source.app)} · ${esc(plan.source.agent)}）`));
    const checks = new Map<string, boolean>();
    for (const group of ['comes', 'changed', 'skills', 'stays'] as const) {
      const items = plan.items.filter((i) => i.group === group);
      if (!items.length) continue;
      planBody.appendChild(el('h3', { style: 'margin:14px 0 6px' }, `${GROUP_LABELS[group]}（${items.length}）`));
      for (const it of items) {
        const row = el('div', { class: 'list-item', style: 'cursor:default' });
        const head = el('div', { class: 'row' });
        const agentOnly = group === 'skills' && Boolean(it.skill?.agentOnly);
        const defaultOn = group !== 'stays' && !agentOnly;
        const check = el('input', { type: 'checkbox', style: 'margin-right:8px' });
        check.checked = defaultOn;
        checks.set(it.id, defaultOn);
        check.addEventListener('change', () => checks.set(it.id, check.checked));
        head.appendChild(check);
        head.appendChild(el('div', {}, esc(it.what)));
        if (agentOnly) head.appendChild(el('span', { class: 'tag warn' }, 'agent 专用'));
        if (it.to && it.to !== '—') head.appendChild(el('span', { class: 'tag' }, esc(it.to)));
        row.appendChild(head);
        row.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, esc(it.why)));
        if (agentOnly) {
          row.appendChild(
            el(
              'div',
              { class: 'muted', style: 'font-size:11.5px;color:var(--warn);margin-top:3px' },
              esc(`默认未勾选：${it.skill?.agentOnlyReason || '依赖原 agent 软件'}（确需保留可手动勾上）`),
            ),
          );
        }
        if (it.rules.length) row.appendChild(el('div', { class: 'muted mono', style: 'font-size:11px;margin-top:2px' }, it.rules.map((x) => esc(x)).join(' · ')));
        planBody.appendChild(row);
      }
    }
    if (plan.budget.length) {
      planBody.appendChild(el('h3', { style: 'margin:14px 0 6px' }, '注入预算'));
      for (const b of plan.budget) {
        planBody.appendChild(el('div', { class: 'muted mono', style: 'font-size:11.5px' }, `${esc(b.file)}: ${b.chars} 字符 / ${b.tokens} tokens（上限 ${b.limit}，超 ${b.over}）`));
      }
    }
    if (plan.truncated.length) {
      planBody.appendChild(el('h3', { style: 'margin:14px 0 6px' }, `超出 40 条被合并（${plan.truncated.length}）`));
      for (const t of plan.truncated) planBody.appendChild(el('div', { class: 'muted', style: 'font-size:12px' }, `${esc(t.what)} — ${esc(t.why)}`));
    }

    const applyRow = el('div', { class: 'row', style: 'margin-top:14px' });
    const allBtn = el('button', { class: 'btn' }, '全部导入（含专用）');
    const pickBtn = el('button', { class: 'btn ghost' }, '按勾选导入');
    applyRow.appendChild(allBtn);
    applyRow.appendChild(pickBtn);
    planBody.appendChild(applyRow);
    const resultBox = el('div', { style: 'margin-top:12px' });
    planBody.appendChild(resultBox);

    const doApply = async (ids: string[] | 'all', btn: HTMLButtonElement): Promise<void> => {
      btn.setAttribute('disabled', 'disabled');
      const r = await api('/v1/admin/migration/apply', 'POST', { planId, ids }, { timeoutMs: 300000 });
      btn.removeAttribute('disabled');
      resultBox.replaceChildren();
      if (!r.ok) {
        resultBox.appendChild(el('div', { class: 'status-box err' }, esc(r.error || '导入失败')));
        return;
      }
      const d = r.data || {};
      const applied: any[] = d.applied || [];
      const skillCount = applied.filter((a) => a?.kind === 'skill').length;
      const fileCount = applied.length - skillCount;
      resultBox.appendChild(
        el(
          'div',
          { class: 'status-box ok' },
          `已写入 ${fileCount} 个文件${skillCount ? ` · ${skillCount} 个技能` : ''} · 跳过 ${d.skipped?.length ?? 0} · 冲突 ${d.conflicts?.length ?? 0} · 仅参考 ${d.reference?.length ?? 0}`,
        ),
      );
      if (skillCount) {
        const goShelf = el('button', { class: 'btn ghost', style: 'margin-top:8px' }, '去 Skill 书架看看');
        goShelf.addEventListener('click', () => {
          window.dispatchEvent(new CustomEvent('secretary-pavilion:navigate', { detail: { page: 'skills' } }));
        });
        resultBox.appendChild(goShelf);
      }
      resultBox.appendChild(el('div', { class: 'muted mono', style: 'font-size:11.5px;margin-top:6px' }, `回滚：node scripts/import-consciousness.js --rollback ${planId}`));
    };

    allBtn.addEventListener('click', () => void doApply('all', allBtn));
    pickBtn.addEventListener('click', () => {
      const ids = [...checks.entries()].filter(([, on]) => on).map(([id]) => id);
      if (!ids.length) {
        toast('一条都没勾', true);
        return;
      }
      void doApply(ids, pickBtn);
    });
  };
}

export function renderControlTab(body: HTMLElement, sched: ScheduleStatus, onSaved: () => void): void {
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
    const schedule = (data.data?.maintenance?.schedule || sched || {}) as ScheduleStatus;

    const statusCard = el('div', { class: 'card' });
    statusCard.appendChild(el('h3', { style: 'margin-top:0' }, '同步回路'));
    const times = schedule.times || {};
    statusCard.appendChild(
      el(
        'div',
        { class: 'muted', style: 'font-size:12px;line-height:1.8' },
        `夜间任务：会话整理 ${esc(times.tidy || '-')} → 知识库维护 ${esc(times.knowledge || times.index || '-')} → 梦境 ${esc(times.dream || '-')}；健康巡检 ${esc(times.health || '-')}；画像回顾 ${esc(times.profile || '-')}；事件消费每 ${schedule.eventsMinutes || 15} 分钟。SQLite ${schedule.db?.ready ? '正常' : '不可用'}；索引 ${schedule.index?.chunks ?? 0} 块。`,
      ),
    );
    const runs = schedule.lastRuns || {};
    for (const task of ['events', 'tidy', 'knowledge', 'dream', 'health', 'profile', 'backup'] as const) {
      const rec = runs[task];
      statusCard.appendChild(
        el('div', { class: 'muted mono', style: 'font-size:11.5px;margin-top:4px' }, `${task}: ${rec ? `${rec.date} ${rec.startedHM}` : '尚未运行'}`),
      );
    }
    const actionRow = el('div', { class: 'row', style: 'margin-top:12px' });
    const mk = (label: string, task: string) => {
      const btn = el('button', { class: 'btn ghost' }, label);
      btn.addEventListener('click', async () => {
        btn.setAttribute('disabled', 'disabled');
        const old = btn.textContent;
        btn.textContent = '执行中…';
        const r = await api('/v1/admin/consciousness/maintenance', 'POST', { task });
        btn.removeAttribute('disabled');
        btn.textContent = old;
        toast(r.ok ? `${label}完成` : r.error || '执行失败', !r.ok);
        if (r.ok) onSaved();
      });
      return btn;
    };
    actionRow.appendChild(mk('会话整理', 'tidy'));
    actionRow.appendChild(mk('知识库维护', 'knowledge'));
    actionRow.appendChild(mk('梦境整理', 'dream'));
    actionRow.appendChild(mk('健康巡检', 'health'));
    actionRow.appendChild(mk('画像回顾', 'profile'));
    actionRow.appendChild(mk('事件消费', 'events'));
    actionRow.appendChild(mk('立即备份', 'backup'));
    statusCard.appendChild(actionRow);
    body.appendChild(statusCard);
    body.appendChild(renderIndexPanel(cons, schedule, onSaved));
    body.appendChild(renderEmbeddingPanel(cons, onSaved));
    body.appendChild(renderDocNormalizeCard(onSaved));

    const tidyCard = renderTidyPolicyCard(cons.tidy || {});
    const tidySaveRow = el('div', { class: 'row', style: 'margin-top:12px' });
    const tidySave = el('button', { class: 'btn' }, '保存会话整理策略');
    tidySaveRow.appendChild(tidySave);
    tidyCard.root.appendChild(tidySaveRow);
    tidySave.addEventListener('click', async () => {
      tidySave.setAttribute('disabled', 'disabled');
      tidySave.textContent = '保存中…';
      const r = await api('/v1/admin/config', 'PUT', { consciousness: { tidy: tidyCard.get() } });
      tidySave.removeAttribute('disabled');
      tidySave.textContent = '保存会话整理策略';
      toast(r.ok ? '会话整理策略已保存' : r.error || '保存失败', !r.ok);
      if (r.ok) onSaved();
    });
    body.appendChild(tidyCard.root);

    // 健康巡检（最新报告 / 历史日期）
    const healthCard = el('div', { class: 'card' });
    const healthHead = el('div', { class: 'row', style: 'align-items:center;gap:10px' });
    healthHead.appendChild(el('h3', { style: 'margin:0' }, '健康巡检报告'));
    const dateSel = el('select');
    dateSel.style.marginLeft = 'auto';
    dateSel.style.display = 'none';
    healthHead.appendChild(dateSel);
    healthCard.appendChild(healthHead);
    const healthBody = el('div');
    healthCard.appendChild(healthBody);
    let currentHealthDate = '';
    const loadHealth = async (date?: string): Promise<void> => {
      const target = date || currentHealthDate || '';
      const q = target ? `?date=${encodeURIComponent(target)}` : '';
      const r = await api(`/v1/admin/consciousness/health${q}`);
      healthBody.replaceChildren();
      if (!r.ok) {
        healthBody.appendChild(el('div', { class: 'status-box err' }, esc(r.error || '读取健康报告失败')));
        return;
      }
      const dates: string[] = Array.isArray(r.data?.dates) ? r.data.dates : [];
      const selectedDate = String(r.data?.date || r.data?.latest || '').replace(/\.md$/, '');
      if (dates.length) {
        dateSel.style.display = '';
        dateSel.replaceChildren();
        for (const d of dates.slice().reverse()) {
          const opt = el('option', { value: d }, d === (r.data?.latest || '').replace(/\.md$/, '') ? `${d}（最新）` : d);
          if (d === selectedDate) opt.setAttribute('selected', 'selected');
          dateSel.appendChild(opt);
        }
        dateSel.value = selectedDate;
      } else {
        dateSel.style.display = 'none';
      }
      if (r.data?.content) {
        const pre = el('div', { class: 'pre', style: 'max-height:260px;white-space:pre-wrap;font-size:11.5px;margin-top:8px' });
        pre.textContent = r.data.content;
        healthBody.appendChild(pre);
      } else {
        healthBody.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:8px' }, '还没有健康报告，点「健康巡检」生成。'));
      }
    };
    dateSel.addEventListener('change', () => {
      currentHealthDate = dateSel.value;
      void loadHealth(currentHealthDate);
    });
    void loadHealth();
    body.appendChild(healthCard);

    // 归档（可恢复）
    const archiveCard = el('div', { class: 'card' });
    archiveCard.appendChild(el('h3', { style: 'margin-top:0' }, '会话归档'));
    const archiveBody = el('div');
    archiveCard.appendChild(archiveBody);
    const loadArchives = async (): Promise<void> => {
      archiveBody.replaceChildren(el('div', { class: 'muted' }, '加载中…'));
      const r = await api('/v1/admin/consciousness/archives?limit=30');
      archiveBody.replaceChildren();
      const items: any[] = r.data?.items || [];
      if (!items.length) {
        archiveBody.appendChild(el('div', { class: 'muted', style: 'font-size:12px' }, '还没有归档。'));
        return;
      }
      for (const a of items) {
        const row = el('div', { class: 'list-item', style: 'cursor:default' });
        row.appendChild(
          el(
            'div',
            { class: 'row' },
            `<span class="tag">${esc(String(a.reason || 'archived'))}</span><span class="muted" style="font-size:12px">${esc(String(a.sessionId).slice(0, 24))} · ${a.eventCount ?? 0} 条 · ${fmtTime(a.archivedAt)}</span>`,
          ),
        );
        const restoreBtn = el('button', { class: 'btn ghost', style: 'font-size:11.5px;padding:2px 8px;margin-top:4px' }, '恢复');
        restoreBtn.addEventListener('click', async () => {
          restoreBtn.setAttribute('disabled', 'disabled');
          const out = await api('/v1/admin/consciousness/archives/restore', 'POST', { sessionId: a.sessionId });
          toast(out.ok ? '已恢复' : out.error || '恢复失败', !out.ok);
          if (out.ok) {
            await loadArchives();
            onSaved();
          } else {
            restoreBtn.removeAttribute('disabled');
          }
        });
        row.appendChild(restoreBtn);
        archiveBody.appendChild(row);
      }
    };
    void loadArchives();
    body.appendChild(archiveCard);

    const card = el('div', { class: 'card' });
    card.appendChild(el('h3', { style: 'margin-top:0' }, '接入引擎'));
    const descs: Record<string, string> = {
      builtin: '默认自带整套机制：本地人格 + 每日记忆 + 项目档案 + 知识库，SQLite 权威层与 Obsidian 镜像层自动同步。',
      mem0: '人格与知识库仍由本地提供，记忆的写入与检索交给 Mem0 服务（不启用本地整理回路）。',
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
    const mem0Box = el('div');
    mem0Box.appendChild(el('label', {}, 'Mem0 服务地址'));
    const mem0Base = el('input', { placeholder: 'http://127.0.0.1:18888' });
    mem0Base.value = cons.mem0?.baseUrl || '';
    mem0Box.appendChild(mem0Base);
    mem0Box.appendChild(el('label', {}, 'Mem0 密钥（留空沿用已保存的）'));
    const mem0Key = el('input', { type: 'password', placeholder: '粘贴密钥' });
    mem0Box.appendChild(mem0Key);
    card.appendChild(desc);
    card.appendChild(mem0Box);
    const syncDesc = (): void => {
      desc.textContent = descs[select.value] || '';
      mem0Box.style.display = select.value === 'mem0' ? '' : 'none';
    };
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

    testBtn.addEventListener('click', async () => {
      testBtn.setAttribute('disabled', 'disabled');
      testBtn.textContent = '检查中…';
      const r = await api('/v1/admin/consciousness/test', 'POST', {
        provider: select.value,
        baseUrl: mem0Base.value.trim(),
      });
      testBtn.removeAttribute('disabled');
      testBtn.textContent = '检查连接';
      resultBox.replaceChildren();
      if (!r.ok) {
        resultBox.appendChild(el('div', { class: 'status-box err' }, esc(r.error || '检查失败')));
        return;
      }
      const info = (r.data?.info || { ready: false }) as EngineInfo;
      if (!info.ready) {
        resultBox.appendChild(el('div', { class: 'status-box err' }, esc(info.error || '引擎未就绪')));
        return;
      }
      resultBox.appendChild(el('div', { class: 'status-box ok' }, esc(`${info.label || ''}可用`)));
      const d = info.details || {};
      if (typeof d.persona === 'number') {
        resultBox.appendChild(
          el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' }, `人格文档 ${d.persona} 份 · 每日记忆 ${d.daily ?? 0} 篇 · 项目档案 ${d.projects ?? 0} 篇 · 知识库 ${d.kb ?? 0} 篇 · 索引 ${d.indexChunks ?? 0} 块`),
        );
      }
    });

    saveBtn.addEventListener('click', async () => {
      saveBtn.setAttribute('disabled', 'disabled');
      saveBtn.textContent = '保存中…';
      const patch: any = {
        consciousness: {
          provider: select.value,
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
