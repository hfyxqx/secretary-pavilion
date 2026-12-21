import { api, el, esc, fmtBytes } from '../shared.js';
import { collapseContext, lineDiff, renderDiff } from '../diff.js';
import { confirmTextDiff } from '../confirmDiff.js';
import { bigButton, copyText, ghostButton, markStep, statusBox, stepActions, type WizardCtx } from './run.js';

interface SourceItem {
  id: string;
  app: string;
  kind: 'agent' | 'preference';
  label: string;
  name: string;
  folder: string;
  files: string[];
  root?: string;
  hasCoreDocs?: boolean;
}

interface SoftwareAgent {
  id: string;
  name: string;
  agentId?: string;
  folder?: string;
  files?: string[];
  sourceId: string;
  hasCoreDocs?: boolean;
}

interface SoftwareItem {
  id: string;
  app: string;
  label: string;
  kind: 'agent' | 'preference';
  root?: string;
  status: string;
  agents: SoftwareAgent[];
}

interface PlanTarget {
  source?: SourceItem;
  custom?: { root?: string; file?: string; app?: string; label?: string };
  label: string;
}

function targetBody(target: PlanTarget, extra: Record<string, unknown> = {}): Record<string, unknown> {
  if (target.source) return { sourceId: target.source.id, ...extra };
  return { ...(target.custom || {}), ...extra };
}

function softwareStatusText(sw: SoftwareItem): string {
  if (sw.kind === 'agent') {
    if (sw.status === 'ready') return `${sw.agents.filter((a) => a.hasCoreDocs).length} 个可导入智能体`;
    if (sw.status === 'runtime-only') return '只找到运行时目录';
    return '未发现智能体';
  }
  if (sw.status === 'ready') return '找到个人偏好文件';
  return '已检测到软件，未发现个人偏好文件';
}

interface PreviewItem {
  file?: string;
  before?: string;
  after?: string;
  changes?: Array<{ ruleId: string; action: string; before: string; after: string }>;
  redactedLines?: number;
  truncated?: boolean;
}

interface PlanItem {
  id: string;
  group: string;
  what: string;
  from?: string;
  to?: string;
  why?: string;
  rules?: string[];
  files?: string[];
  preview?: PreviewItem;
  previews?: PreviewItem[];
  skill?: {
    name: string;
    displayName?: string;
    descriptionZh?: string;
    descriptionOriginal?: string;
    files?: number;
    bytes?: number;
    agentOnly?: boolean;
    agentOnlyReason?: string;
  };
}

const EDITOR_DOCS: Array<{ file: string; label: string }> = [
  { file: 'SOUL.md', label: '人格' },
  { file: 'AGENTS.md', label: '做事准则' },
  { file: 'USER.md', label: '关于你' },
  { file: 'MEMORY.md', label: '长期记忆' },
  { file: 'tools.md', label: '软件提示词' },
];

function renderPreviewBlock(pv: PreviewItem, openByDefault: boolean): HTMLElement {
  const details = el('details', { class: 'imp-diff' }) as HTMLDetailsElement;
  if (openByDefault) details.open = true;
  const sum = el('summary', {});
  const bits: string[] = [];
  if (pv.file) bits.push(pv.file);
  if (pv.changes?.length) bits.push(`${pv.changes.length} 处规则改写`);
  if (pv.redactedLines) bits.push(`脱敏 ${pv.redactedLines} 行`);
  if (pv.truncated) bits.push('仅展示前一部分');
  sum.textContent = bits.length ? `查看修改：${bits.join(' · ')}` : '查看内容';
  details.appendChild(sum);

  if (pv.changes?.length) {
    const list = el('div', { class: 'imp-change-list' });
    for (const ch of pv.changes) {
      const row = el('div', { class: 'imp-change' });
      row.appendChild(el('span', { class: 'tag' }, `${ch.ruleId} · ${ch.action === 'drop' ? '删除' : ch.action === 'note' ? '移入 tools.md' : '改写'}`));
      if (ch.before) row.appendChild(el('div', { class: 'imp-change-old' }, `- ${ch.before}`));
      if (ch.after) row.appendChild(el('div', { class: 'imp-change-new' }, `+ ${ch.after}`));
      list.appendChild(row);
    }
    details.appendChild(list);
  }
  if (pv.redactedLines) {
    details.appendChild(el('div', { class: 'imp-redact' }, `已把 ${pv.redactedLines} 行疑似密钥/令牌的内容替换为脱敏占位行，不会写入。`));
  }
  if (typeof pv.before === 'string' && typeof pv.after === 'string') {
    if (pv.before === pv.after) {
      const pre = el('div', { class: 'pre', style: 'max-height:180px;margin-top:6px' });
      pre.textContent = pv.after || '（空）';
      details.appendChild(pre);
    } else {
      details.appendChild(renderDiff(collapseContext(lineDiff(pv.before, pv.after), 2)));
    }
  }
  return details;
}

export function renderStepImport(ctx: WizardCtx): void {
  const p = ctx.panel;
  const wrapEl = p.parentElement;

  const finish = async (): Promise<void> => {
    wrapEl?.classList.remove('wide');
    await markStep({ import: true });
    ctx.goNext();
  };

  const showModal = (): void => {
    p.replaceChildren();
    const mask = el('div', { class: 'import-mask' });
    const box = el('div', { class: 'import-modal' });
    box.appendChild(el('h2', { class: 'step-title', style: 'margin-bottom:6px' }, '现在要导入已有的智能体意识吗？'));
    box.appendChild(
      el(
        'p',
        { class: 'step-lead', style: 'margin-bottom:14px' },
        '你本机可能已经用过别的 agent 软件。可以直接把该软件的核心文档/偏好导入并改写成这里能用的版本；也可以从零开始培养；以后想导入再回来。',
      ),
    );
    const options: Array<{ icon: string; title: string; desc: string; action: () => void }> = [
      {
        icon: '⌕',
        title: '扫描当前设备已有 agent 软件并配置',
        desc: '列出本机找到的 agent 软件与编码客户端；选一个，扫描该软件的核心文档或个人偏好文件，导入并展示改写过的部分；还可提取已启用的 skill。',
        action: () => void showScan(),
      },
      {
        icon: '✎',
        title: '从头培养',
        desc: '进入核心文档编辑器，切换不同文档自己写；侧边栏提供 AI 帮写，可一键复制或直接转入当前文档。',
        action: () => void showEditor(),
      },
      {
        icon: '→',
        title: '以后导入 / 跳过',
        desc: '先不导入，直接进入下一步；之后随时能在管理台里补。',
        action: () => void finish(),
      },
    ];
    for (const opt of options) {
      const btn = el('button', { class: 'import-option', type: 'button' });
      btn.appendChild(el('span', { class: 'import-opt-ic' }, opt.icon));
      const body = el('span', { class: 'import-opt-body' });
      body.appendChild(el('strong', {}, esc(opt.title)));
      body.appendChild(el('span', { class: 'import-opt-desc' }, esc(opt.desc)));
      btn.appendChild(body);
      btn.appendChild(el('span', { class: 'import-opt-arrow' }, '›'));
      btn.addEventListener('click', opt.action);
      box.appendChild(btn);
    }
    mask.appendChild(box);
    p.appendChild(mask);
  };

  const showScan = async (): Promise<void> => {
    p.replaceChildren();
    const head = el('div', { class: 'row' });
    head.appendChild(el('h2', { class: 'step-title', style: 'margin:0' }, '扫描当前设备上的 agent 软件'));
    const back = ghostButton('返回重选');
    back.style.marginLeft = 'auto';
    back.addEventListener('click', () => showModal());
    head.appendChild(back);
    p.appendChild(head);
    p.appendChild(el('p', { class: 'step-lead' }, '正在扫描本机常见的 agent 软件与编码客户端…'));
    const manualCard = el('div', { class: 'card', style: 'margin-bottom:12px' });
    manualCard.appendChild(
      el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:6px' }, '也可以直接指定路径（不依赖自动探测）：填一个含 SOUL.md 等核心文档的目录，或一个偏好文件路径。'),
    );
    const manualIn = el('input', { placeholder: '例如 D:\\old-agent\\workspace 或 ...\\AGENTS.md', style: 'flex:1;min-width:260px' });
    const manualBtn = bigButton('扫描这个路径');
    const manualRow = el('div', { class: 'row' });
    manualRow.appendChild(manualIn);
    manualRow.appendChild(manualBtn);
    manualCard.appendChild(manualRow);
    p.appendChild(manualCard);
    manualBtn.addEventListener('click', () => {
      const raw = manualIn.value.trim();
      if (!raw) {
        manualCard.appendChild(statusBox('err', '先填写目录或文件路径'));
        return;
      }
      const looksFile = /\.(md|markdown|txt|json|jsonl|ya?ml)$/i.test(raw);
      const custom = looksFile
        ? { file: raw, app: 'custom', label: '自定义文件' }
        : { root: raw, app: 'custom', label: '自定义目录' };
      showPlan({ custom, label: '自定义路径' });
    });
    const status = el('div');
    status.appendChild(statusBox('waiting', '扫描中…'));
    p.appendChild(status);
    const r = await api<{
      ok: boolean;
      sources?: SourceItem[];
      software?: SoftwareItem[];
      residuals?: Array<{ label: string; root: string; reason?: string }>;
    }>('/v1/admin/onboarding/agents');
    status.replaceChildren();
    if (!r.ok) {
      status.appendChild(statusBox('err', r.error || '扫描失败'));
      return;
    }
    const sources = r.data?.sources || [];
    const software = r.data?.software || [];
    const sourceMap = new Map(sources.map((s) => [s.id, s]));
    if (!software.length) {
      status.appendChild(statusBox('waiting', '没有扫到已知的 agent 软件（OpenClaw / Hermes / OpenBot / Claude Code / Codex / Gemini CLI / OpenCode）。可以重扫，或返回重选。'));
      const row = stepActions();
      const backBtn = ghostButton('返回重选');
      backBtn.addEventListener('click', () => showModal());
      row.appendChild(backBtn);
      const again = bigButton('重新扫描');
      again.addEventListener('click', () => void showScan());
      row.appendChild(again);
      status.appendChild(row);
      return;
    }

    const openSoftware = (sw: SoftwareItem): void => {
      p.replaceChildren();
      const mask = el('div', { class: 'import-mask' });
      const box = el('div', { class: 'import-modal software-modal' });
      const headRow = el('div', { class: 'row', style: 'align-items:flex-start' });
      const titleWrap = el('div');
      titleWrap.appendChild(el('h2', { class: 'step-title', style: 'margin:0' }, esc(sw.label)));
      titleWrap.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:2px' }, esc(sw.root || '')));
      headRow.appendChild(titleWrap);
      const close = ghostButton('返回软件列表');
      close.style.marginLeft = 'auto';
      close.addEventListener('click', () => void showScan());
      headRow.appendChild(close);
      box.appendChild(headRow);
      box.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin:8px 0 10px;line-height:1.7' }, softwareStatusText(sw) + '。选择下面的条目继续，或指定自定义路径。'));

      if (sw.kind === 'agent') {
        if (!sw.agents.length) box.appendChild(statusBox('waiting', '这个软件里没有发现智能体。可以在下面指定一个自定义目录。'));
        for (const a of sw.agents) {
          const row = el('button', { class: 'scan-item', type: 'button' });
          const top = el('div', { class: 'row' });
          top.appendChild(el('strong', {}, esc(a.name)));
          top.appendChild(el('span', { class: a.hasCoreDocs ? 'tag ok' : 'tag' }, a.hasCoreDocs ? '可导入核心文档' : '仅运行时目录'));
          row.appendChild(top);
          row.appendChild(el('div', { class: 'muted mono', style: 'font-size:11.5px;margin-top:4px' }, esc(a.folder || '')));
          row.addEventListener('click', () => {
            const src = sourceMap.get(a.sourceId);
            if (src) showPlan({ source: src, label: `${sw.label} · ${a.name}` });
            else if (a.folder) showPlan({ custom: { root: a.folder, app: sw.app, label: sw.label }, label: `${sw.label} · ${a.name}` });
          });
          box.appendChild(row);
        }
        const custom = el('div', { class: 'software-custom' });
        custom.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin:10px 0 5px' }, '或自定义：指定一个含 SOUL.md 等核心文档的智能体目录'));
        const input = el('input', { placeholder: '填写任意含 SOUL/AGENTS 等核心文档的目录' });
        const btn = bigButton('扫描这个目录');
        btn.addEventListener('click', () => {
          const root = input.value.trim();
          if (!root) {
            custom.appendChild(statusBox('err', '先填写目录'));
            return;
          }
          showPlan({ custom: { root, app: sw.app, label: `${sw.label} 自定义目录` }, label: `${sw.label} · 自定义目录` });
        });
        custom.appendChild(input);
        custom.appendChild(btn);
        box.appendChild(custom);
      } else {
        const prefSources = sources.filter((s) => s.app === sw.app);
        if (!prefSources.length) {
          box.appendChild(statusBox('waiting', '已检测到这个软件，但没有找到可导入的个人偏好文件。可以在下面指定一个文件。'));
        }
        for (const src of prefSources) {
          const row = el('button', { class: 'scan-item', type: 'button' });
          row.appendChild(el('strong', {}, esc(src.name || `${sw.label} 个人偏好`)));
          row.appendChild(el('div', { class: 'muted mono', style: 'font-size:11.5px;margin-top:4px' }, esc((src.files || []).join('、'))));
          row.addEventListener('click', () => showPlan({ source: src, label: `${sw.label} · 个人偏好` }));
          box.appendChild(row);
        }
        const custom = el('div', { class: 'software-custom' });
        custom.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin:10px 0 5px' }, '或自定义：指定一个偏好文件路径'));
        const input = el('input', { placeholder: '例如 C:\\Users\\me\\.codex\\AGENTS.md' });
        const btn = bigButton('扫描这个文件');
        btn.addEventListener('click', () => {
          const file = input.value.trim();
          if (!file) {
            custom.appendChild(statusBox('err', '先填写文件路径'));
            return;
          }
          showPlan({ custom: { file, app: sw.app, label: `${sw.label} 自定义偏好` }, label: `${sw.label} · 自定义偏好` });
        });
        custom.appendChild(input);
        custom.appendChild(btn);
        box.appendChild(custom);
      }
      mask.appendChild(box);
      p.appendChild(mask);
    };

    const groups: Array<{ kind: 'agent' | 'preference'; title: string; hint: string }> = [
      { kind: 'agent', title: '智能体软件', hint: '软件里定义了自己的智能体（人格/身份/记忆），点开选择具体智能体或自定义目录' },
      { kind: 'preference', title: '编码客户端', hint: '没有独立智能体定义，点开导入个人偏好文件，或指定自定义文件' },
    ];
    for (const g of groups) {
      const list = software.filter((s) => s.kind === g.kind);
      if (!list.length) continue;
      p.appendChild(el('h3', { style: 'margin:14px 0 2px' }, g.title));
      p.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:8px' }, g.hint));
      for (const sw of list) {
        const item = el('button', { class: 'scan-item software-card', type: 'button' });
        const top = el('div', { class: 'row' });
        top.appendChild(el('strong', {}, esc(sw.label)));
        top.appendChild(el('span', { class: `tag ${sw.status === 'ready' ? 'ok' : ''}`.trim() }, softwareStatusText(sw)));
        item.appendChild(top);
        item.appendChild(el('div', { class: 'muted mono', style: 'font-size:11.5px;margin-top:4px' }, esc(sw.root || '')));
        item.addEventListener('click', () => openSoftware(sw));
        p.appendChild(item);
      }
    }
    const residuals = r.data?.residuals || [];
    if (residuals.length) {
      const details = el('details', { class: 'imp-stays', style: 'margin-top:16px' }) as HTMLDetailsElement;
      details.appendChild(el('summary', {}, `已排除 ${residuals.length} 个疑似卸载残留（未发现安装证据）`));
      for (const item of residuals) {
        details.appendChild(el('div', { class: 'muted mono', style: 'font-size:11.5px;margin-top:5px' }, `${item.label} — ${item.root}`));
      }
      p.appendChild(details);
    }
  };

  const showPlan = async (target: PlanTarget): Promise<void> => {
    p.replaceChildren();
    wrapEl?.classList.add('wide');
    const head = el('div', { class: 'row' });
    head.appendChild(el('h2', { class: 'step-title', style: 'margin:0' }, `扫描：${target.label}`));
    const back = ghostButton('换一个软件');
    back.style.marginLeft = 'auto';
    back.addEventListener('click', () => void showScan());
    head.appendChild(back);
    p.appendChild(head);
    p.appendChild(el('p', { class: 'step-lead' }, '正在扫描该软件内的智能体核心文档 / 个人偏好文件并生成改写预览…'));
    const host = el('div');
    host.appendChild(statusBox('waiting', '扫描并生成预览中…'));
    p.appendChild(host);

    const r = await api<{ ok: boolean; planId?: string | null; docs?: PlanItem[]; stays?: PlanItem[]; error?: string }>(
      '/v1/admin/onboarding/import/plan',
      'POST',
      targetBody(target, { withSkills: false }),
      { timeoutMs: 60000 },
    );
    host.replaceChildren();
    if (!r.ok) {
      host.appendChild(statusBox('err', r.error || '扫描失败'));
      return;
    }
    const docs = r.data?.docs || [];
    const stays = r.data?.stays || [];
    if (!docs.length) {
      host.appendChild(statusBox('waiting', '没有找到可导入的核心文档或个人偏好文件。'));
      for (const s of stays) host.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' }, `${s.what} — ${s.why || ''}`));
      const row = stepActions();
      const go = bigButton('继续');
      go.addEventListener('click', () => askSkills(target));
      row.appendChild(go);
      host.appendChild(row);
      return;
    }

    for (const [group, title] of [
      ['comes', '原样搬入'],
      ['changed', '改一下再搬'],
    ] as const) {
      const items = docs.filter((d) => d.group === group);
      if (!items.length) continue;
      host.appendChild(el('h3', { style: 'margin:14px 0 6px' }, `${title}（${items.length}）`));
      for (const it of items) {
        const card = el('div', { class: 'imp-item' });
        const top = el('div', { class: 'row' });
        top.appendChild(el('strong', {}, esc(it.what)));
        if (it.to) top.appendChild(el('span', { class: 'tag' }, esc(it.to)));
        card.appendChild(top);
        card.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, `${esc(it.from || '')} → ${esc(it.to || '')} · ${esc(it.why || '')}`));
        if (it.rules?.length) card.appendChild(el('div', { class: 'muted mono', style: 'font-size:11px;margin-top:2px' }, it.rules.map(esc).join(' · ')));
        const pvs = it.previews?.length ? it.previews : it.preview ? [it.preview] : [];
        for (const pv of pvs) card.appendChild(renderPreviewBlock(pv, group === 'changed'));
        host.appendChild(card);
      }
    }
    if (stays.length) {
      const details = el('details', { class: 'imp-stays' }) as HTMLDetailsElement;
      details.appendChild(el('summary', {}, `留下未导入的项（${stays.length}）`));
      for (const s of stays) details.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:5px' }, `${s.what} — ${s.why || ''}`));
      host.appendChild(details);
    }

    const row = stepActions();
    const applyBtn = bigButton('导入并修改');
    row.appendChild(applyBtn);
    host.appendChild(row);
    const resBox = el('div', { style: 'margin-top:12px' });
    host.appendChild(resBox);
    applyBtn.addEventListener('click', async () => {
      if (!r.data?.planId) {
        askSkills(target);
        return;
      }
      applyBtn.disabled = true;
      applyBtn.textContent = '导入中…';
      const out = await api<{ ok: boolean; applied?: any[]; skipped?: any[]; conflicts?: any[]; error?: string }>(
        '/v1/admin/onboarding/import/apply',
        'POST',
        { planId: r.data.planId, ids: docs.map((d) => d.id) },
        { timeoutMs: 120000 },
      );
      applyBtn.disabled = false;
      applyBtn.textContent = '导入并修改';
      resBox.replaceChildren();
      if (!out.ok) {
        resBox.appendChild(statusBox('err', out.error || '导入失败'));
        return;
      }
      const applied = out.data?.applied || [];
      const report = el('div', { class: 'status-box ok' }, `已导入 ${applied.length} 项 · 跳过 ${out.data?.skipped?.length ?? 0} · 冲突 ${out.data?.conflicts?.length ?? 0}`);
      resBox.appendChild(report);
      for (const sk of out.data?.skipped || []) resBox.appendChild(el('div', { class: 'muted', style: 'font-size:12px' }, `跳过：${sk.dst} — ${sk.reason}`));
      for (const cf of out.data?.conflicts || []) resBox.appendChild(el('div', { class: 'muted', style: 'font-size:12px' }, `冲突：${cf.dst} — ${cf.reason}`));
      const nextRow = stepActions();
      const nextBtn = bigButton('继续');
      nextBtn.addEventListener('click', () => askSkills(target));
      nextRow.appendChild(nextBtn);
      resBox.appendChild(nextRow);
    });
  };

  const askSkills = (target: PlanTarget): void => {
    p.replaceChildren();
    wrapEl?.classList.remove('wide');
    const box = el('div', { class: 'skills-ask' });
    box.appendChild(el('h2', { class: 'step-title' }, '是否提取该 agent 已启用的 skill？'));
    box.appendChild(
      el(
        'p',
        { class: 'step-lead' },
        `可以从「${target.label}」里扫描已启用的技能（skill），放进秘书阁的 Skill 书架，之后可传给你接入的 agent 软件。普通技能默认勾选；依赖原 agent 软件的专用技能会标注出来、默认不勾选，可逐项改。`,
      ),
    );
    const row = stepActions();
    const yes = bigButton('提取已启用的 skill');
    const no = ghostButton('不用提取，跳过');
    row.appendChild(no);
    row.appendChild(yes);
    box.appendChild(row);
    p.appendChild(box);
    yes.addEventListener('click', () => void showSkills(target));
    no.addEventListener('click', () => void finish());
  };

  const showSkills = async (target: PlanTarget): Promise<void> => {
    p.replaceChildren();
    wrapEl?.classList.add('wide');
    const head = el('div', { class: 'row' });
    head.appendChild(el('h2', { class: 'step-title', style: 'margin:0' }, `扫描技能：${target.label}`));
    const skip = ghostButton('跳过，进入下一步');
    skip.style.marginLeft = 'auto';
    skip.addEventListener('click', () => void finish());
    head.appendChild(skip);
    p.appendChild(head);
    p.appendChild(el('p', { class: 'step-lead' }, '正在扫描该 agent 已启用的 skill…'));
    const host = el('div');
    host.appendChild(statusBox('waiting', '扫描中，技能描述可能需要翻译，稍候…'));
    p.appendChild(host);

    const r = await api<{ ok: boolean; planId?: string | null; skills?: PlanItem[]; stays?: PlanItem[]; error?: string }>(
      '/v1/admin/onboarding/import/skills',
      'POST',
      targetBody(target),
      { timeoutMs: 120000 },
    );
    host.replaceChildren();
    if (!r.ok) {
      host.appendChild(statusBox('err', r.error || '技能扫描失败'));
      return;
    }
    const skills = r.data?.skills || [];
    const stays = r.data?.stays || [];
    if (!skills.length) {
      host.appendChild(statusBox('waiting', '没有扫描到该 agent 已启用的 skill。'));
      for (const s of stays) host.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' }, `${s.what} — ${s.why || ''}`));
      const row = stepActions();
      const go = bigButton('继续下一步');
      go.addEventListener('click', () => void finish());
      row.appendChild(go);
      host.appendChild(row);
      return;
    }

    const checks = new Map<string, boolean>();
    const grid = el('div', { class: 'shelf-grid' });
    let agentOnlyCount = 0;
    for (const it of skills) {
      const sk = it.skill || { name: it.what };
      const agentOnly = Boolean(sk.agentOnly);
      const defaultOn = !agentOnly;
      if (agentOnly) agentOnlyCount += 1;
      checks.set(it.id, defaultOn);
      const card = el('label', { class: `shelf-card${agentOnly ? ' agent-only' : ''}` });
      const cb = el('input', { type: 'checkbox' });
      cb.checked = defaultOn;
      cb.addEventListener('change', () => checks.set(it.id, cb.checked));
      card.appendChild(cb);
      const body = el('div', { class: 'shelf-body' });
      const titleRow = el('div', { class: 'row', style: 'align-items:center;gap:6px;flex-wrap:wrap' });
      titleRow.appendChild(el('strong', {}, esc(sk.displayName || sk.name)));
      if (agentOnly) titleRow.appendChild(el('span', { class: 'tag warn' }, 'agent 专用'));
      body.appendChild(titleRow);
      body.appendChild(el('div', { class: 'shelf-desc' }, esc(sk.descriptionZh || it.why || '（没有描述）')));
      if (agentOnly) {
        body.appendChild(
          el(
            'div',
            { class: 'muted', style: 'font-size:11px;color:var(--warn);margin-top:4px;line-height:1.5' },
            esc(`默认未勾选：${sk.agentOnlyReason || '依赖原 agent 软件，换到别家软件可能用不了'}`),
          ),
        );
      }
      body.appendChild(el('div', { class: 'muted', style: 'font-size:11px' }, `${sk.files ?? 0} 个文件 · ${fmtBytes(sk.bytes)} · ${esc(it.from || '')}`));
      card.appendChild(body);
      grid.appendChild(card);
    }
    const summary =
      agentOnlyCount > 0
        ? `共 ${skills.length} 个技能：普通技能默认勾选；标有「agent 专用」的 ${agentOnlyCount} 个默认不勾选（依赖原 agent 软件），确需保留可手动勾上。`
        : `共 ${skills.length} 个技能，默认全部勾选；取消勾选的不会导入。`;
    host.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:8px' }, summary));
    host.appendChild(grid);
    if (stays.length) {
      for (const s of stays) host.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:5px' }, `${s.what} — ${s.why || ''}`));
    }
    const row = stepActions();
    const applyBtn = bigButton('导入所选 skill');
    row.appendChild(applyBtn);
    host.appendChild(row);
    const resBox = el('div', { style: 'margin-top:12px' });
    host.appendChild(resBox);
    applyBtn.addEventListener('click', async () => {
      const ids = [...checks.entries()].filter(([, on]) => on).map(([id]) => id);
      if (!ids.length) {
        await finish();
        return;
      }
      if (!r.data?.planId) {
        await finish();
        return;
      }
      applyBtn.disabled = true;
      applyBtn.textContent = '导入中…';
      const out = await api<{ ok: boolean; applied?: any[]; skipped?: any[]; conflicts?: any[]; error?: string }>(
        '/v1/admin/onboarding/import/apply',
        'POST',
        { planId: r.data.planId, ids },
        { timeoutMs: 120000 },
      );
      applyBtn.disabled = false;
      applyBtn.textContent = '导入所选 skill';
      resBox.replaceChildren();
      if (!out.ok) {
        resBox.appendChild(statusBox('err', out.error || '导入失败'));
        return;
      }
      const skillCount = (out.data?.applied || []).filter((a) => a?.kind === 'skill').length;
      resBox.appendChild(el('div', { class: 'status-box ok' }, `已导入 ${skillCount} 个技能到 Skill 书架 · 跳过 ${out.data?.skipped?.length ?? 0} · 冲突 ${out.data?.conflicts?.length ?? 0}`));
      for (const cf of out.data?.conflicts || []) resBox.appendChild(el('div', { class: 'muted', style: 'font-size:12px' }, `冲突：${cf.dst} — ${cf.reason}`));
      const nextRow = stepActions();
      const nextBtn = bigButton('继续下一步');
      nextBtn.addEventListener('click', () => void finish());
      nextRow.appendChild(nextBtn);
      resBox.appendChild(nextRow);
    });
  };

  const showEditor = async (): Promise<void> => {
    p.replaceChildren();
    wrapEl?.classList.add('wide');
    const head = el('div', { class: 'row' });
    head.appendChild(el('h2', { class: 'step-title', style: 'margin:0' }, '从头培养核心文档'));
    const skip = ghostButton('跳过，进入下一步');
    skip.style.marginLeft = 'auto';
    skip.addEventListener('click', () => void finish());
    head.appendChild(skip);
    p.appendChild(head);
    p.appendChild(
      el(
        'p',
        { class: 'step-lead' },
        '切换不同核心文档自己写；右边可以让 AI 帮写（只依据你当前写的内容与需求，不包含内置环境描述）。写好后保存，再进入下一步。',
      ),
    );

    const tabs = el('div', { class: 'doc-tabs' });
    const grid = el('div', { class: 'doc-editor-grid' });
    const left = el('div', { class: 'card' });
    const area = el('textarea', { class: 'doc-editor-text', rows: '18', spellcheck: 'false' });
    left.appendChild(area);
    const saveRow = el('div', { class: 'row', style: 'margin-top:10px' });
    const saveBtn = ghostButton('保存当前文档');
    const saveNextBtn = bigButton('保存并进入下一步');
    saveRow.appendChild(saveBtn);
    saveRow.appendChild(saveNextBtn);
    left.appendChild(saveRow);
    const saveMsg = el('div', { class: 'muted', style: 'font-size:12px;margin-top:8px' });
    left.appendChild(saveMsg);

    const side = el('div', { class: 'card assist-side' });
    side.appendChild(el('h3', { style: 'margin-top:0' }, 'AI 帮写'));
    side.appendChild(el('div', { class: 'muted', style: 'font-size:12px;line-height:1.7;margin-bottom:8px' }, '说明你想让这份文档写成什么样（语气、要点、要补什么）。帮写由默认主 API 完成，不会自动保存。'));
    const instr = el('textarea', { class: 'assist-instr', rows: '4', placeholder: '例如：帮我写一份简洁的人格说明，强调先求证再动手、说话直接……' });
    side.appendChild(instr);
    const assistRow = el('div', { class: 'row', style: 'margin-top:8px' });
    const assistBtn = bigButton('让 AI 帮写');
    assistRow.appendChild(assistBtn);
    side.appendChild(assistRow);
    const assistOut = el('div', { class: 'assist-out' });
    const assistPre = el('div', { class: 'pre assist-pre', style: 'display:none;max-height:220px;white-space:pre-wrap' });
    const assistActions = el('div', { class: 'row', style: 'display:none;margin-top:8px' });
    const copyBtn = ghostButton('一键复制结果');
    const insertBtn = ghostButton('转入当前文档');
    assistActions.appendChild(copyBtn);
    assistActions.appendChild(insertBtn);
    assistOut.appendChild(assistPre);
    assistOut.appendChild(assistActions);
    side.appendChild(assistOut);

    grid.appendChild(left);
    grid.appendChild(side);
    p.appendChild(tabs);
    p.appendChild(grid);

    let current = EDITOR_DOCS[0].file;
    const drafts: Record<string, string> = {};
    const originals: Record<string, string> = {};
    const dirty = new Set<string>();

    const loadDoc = async (file: string): Promise<void> => {
      saveMsg.textContent = '';
      if (Object.prototype.hasOwnProperty.call(drafts, file)) {
        area.value = drafts[file];
      } else {
        area.value = '';
        const r = await api<{ file: string; content: string }>(`/v1/admin/identity/${encodeURIComponent(file)}`);
        if (r.ok && r.data) area.value = r.data.content || '';
        else saveMsg.textContent = r.error || '读取失败';
        drafts[file] = area.value;
        originals[file] = area.value;
      }
    };
    const saveOne = async (file: string): Promise<boolean> => {
      const content = file === current ? area.value : drafts[file] ?? '';
      const before = originals[file] ?? '';
      if (content !== before) {
        const label = EDITOR_DOCS.find((d) => d.file === file)?.label || file;
        const ok = await confirmTextDiff({
          title: `确认保存「${label}」`,
          header: `保存会用下面的内容整份替换 ${file}：新增 {added} 行、删除 {removed} 行；代理不会自动备份旧内容，保存后没法在这里找回。`,
          before,
          after: content,
        });
        if (!ok) return false;
      }
      drafts[file] = content;
      const r = await api('/v1/admin/identity/' + encodeURIComponent(file), 'PUT', { content, mode: 'replace' });
      if (!r.ok) {
        saveMsg.textContent = `保存 ${file} 失败：${r.error || '未知原因'}`;
        return false;
      }
      originals[file] = content;
      dirty.delete(file);
      saveMsg.textContent = `已保存 ${file}`;
      return true;
    };

    const drawTabs = (): void => {
      tabs.replaceChildren();
      for (const d of EDITOR_DOCS) {
        const btn = el('button', { class: `doc-tab${d.file === current ? ' active' : ''}`, type: 'button' }, esc(d.label) + ` <span class="mono">${esc(d.file)}</span>`);
        btn.addEventListener('click', () => {
          drafts[current] = area.value;
          current = d.file;
          drawTabs();
          void loadDoc(current);
        });
        tabs.appendChild(btn);
      }
    };

    area.addEventListener('input', () => {
      drafts[current] = area.value;
      dirty.add(current);
    });

    saveBtn.addEventListener('click', () => void saveOne(current));
    saveNextBtn.addEventListener('click', async () => {
      saveNextBtn.disabled = true;
      saveNextBtn.textContent = '保存中…';
      drafts[current] = area.value;
      if (area.value.trim() && !dirty.has(current)) dirty.add(current);
      const files = [...dirty];
      let ok = true;
      for (const f of files) {
        if (!(await saveOne(f))) {
          ok = false;
          break;
        }
      }
      // 用户可能一字未改直接进入下一步
      if (ok) await finish();
      saveNextBtn.disabled = false;
      saveNextBtn.textContent = '保存并进入下一步';
    });

    let lastResult = '';
    assistBtn.addEventListener('click', async () => {
      assistOut.querySelectorAll('.status-box').forEach((n) => n.remove());
      const text = instr.value.trim();
      if (!text) {
        assistOut.insertBefore(statusBox('err', '先写一下你的需求'), assistPre);
        return;
      }
      assistBtn.disabled = true;
      assistBtn.textContent = '帮写中…';
      assistPre.style.display = 'none';
      assistActions.style.display = 'none';
      assistOut.insertBefore(statusBox('waiting', '模型正在写，最长可能要等一两分钟…'), assistPre);
      const r = await api<{ ok: boolean; text?: string; error?: string }>(
        '/v1/admin/onboarding/assist',
        'POST',
        { file: current, instruction: text, content: area.value },
        { timeoutMs: 150000 },
      );
      assistBtn.disabled = false;
      assistBtn.textContent = '让 AI 帮写';
      assistOut.querySelectorAll('.status-box').forEach((n) => n.remove());
      if (!r.ok || r.data?.ok === false || !r.data?.text) {
        assistOut.insertBefore(statusBox('err', `帮写没成功：${r.data?.error || r.error || '未知原因'}`), assistPre);
        return;
      }
      lastResult = r.data.text;
      assistPre.textContent = lastResult;
      assistPre.style.display = '';
      assistActions.style.display = '';
    });
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(lastResult);
      copyBtn.textContent = ok ? '已复制' : '复制失败';
      setTimeout(() => {
        copyBtn.textContent = '一键复制结果';
      }, 1500);
    });
    insertBtn.addEventListener('click', () => {
      if (!lastResult) return;
      const cur = area.value;
      area.value = cur.trim() ? `${cur.replace(/\s+$/, '')}\n\n${lastResult}` : lastResult;
      drafts[current] = area.value;
      dirty.add(current);
      saveMsg.textContent = '已转入当前文档（记得保存）';
    });

    drawTabs();
    await loadDoc(current);
  };

  showModal();
}
