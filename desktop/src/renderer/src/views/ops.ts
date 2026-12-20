import { api, el, esc, fmtTime } from '../shared.js';
import { errorState } from '../errors.js';
import {
  advanced,
  button,
  card,
  emptyState,
  field,
  note,
  pageHeader,
  pill,
  setLoading,
  skeleton,
  statusBox,
  toast,
} from '../ui.js';
import { renderTidyPolicyCard } from '../tidyPolicy.js';
import { renderDocNormalizeCard } from './docNormalize.js';
import { renderEmbeddingPanel, renderIndexPanel } from './opsPanels.js';
import { TASKS, healthChecks, parseRunResult, runSummary, runWhen, taskMeta } from '../tasks.js';

interface SchedStatus {
  enabled?: boolean;
  running?: string | null;
  times?: Record<string, string>;
  eventsMinutes?: number;
  catchUp?: boolean;
  db?: { ready?: boolean; file?: string; reason?: string };
  index?: { sources?: number; chunks?: number; lastRun?: any; backend?: string };
  lastRuns?: Record<string, any>;
}

interface ConsData {
  provider?: string;
  engineLabel?: string;
  config?: any;
  engines?: Array<{ id?: string; label?: string }>;
}

interface EngineInfo {
  ready?: boolean;
  label?: string;
  error?: string;
  details?: Record<string, any>;
}

function whenText(key: string, sched: SchedStatus, cons: any): string {
  const times = sched.times || {};
  if (key === 'events') return `每 ${Number(sched.eventsMinutes) || 15} 分钟`;
  if (key === 'tidy') return times.tidy ? `每天 ${times.tidy}` : '每天 23:00';
  if (key === 'knowledge') return times.knowledge || times.index ? `每天 ${times.knowledge || times.index}` : '每天 23:15';
  if (key === 'dream') return times.dream ? `每天 ${times.dream}` : '每天 23:30';
  if (key === 'health') return times.health ? `每天 ${times.health}` : '每天 08:30';
  if (key === 'profile') {
    const raw = times.profile || 'Sun 22:00';
    const m = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+(\d{1,2}:\d{2})$/.exec(raw);
    if (m) {
      const names: Record<string, string> = { Sun: '日', Mon: '一', Tue: '二', Wed: '三', Thu: '四', Fri: '五', Sat: '六' };
      return `每周${names[m[1]]} ${m[2]}`;
    }
    return `每周 ${raw}`;
  }
  const everyDays = Number(cons?.backup?.everyDays) || 3;
  return `每 ${everyDays} 天`;
}

function resultTone(rec: unknown): 'muted' | 'err' {
  const res = parseRunResult(rec);
  if (!res) return 'muted';
  if (res.ok === false || res.error) return 'err';
  if (Array.isArray(res.checks) && res.checks.some((c: any) => c && c.ok === false)) return 'err';
  return 'muted';
}

export async function renderOps(host: HTMLElement): Promise<void> {
  const root = el('div');
  const refreshBtn = button('刷新', 'ghost');
  root.appendChild(pageHeader('夜间回路与健康', '昨晚跑了什么、跑得怎么样、现在手动跑一次', [refreshBtn]));
  const body = el('div');
  root.appendChild(body);
  host.replaceChildren(root);

  refreshBtn.addEventListener('click', () => void load(false));

  async function load(showSkeleton: boolean): Promise<void> {
    if (showSkeleton) body.replaceChildren(skeleton('detail', 6));
    else setLoading(refreshBtn, '刷新中…');
    const [consRes, stRes] = await Promise.all([
      api<ConsData>('/v1/admin/consciousness'),
      api<SchedStatus>('/v1/admin/consciousness/status'),
    ]);
    if (!showSkeleton) setLoading(refreshBtn, null);
    if (!root.isConnected) return;
    if (!stRes.ok && !consRes.ok) {
      body.replaceChildren(errorState(stRes, () => void load(true)));
      return;
    }
    const cons = (consRes.ok ? consRes.data : null) || {};
    const sched = (stRes.ok && stRes.data ? stRes.data : (cons as any).maintenance?.schedule || {}) as SchedStatus;
    paint(cons, sched);
  }

  function paint(cons: ConsData, sched: SchedStatus): void {
    const consCfg = cons.config || {};
    const taskButtons: HTMLButtonElement[] = [];
    let busy = false;
    const tasksHost = el('div');
    const taskOut = el('div', { style: 'margin-top:10px' });

    const runOne = async (task: string, btn: HTMLButtonElement): Promise<void> => {
      if (busy) return;
      busy = true;
      const meta = taskMeta(task);
      for (const b of taskButtons) b.disabled = true;
      setLoading(btn, '执行中…');
      taskOut.replaceChildren(statusBox('waiting', `正在执行「${meta.label}」… 期间请不要关闭管理端。`));
      try {
        const r = await api<{ ok?: boolean; result?: unknown; error?: string }>(
          '/v1/admin/consciousness/maintenance',
          'POST',
          { task },
          { timeoutMs: 600000 },
        );
        if (!r.ok) {
          const msg = r.error || `${meta.label}没跑成`;
          toast(msg, { error: true });
          taskOut.replaceChildren(statusBox('err', msg));
          return;
        }
        const summary = runSummary({ result: r.data?.result });
        toast(summary ? `${meta.label}完成：${summary}` : `${meta.label}完成`);
        await load(false);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        toast(`${meta.label}失败：${msg}`, { error: true });
        taskOut.replaceChildren(statusBox('err', `${meta.label}失败：${msg}`));
      } finally {
        busy = false;
        setLoading(btn, null);
        for (const b of taskButtons) b.disabled = Boolean(sched.running);
      }
    };

    // ---- 一、同步回路 / 7 项任务 ----
    const loopCard = card();
    const loopHead = el('div', { class: 'row', style: 'justify-content:space-between;align-items:center;gap:10px;margin-bottom:8px' });
    loopHead.appendChild(el('h3', { style: 'margin:0;font-size:14px' }, '夜间回路'));
    const runningMeta = sched.running ? taskMeta(String(sched.running)) : null;
    loopHead.appendChild(
      sched.enabled === false
        ? pill('已暂停', 'off')
        : runningMeta
          ? pill(`正在运行 · ${runningMeta.label}`, 'warn')
          : pill('已启用', 'ok'),
    );
    loopCard.appendChild(loopHead);
    loopCard.appendChild(
      note(
        `一共 7 项任务：事件消费、会话整理、知识库维护、梦境整理、健康巡检、画像回顾、备份。${runningMeta ? `「${runningMeta.label}」正在运行，其他任务等它结束再点。` : '同一时刻只跑一项，按钮会互斥。'}`,
      ),
    );
    if (sched.enabled === false) {
      loopCard.appendChild(
        note('夜间自动回路现在是关闭的（配置 consciousness.schedule.enabled=false），到点不会自动跑；下面的「立即…」按钮仍然可以手动执行。', 'warn'),
      );
    }
    if (sched.db && sched.db.ready === false) {
      loopCard.appendChild(statusBox('err', `状态库不可用，夜间任务不会启动${sched.db.reason ? `：${sched.db.reason}` : ''}`));
    }

    // 自动回路开关与时间（写 consciousness.schedule.* 与 backup.everyDays）
    const schedTimes = {
      ...(sched.times || {}),
      ...(consCfg.schedule && typeof consCfg.schedule === 'object' ? consCfg.schedule : {}),
    };
    const schedEditRow = el('label', { style: 'display:flex;align-items:center;gap:6px;font-size:12.5px;margin-top:8px' });
    const schedEnabled = el('input', { type: 'checkbox' });
    schedEnabled.checked = sched.enabled !== false;
    schedEditRow.appendChild(schedEnabled);
    schedEditRow.appendChild(el('span', {}, '启用夜间自动回路（到点自动跑）'));
    loopCard.appendChild(schedEditRow);
    const schedAdv = advanced('调整自动回路时间');
    const schedGrid = el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;margin-top:8px' });
    const timeInputs: Record<string, HTMLInputElement> = {};
    const timeFields: Array<[string, string, string]> = [
      ['tidy', '会话整理', '23:00'],
      ['knowledge', '知识库维护', '23:15'],
      ['dream', '梦境整理', '23:30'],
      ['health', '健康巡检', '08:30'],
      ['profile', '画像回顾（周几 HH:MM）', 'Sun 22:00'],
    ];
    for (const [key, label, fallback] of timeFields) {
      const inp = el('input', { type: 'text', placeholder: fallback });
      inp.style.width = '110px';
      inp.value = String(schedTimes[key] || '');
      timeInputs[key] = inp;
      schedGrid.appendChild(field(label, inp).root);
    }
    const evInp = el('input', { type: 'number', min: '1' });
    evInp.style.width = '90px';
    evInp.value = String(Number(schedTimes.eventsMinutes ?? sched.eventsMinutes ?? 15) || 15);
    schedGrid.appendChild(field('事件消费（分钟）', evInp).root);
    const bkInp = el('input', { type: 'number', min: '1' });
    bkInp.style.width = '90px';
    bkInp.value = String(Number(consCfg.backup?.everyDays) || 3);
    schedGrid.appendChild(field('备份间隔（天）', bkInp).root);
    schedAdv.body.appendChild(schedGrid);
    const schedSaveRow = el('div', { class: 'row', style: 'margin-top:10px' });
    const schedSaveBtn = button('保存自动回路设置', 'ghost', async () => {
      setLoading(schedSaveBtn, '保存中…');
      const schedule: Record<string, unknown> = {
        enabled: schedEnabled.checked,
        eventsMinutes: Math.max(1, Math.floor(Number(evInp.value) || 15)),
      };
      for (const [key, , fallback] of timeFields) {
        schedule[key] = (timeInputs[key].value || '').trim() || fallback;
      }
      const r = await api('/v1/admin/config', 'PUT', {
        consciousness: {
          schedule,
          backup: { everyDays: Math.max(1, Math.floor(Number(bkInp.value) || 3)) },
        },
      });
      setLoading(schedSaveBtn, null);
      if (!r.ok) {
        toast(r.error || '保存自动回路设置失败', { error: true });
        return;
      }
      toast('自动回路设置已保存');
      await load(false);
    });
    schedSaveRow.appendChild(schedSaveBtn);
    schedAdv.body.appendChild(schedSaveRow);
    loopCard.appendChild(schedAdv.root);

    const runs = sched.lastRuns || {};
    for (const t of TASKS) {
      const rec = runs[t.key];
      const when = whenText(t.key, sched, consCfg);
      const row = el('div', { class: 'ops-task' });
      const main = el('div', { class: 'ops-task-main' });
      const title = el('div', { class: 'ops-task-title' });
      title.appendChild(el('span', {}, esc(t.label)));
      title.appendChild(el('span', { class: 'when' }, esc(when)));
      main.appendChild(title);
      main.appendChild(el('div', { class: 'ops-task-desc' }, esc(t.desc)));
      const resultText = rec ? `${runWhen(rec) ? `上次 ${runWhen(rec)}` : '上次运行时间未记录'}${runSummary(rec) ? ` · ${runSummary(rec)}` : ''}` : '还没跑过';
      const resLine = el('div', { class: `ops-task-result${rec && resultTone(rec) === 'err' ? ' bad' : ''}` }, esc(resultText));
      main.appendChild(resLine);
      row.appendChild(main);

      const btn = button(t.action, 'ghost', () => void runOne(t.key, btn));
      btn.style.flexShrink = '0';
      btn.disabled = Boolean(sched.running);
      taskButtons.push(btn);
      row.appendChild(btn);
      tasksHost.appendChild(row);
    }
    loopCard.appendChild(tasksHost);
    loopCard.appendChild(taskOut);
    body.replaceChildren(loopCard);

    // ---- 二、检索索引与嵌入配置 ----
    const onSaved = (): void => void load(false);
    body.appendChild(renderIndexPanel(consCfg, sched, onSaved));
    body.appendChild(renderEmbeddingPanel(consCfg, onSaved));

    // ---- 三、健康巡检报告 ----
    const healthCard = card();
    const healthHead = el('div', { class: 'row', style: 'align-items:center;gap:10px;margin-bottom:8px' });
    healthHead.appendChild(el('h3', { style: 'margin:0;font-size:14px' }, '健康巡检报告'));
    const dateSel = el('select');
    dateSel.style.width = 'auto';
    dateSel.style.marginLeft = 'auto';
    dateSel.style.display = 'none';
    healthHead.appendChild(dateSel);
    const healthBtn = button('立即巡检', 'ghost', () => void runOne('health', healthBtn));
    healthBtn.style.fontSize = '12px';
    healthBtn.style.padding = '4px 10px';
    healthBtn.disabled = Boolean(sched.running);
    healthHead.appendChild(healthBtn);
    taskButtons.push(healthBtn);
    healthCard.appendChild(healthHead);
    healthCard.appendChild(note('巡检只读：只检查并生成报告，发现问题由你决定要不要处理。'));
    const healthBody = el('div', { style: 'margin-top:8px' });
    healthCard.appendChild(healthBody);
    let currentHealthDate = '';

    const renderHealthStructured = (content: string | undefined, latestDate: string, selectedDate: string): void => {
      const rec = runs.health;
      const recDate = rec && typeof rec.date === 'string' ? rec.date : '';
      const checks = healthChecks(rec);
      const matchesLatest = Boolean(checks && latestDate && selectedDate === latestDate && recDate === latestDate);
      if (checks && matchesLatest) {
        const failed = checks.filter((c) => !c.ok);
        healthBody.appendChild(
          statusBox(
            failed.length ? 'err' : 'ok',
            failed.length
              ? `最近一次巡检：${checks.length} 项里发现 ${failed.length} 项问题（${failed.map((c) => c.name).join('、')}）。`
              : `最近一次巡检：${checks.length} 项全部通过。`,
          ),
        );
        const list = el('div', { class: 'health-checks' });
        for (const c of checks) {
          const item = el('div', { class: `health-check ${c.ok ? 'ok' : 'err'}` });
          const top = el('div', { class: 'health-check-top' });
          top.append(el('span', { class: 'health-check-name' }, esc(c.name)), pill(c.ok ? '通过' : '有问题', c.ok ? 'ok' : 'err'));
          item.append(top);
          item.append(el('div', { class: 'health-check-detail' }, esc(c.detail || '—')));
          list.append(item);
        }
        healthBody.appendChild(list);
        if (content) {
          const adv = advanced('看报告原文');
          adv.root.style.marginTop = '10px';
          const pre = el('div', { class: 'pre', style: 'max-height:260px;white-space:pre-wrap' });
          pre.textContent = content;
          adv.body.appendChild(pre);
          healthBody.appendChild(adv.root);
        }
        return;
      }
      if (content) {
        const pre = el('div', { class: 'pre', style: 'max-height:300px;white-space:pre-wrap' });
        pre.textContent = content;
        healthBody.appendChild(pre);
      } else {
        healthBody.appendChild(emptyState('还没有健康报告。', { label: '立即巡检生成一份', onClick: () => void runOne('health', healthBtn) }));
      }
    };

    const loadHealth = async (date?: string): Promise<void> => {
      const target = date || currentHealthDate || '';
      const q = target ? `?date=${encodeURIComponent(target)}` : '';
      healthBody.replaceChildren(skeleton('text', 3));
      const r = await api<{ latest?: string; date?: string; dates?: string[]; content?: string }>(
        `/v1/admin/consciousness/health${q}`,
      );
      if (!healthCard.isConnected) return;
      healthBody.replaceChildren();
      if (!r.ok) {
        healthBody.appendChild(errorState(r, () => void loadHealth(target)));
        return;
      }
      const dates: string[] = Array.isArray(r.data?.dates) ? r.data.dates : [];
      const latestDate = String(r.data?.latest || '').replace(/\.md$/, '');
      const selectedDate = String(r.data?.date || latestDate).replace(/\.md$/, '');
      if (dates.length) {
        dateSel.style.display = '';
        dateSel.replaceChildren();
        for (const d of dates.slice().reverse()) {
          const opt = el('option', { value: d }, d === latestDate ? `${d}（最新）` : d);
          if (d === selectedDate) opt.setAttribute('selected', 'selected');
          dateSel.appendChild(opt);
        }
        dateSel.value = selectedDate;
      } else {
        dateSel.style.display = 'none';
      }
      renderHealthStructured(r.data?.content, latestDate, selectedDate);
    };
    dateSel.addEventListener('change', () => {
      currentHealthDate = dateSel.value;
      void loadHealth(currentHealthDate);
    });
    void loadHealth();
    body.appendChild(healthCard);

    // ---- 四、会话归档与恢复 ----
    type ArchiveItem = { sessionId?: string; reason?: string; eventCount?: number; archivedAt?: number };
    const ARCHIVE_FOLD_COUNT = 4;
    let archiveExpanded = false;
    let archiveCache: ArchiveItem[] = [];
    const archiveCard = card();
    archiveCard.appendChild(el('h3', { style: 'margin:0 0 8px;font-size:14px' }, '会话归档与恢复'));
    archiveCard.appendChild(note('删除（deleted）或归档（archived）的会话都压在这里；恢复后会回到对话列表。默认只显示最近几条，其余可展开。'));
    const archiveBody = el('div', { style: 'margin-top:8px' });
    archiveCard.appendChild(archiveBody);

    const paintArchives = (): void => {
      archiveBody.replaceChildren();
      const items = archiveCache;
      if (!items.length) {
        archiveBody.appendChild(el('div', { class: 'muted', style: 'font-size:12.5px' }, '还没有归档记录。'));
        return;
      }
      const shown = archiveExpanded ? items : items.slice(0, ARCHIVE_FOLD_COUNT);
      const list = el('div', { class: 'list' });
      for (const a of shown) {
        const row = el('div', { class: 'list-item', style: 'cursor:default;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap' });
        const info = el('div', { style: 'min-width:0' });
        const head = el('div', { class: 'row', style: 'gap:6px' });
        head.appendChild(el('span', { class: 'tag' }, esc(a.reason === 'deleted' ? '删除' : '归档')));
        head.appendChild(el('span', { class: 'mono muted', style: 'font-size:12px;word-break:break-all' }, esc(String(a.sessionId || '—'))));
        info.appendChild(head);
        info.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:3px' }, esc(`${a.eventCount ?? 0} 条消息 · ${fmtTime(a.archivedAt)}`)));
        row.appendChild(info);
        const restoreBtn = button('恢复', 'ghost');
        restoreBtn.style.flexShrink = '0';
        restoreBtn.addEventListener('click', async () => {
          const sid = String(a.sessionId || '');
          if (!sid) return;
          setLoading(restoreBtn, '恢复中…');
          const out = await api('/v1/admin/consciousness/archives/restore', 'POST', { sessionId: sid });
          setLoading(restoreBtn, null);
          if (out.ok) {
            toast(`已恢复：${sid}`);
            await loadArchives();
          } else {
            toast(out.error || '恢复失败', { error: true });
          }
        });
        row.appendChild(restoreBtn);
        list.appendChild(row);
      }
      archiveBody.appendChild(list);
      if (items.length > ARCHIVE_FOLD_COUNT) {
        const hidden = items.length - ARCHIVE_FOLD_COUNT;
        const foldBtn = button(
          archiveExpanded ? '收起，只看最近几条' : `展开全部（还有 ${hidden} 条）`,
          'ghost',
          () => {
            archiveExpanded = !archiveExpanded;
            paintArchives();
          },
        );
        foldBtn.style.marginTop = '8px';
        archiveBody.appendChild(foldBtn);
      }
    };

    const loadArchives = async (): Promise<void> => {
      archiveBody.replaceChildren(skeleton('list', 3));
      const r = await api<{ items?: ArchiveItem[] }>('/v1/admin/consciousness/archives?limit=30');
      if (!archiveCard.isConnected) return;
      if (!r.ok) {
        archiveBody.replaceChildren(errorState(r, () => void loadArchives()));
        return;
      }
      archiveCache = Array.isArray(r.data?.items) ? r.data.items : [];
      paintArchives();
    };
    void loadArchives();
    body.appendChild(archiveCard);

    // ---- 五、会话整理策略 ----
    const tidy = renderTidyPolicyCard(consCfg.tidy || {});
    const tidyRow = el('div', { class: 'row', style: 'margin-top:12px' });
    const tidySave = button('保存会话整理策略', 'primary');
    tidyRow.appendChild(tidySave);
    tidy.root.appendChild(tidyRow);
    tidySave.addEventListener('click', async () => {
      setLoading(tidySave, '保存中…');
      const r = await api('/v1/admin/config', 'PUT', { consciousness: { tidy: tidy.get() } });
      setLoading(tidySave, null);
      if (r.ok) {
        toast('会话整理策略已保存');
        await load(false);
      } else {
        toast(r.error || '保存失败', { error: true });
      }
    });
    body.appendChild(tidy.root);

    // ---- 六、文档整理（拆分搬运） ----
    body.appendChild(renderDocNormalizeCard(onSaved));

    // ---- 七、记忆引擎（高级） ----
    const engines = Array.isArray(cons.engines) && cons.engines.length
      ? cons.engines
      : [
          { id: 'builtin', label: '内置（默认）' },
          { id: 'mem0', label: 'Mem0 记忆服务' },
        ];
    const current = String(consCfg.provider || 'builtin');
    const engAdv = advanced('记忆引擎（高级：本地内置 / Mem0）');
    engAdv.root.style.marginTop = '16px';
    const engCard = card();
    engAdv.body.appendChild(engCard);
    engCard.style.boxShadow = 'none';
    engCard.appendChild(
      note('默认「内置」：本地人格 + 每日记忆 + 项目档案 + 知识库，SQLite 权威层与 Obsidian 镜像层自动同步。切到 Mem0 后，记忆读写交给 Mem0 服务，本地夜间回路不启动。'),
    );
    const engSelect = el('select');
    for (const eng of engines) {
      const id = String(eng.id || '');
      const opt = el('option', { value: id }, esc(String(eng.label || id)));
      if (id === current) opt.setAttribute('selected', 'selected');
      engSelect.appendChild(opt);
    }
    const engField = field('人格与记忆引擎', engSelect);
    const mem0Box = el('div');
    const mem0Base = el('input', { placeholder: 'http://127.0.0.1:18888' });
    mem0Base.value = consCfg.mem0?.baseUrl || '';
    const mem0BaseField = field('Mem0 服务地址', mem0Base);
    const mem0Key = el('input', { type: 'password', placeholder: consCfg.mem0?.apiKey === '******' ? '已保存（留空沿用）' : '粘贴密钥', autocomplete: 'off' });
    const mem0KeyField = field('Mem0 密钥', mem0Key);
    mem0Box.append(mem0BaseField.root, mem0KeyField.root);
    const syncMem0 = (): void => {
      mem0Box.style.display = engSelect.value === 'mem0' ? '' : 'none';
    };
    engSelect.addEventListener('change', syncMem0);
    syncMem0();
    const engOut = el('div', { style: 'margin-top:8px' });
    const engActions = el('div', { class: 'row', style: 'margin-top:4px' });
    const testEngBtn = button('检查连接', 'ghost');
    const saveEngBtn = button('保存并应用', 'primary');
    engActions.append(testEngBtn, saveEngBtn);
    engCard.append(engField.root, mem0Box, engActions, engOut);

    testEngBtn.addEventListener('click', async () => {
      setLoading(testEngBtn, '检查中…');
      const r = await api<{ ok?: boolean; info?: EngineInfo }>('/v1/admin/consciousness/test', 'POST', {
        provider: engSelect.value,
        baseUrl: mem0Base.value.trim(),
      });
      setLoading(testEngBtn, null);
      engOut.replaceChildren();
      if (!r.ok) {
        engOut.appendChild(statusBox('err', r.error || '检查失败'));
        return;
      }
      const info = r.data?.info || { ready: false };
      if (!info.ready) {
        engOut.appendChild(statusBox('err', info.error || '引擎未就绪'));
        return;
      }
      engOut.appendChild(statusBox('ok', `${info.label || '引擎'}可用`));
      const d = info.details || {};
      if (typeof d.persona === 'number') {
        engOut.appendChild(
          note(
            `人格文档 ${d.persona} 份 · 每日记忆 ${d.daily ?? 0} 篇 · 项目档案 ${d.projects ?? 0} 篇 · 知识库 ${d.kb ?? 0} 篇 · 索引 ${d.indexChunks ?? 0} 块`,
          ),
        );
      }
    });

    saveEngBtn.addEventListener('click', async () => {
      setLoading(saveEngBtn, '保存中…');
      const patch: any = {
        consciousness: {
          provider: engSelect.value,
          mem0: { baseUrl: mem0Base.value.trim() },
        },
      };
      const key = mem0Key.value.trim();
      if (key) patch.consciousness.mem0.apiKey = key;
      const r = await api('/v1/admin/config', 'PUT', patch);
      setLoading(saveEngBtn, null);
      if (!r.ok) {
        toast(r.error || '保存失败', { error: true });
        return;
      }
      toast('已切换记忆引擎');
      await load(false);
    });
    body.appendChild(engAdv.root);
  }

  await load(true);
}
