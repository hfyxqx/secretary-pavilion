import { api, el, esc } from '../shared.js';
import { bigButton, ghostButton, markStep, statusBox, stepActions, type WizardCtx } from './run.js';

interface EngineInfo {
  id?: string;
  label?: string;
  ready: boolean;
  error?: string;
  details?: Record<string, any>;
  personaPreview?: string;
}

interface DocStat {
  file: string;
  chars: number;
  tokens?: number;
  present?: boolean;
  placeholder?: boolean;
  content?: string;
  truncated?: boolean;
}

interface ProbeResult {
  ok: boolean;
  info?: EngineInfo;
  docs?: DocStat[];
  error?: string;
}

interface Maintenance {
  consolidateSupported?: boolean;
  consolidateIntervalMs?: number;
  recallTopK?: number;
}

interface ConsciousnessData {
  provider?: string;
  config?: { layer?: { root?: string }; mem0?: { baseUrl?: string } };
  preview?: string;
  layerProbe?: EngineInfo | null;
  maintenance?: Maintenance;
}

const DOC_NAMES: Record<string, string> = {
  'SOUL.md': '人格',
  'IDENTITY.md': '身份',
  'AGENTS.md': '做事准则',
  'USER.md': '关于你',
  'MEMORY.md': '长期记忆',
  'DREAMS.md': '整理日志',
};

const CARDS: Array<{ id: string; title: string; badge: string; desc: string }> = [
  {
    id: 'layer',
    title: '小墨意识层',
    badge: '只读接入',
    desc: '意识 = 核心文档 + 记忆引擎的合称。直接接入现成的意识层（当下这份叫小墨）：人格、每日记忆、项目档案、知识库全套可用；代理只读，不会改动它。',
  },
  {
    id: 'builtin',
    title: '内置',
    badge: '代理自己维护',
    desc: '不导入现成意识：核心文档与记忆引擎都由代理本地维护，随对话与整理慢慢长出来。',
  },
  {
    id: 'mem0',
    title: 'Mem0',
    badge: '记忆服务',
    desc: '核心文档仍由代理本地提供，记忆引擎换成 Mem0 服务。',
  },
];

export async function renderStepConsciousness(ctx: WizardCtx): Promise<void> {
  const p = ctx.panel;
  const data = await api<ConsciousnessData>('/v1/admin/consciousness');
  const cons = data.data?.config || {};
  const current = data.data?.provider || 'builtin';
  const savedPreview = String(data.data?.preview || '');
  const layerProbe = (data.data?.layerProbe || null) as EngineInfo | null;
  const maintenance = (data.data?.maintenance || {}) as Maintenance;

  let provider = current;
  let autoNote = '';
  if (current === 'builtin' && !savedPreview.trim() && layerProbe?.ready) {
    provider = 'layer';
    autoNote = '检测到本机有「小墨意识层」，已默认选上；想用别的可以直接换。';
  }

  let layerRoot = String(cons.layer?.root || 'G:\\小墨意识层');
  let mem0Base = String(cons.mem0?.baseUrl || '');
  let mem0Key = '';
  let layerCustomOpen = false;

  // ---------- 第一屏：卡片接入 ----------

  const layerExtra = (): HTMLElement => {
    const box = el('div');
    const probeRow = el('div', { class: 'ec-probe' });
    if (layerProbe?.ready) {
      const d = layerProbe.details || {};
      probeRow.appendChild(el('span', { class: 'tag ok' }, '检测到'));
      probeRow.appendChild(el('span', { class: 'tag' }, `人格 ${d.persona ?? 0} 份`));
      probeRow.appendChild(el('span', { class: 'tag' }, `每日记忆 ${d.daily ?? 0} 篇`));
      probeRow.appendChild(el('span', { class: 'tag' }, `项目 ${d.projects ?? 0} 篇`));
      probeRow.appendChild(el('span', { class: 'tag' }, `知识库 ${d.kb ?? 0} 篇`));
    } else {
      probeRow.appendChild(el('span', { class: 'tag off' }, '本机未检测到意识层'));
    }
    box.appendChild(probeRow);
    const toggle = el('button', { class: 'link-toggle', type: 'button' }, layerCustomOpen ? '收起目录设置' : '自定义目录…');
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      layerCustomOpen = !layerCustomOpen;
      drawCards();
    });
    box.appendChild(toggle);
    if (layerCustomOpen) {
      const extra = el('div', { class: 'ec-extra' });
      extra.appendChild(el('label', {}, '意识层目录（只读，代理不会写入）'));
      const input = el('input', { placeholder: 'G:\\小墨意识层' });
      input.value = layerRoot;
      input.addEventListener('input', () => {
        layerRoot = input.value;
      });
      extra.appendChild(input);
      box.appendChild(extra);
    }
    return box;
  };

  const mem0Extra = (): HTMLElement => {
    const extra = el('div', { class: 'ec-extra' });
    extra.appendChild(el('label', {}, 'Mem0 服务地址'));
    const baseIn = el('input', { placeholder: 'http://127.0.0.1:18888' });
    baseIn.value = mem0Base;
    baseIn.addEventListener('input', () => {
      mem0Base = baseIn.value;
    });
    extra.appendChild(baseIn);
    extra.appendChild(el('label', {}, 'Mem0 密钥（可选，留空沿用已保存的）'));
    const keyIn = el('input', { type: 'password', placeholder: '粘贴密钥' });
    keyIn.value = mem0Key;
    keyIn.addEventListener('input', () => {
      mem0Key = keyIn.value;
    });
    extra.appendChild(keyIn);
    return extra;
  };

  const makeCard = (card: (typeof CARDS)[number]): HTMLElement => {
    const selected = provider === card.id;
    const node = el('div', { class: `engine-card${selected ? ' selected' : ''}`, tabindex: '0' });
    const head = el('div', { class: 'ec-head' });
    head.appendChild(el('span', { class: 'ec-dot' }));
    head.appendChild(el('span', { class: 'ec-title' }, esc(card.title)));
    head.appendChild(el('span', { class: 'tag' }, esc(card.badge)));
    if (selected) head.appendChild(el('span', { class: 'ec-sel' }, '✓ 已选'));
    node.appendChild(head);
    node.appendChild(el('div', { class: 'ec-desc' }, esc(card.desc)));
    if (card.id === 'layer') node.appendChild(layerExtra());
    if (card.id === 'mem0' && selected) node.appendChild(mem0Extra());
    const select = (): void => {
      if (provider === card.id) return;
      provider = card.id;
      drawCards();
    };
    node.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.ec-extra') || (e.target as HTMLElement).closest('.link-toggle')) return;
      select();
    });
    node.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !(e.target as HTMLElement).closest('.ec-extra')) {
        e.preventDefault();
        select();
      }
    });
    return node;
  };

  const drawCards = (): void => {
    p.replaceChildren();
    p.appendChild(el('h2', { class: 'step-title' }, '先给小墨装上「自己」'));
    p.appendChild(
      el(
        'p',
        { class: 'step-lead' },
        '意识是核心文档与记忆引擎的合称，决定它是谁、记得什么。挑一个来源接入——接好之后，你会先看到这份意识的全面信息（核心文档是否准确完整、之后的记忆怎么维护），再决定用不用。',
      ),
    );

    for (const card of CARDS) p.appendChild(makeCard(card));

    const resultBox = el('div');
    if (autoNote) resultBox.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:8px' }, esc(autoNote)));
    p.appendChild(resultBox);

    const attachBtn = bigButton('接入这个意识');
    p.appendChild(stepActions(attachBtn));

    attachBtn.addEventListener('click', async () => {
      resultBox.replaceChildren();
      if (provider === 'layer' && !layerRoot.trim()) {
        resultBox.appendChild(statusBox('err', '请填写意识层目录'));
        return;
      }
      if (provider === 'mem0' && !mem0Base.trim()) {
        resultBox.appendChild(statusBox('err', '请填写 Mem0 服务地址'));
        return;
      }
      attachBtn.disabled = true;
      attachBtn.textContent = '接入中…';
      const r = await api<ProbeResult>('/v1/admin/consciousness/test', 'POST', {
        provider,
        root: layerRoot.trim(),
        baseUrl: mem0Base.trim(),
      });
      attachBtn.disabled = false;
      attachBtn.textContent = '接入这个意识';
      if (!r.ok) {
        resultBox.appendChild(statusBox('err', r.error || '接入失败'));
        return;
      }
      const info = (r.data?.info || { ready: false }) as EngineInfo;
      if (!info.ready) {
        resultBox.appendChild(statusBox('err', info.error || '这个引擎现在还不可用'));
        return;
      }
      drawInfo(provider, info, r.data?.docs || []);
    });
  };

  // ---------- 第二屏：接入后的全面信息 ----------

  const logicRows = (prov: string): Array<[string, string, string]> => {
    const minutes = Math.max(1, Math.round((maintenance.consolidateIntervalMs || 0) / 60000));
    const topK = maintenance.recallTopK || 5;
    if (prov === 'layer') {
      return [
        ['每轮对话后', '收录要点', '每轮结束后由代理抽取值得记住的信息（最多 5 条），写进代理自己的本地笔记；不会写回这份意识。'],
        ['不做整理', '整理提升', '人格、每日记忆、项目档案、知识库都由这份意识自己的维护流程管理（直接更新意识层目录），代理只读；代理的本地笔记不做提升，只用于回忆。'],
        ['每次对话开始', '回忆注入', `代理本地笔记 + 意识层（每日 / 项目 / 知识库）一起检索，按相关度合并取前 ${topK} 条拼进上下文。`],
      ];
    }
    if (prov === 'mem0') {
      return [
        ['每轮对话后', '写入 Mem0', '把这一轮的对话交给 Mem0 服务，由它自己抽取与保存。'],
        ['不做整理', '整理提升', '维护由 Mem0 服务负责，代理不在本地写笔记、也不做提升。'],
        ['每次对话开始', '回忆注入', `向 Mem0 检索相关记忆，取前 ${topK} 条注入上下文；Mem0 不可用时退回本地笔记检索。`],
      ];
    }
    return [
      [
        '每轮对话后',
        '收录要点',
        '代理单独请求模型，从这一轮对话里挑出值得记住的（偏好、身份事实、重要决定、进行中的事项），每轮最多 5 条，追加到当天的每日笔记。',
      ],
      [
        `每 ${minutes} 分钟`,
        '整理提升',
        '把最近 2 天的笔记交给模型归类：事件 / 决定 / 稳定事实 → 长期记忆；偏好 / 画像 / 沟通习惯 → 关于你；整理过程 → 整理日志。同一时间只跑一份，不会重复整理。',
      ],
      ['每次对话开始', '回忆注入', `拿用户这句话去每日笔记里检索，最相关的前 ${topK} 条拼进上下文。`],
    ];
  };

  const drawInfo = (prov: string, info: EngineInfo, docs: DocStat[]): void => {
    p.replaceChildren();
    const wrap = el('div', { class: 'screen-fade' });
    p.appendChild(wrap);

    const head = el('div', { class: 'attach-head' });
    head.appendChild(el('span', { class: 'attach-check' }, '✓'));
    head.appendChild(el('h2', { class: 'step-title', style: 'margin:0' }, esc(`已接入：${info.label || prov}`)));
    head.appendChild(el('span', { class: 'tag ok' }, '已就绪'));
    const changeBtn = ghostButton('更换引擎');
    changeBtn.style.marginLeft = 'auto';
    head.appendChild(changeBtn);
    wrap.appendChild(head);
    wrap.appendChild(
      el(
        'p',
        { class: 'step-lead', style: 'margin:8px 0 16px' },
        '下面是它的全面信息：先检查核心文档是否准确、完整，再了解之后的记忆是怎么维护的。',
      ),
    );

    const d = info.details || {};
    const chips = el('div', { class: 'row', style: 'margin-bottom:14px' });
    if (typeof d.persona === 'number') chips.appendChild(el('span', { class: 'tag' }, `人格 ${d.persona} 份`));
    if (typeof d.daily === 'number') chips.appendChild(el('span', { class: 'tag' }, `每日记忆 ${d.daily} 篇`));
    if (typeof d.projects === 'number') chips.appendChild(el('span', { class: 'tag' }, `项目档案 ${d.projects} 篇`));
    if (typeof d.kb === 'number') chips.appendChild(el('span', { class: 'tag' }, `知识库 ${d.kb} 篇`));
    if (chips.children.length) wrap.appendChild(chips);

    const docCard = el('div', { class: 'card' });
    docCard.appendChild(el('h3', { style: 'margin-top:0' }, '核心文档检查'));
    docCard.appendChild(
      el(
        'div',
        { class: 'muted', style: 'font-size:12px;margin-bottom:12px;line-height:1.7' },
        '确认它的核心文档是否准确、完整；点开可以看内容。接入后，完整编辑在管理台的「人格与身份」里。',
      ),
    );

    const bodyByFile = new Map<string, HTMLElement>();
    let openFile = '';
    for (const doc of docs) {
      const rowWrap = el('div', { class: 'doc-row' });
      const main = el('div', { class: 'doc-main' });
      main.appendChild(el('span', { class: 'doc-name' }, esc(DOC_NAMES[doc.file] || doc.file)));
      main.appendChild(el('span', { class: 'muted mono', style: 'font-size:11px' }, esc(doc.file)));
      const empty = !doc.chars || doc.placeholder;
      const statusText = doc.placeholder ? '占位' : doc.present === false ? '缺失' : empty ? '空' : '有内容';
      const statusCls = doc.placeholder || empty || doc.present === false ? '' : 'ok';
      main.appendChild(el('span', { class: `tag ${statusCls}`.trim() }, statusText));
      main.appendChild(el('span', { class: 'doc-size' }, doc.chars ? `约 ${doc.chars} 字 · ${doc.tokens ?? 0} tokens` : '—'));
      rowWrap.appendChild(main);

      const bodyBox = el('div', { class: 'doc-body', style: 'display:none' });
      rowWrap.appendChild(bodyBox);
      bodyByFile.set(doc.file, bodyBox);

      rowWrap.addEventListener('click', () => {
        const show = openFile !== doc.file;
        openFile = show ? doc.file : '';
        for (const [f, box] of bodyByFile) box.style.display = f === openFile ? '' : 'none';
        if (show && !bodyBox.dataset.loaded) {
          bodyBox.dataset.loaded = '1';
          if (doc.content) {
            const pre = el('div', { class: 'pre', style: 'max-height:260px;white-space:pre-wrap' });
            pre.textContent = doc.content;
            bodyBox.appendChild(pre);
            if (doc.truncated) bodyBox.appendChild(el('div', { class: 'muted', style: 'font-size:11.5px;margin-top:6px' }, '内容较长，这里只显示前一部分；完整内容接入后可在管理台查看。'));
          } else if (prov === 'layer') {
            bodyBox.appendChild(el('div', { class: 'muted', style: 'font-size:12px;line-height:1.7' }, '这份意识的核心文档现在是空的或缺失，可以去意识层目录里补上。'));
          } else {
            bodyBox.appendChild(el('div', { class: 'muted', style: 'font-size:12px;line-height:1.7' }, '现在是占位，会随着对话与整理慢慢长出来。'));
          }
        }
      });
      docCard.appendChild(rowWrap);
    }

    const allPlaceholder = prov !== 'layer' && docs.length > 0 && docs.every((x) => x.placeholder || !x.chars);
    if (allPlaceholder) {
      docCard.appendChild(
        el(
          'div',
          { class: 'muted', style: 'font-size:12px;margin-top:10px;line-height:1.7' },
          '内置的人格现在还是占位——它会随着第 4 步筛选与之后的定期整理慢慢长出来。想马上用现成的意识（小墨），可以点右上角「更换引擎」选小墨意识层。',
        ),
      );
    }
    wrap.appendChild(docCard);

    const flowCard = el('div', { class: 'card' });
    flowCard.appendChild(el('h3', { style: 'margin-top:0' }, '接入之后，记忆怎么走'));
    flowCard.appendChild(
      el(
        'div',
        { class: 'muted', style: 'font-size:12px;margin-bottom:12px;line-height:1.7' },
        '以下是它真实的维护逻辑：什么时候触发、具体做什么，数字来自当前配置。',
      ),
    );
    const logicList = el('div', { class: 'logic-list' });
    for (const [when, logicTitle, desc] of logicRows(prov)) {
      const item = el('div', { class: 'logic-item' });
      item.appendChild(el('span', { class: 'logic-when' }, esc(when)));
      const bodyCol = el('div', { class: 'logic-body' });
      bodyCol.appendChild(el('div', { class: 'logic-title' }, esc(logicTitle)));
      bodyCol.appendChild(el('div', { class: 'logic-desc' }, esc(desc)));
      item.appendChild(bodyCol);
      logicList.appendChild(item);
    }
    flowCard.appendChild(logicList);

    const minutes = Math.max(1, Math.round((maintenance.consolidateIntervalMs || 0) / 60000));
    const line = el('div', { class: 'maint-line' });
    let dotCls = 'off';
    let text = '';
    if (prov === 'builtin') {
      const enabled = (maintenance.consolidateIntervalMs || 0) > 0 && maintenance.consolidateSupported !== false;
      dotCls = enabled ? '' : 'warn';
      text = enabled
        ? `自动维护检查通过：整理功能运行中，每 ${minutes} 分钟整理一次`
        : '自动维护检查：整理功能当前是关闭的（间隔为 0），接入后可以在管理台里开启';
    } else if (prov === 'layer') {
      text = '自动维护检查：不适用——整理由这份意识自己的维护流程负责（意识层目录更新即生效），代理只读不改';
    } else {
      text = '自动维护检查：不适用——记忆由 Mem0 服务自行管理与维护';
    }
    line.appendChild(el('span', { class: `maint-dot ${dotCls}`.trim() }));
    line.appendChild(el('span', {}, esc(text)));
    flowCard.appendChild(line);
    wrap.appendChild(flowCard);

    const errBox = el('div');
    wrap.appendChild(errBox);

    const useBtn = bigButton('就用这个意识');
    const actions = stepActions(useBtn);
    wrap.appendChild(actions);

    changeBtn.addEventListener('click', () => drawCards());
    useBtn.addEventListener('click', async () => {
      useBtn.disabled = true;
      useBtn.textContent = '保存中…';
      const patch: any = {
        consciousness: {
          provider: prov,
          layer: { root: layerRoot.trim() },
          mem0: { baseUrl: mem0Base.trim() },
        },
      };
      const key = mem0Key.trim();
      if (key) patch.consciousness.mem0.apiKey = key;
      const r = await api('/v1/admin/config', 'PUT', patch);
      if (!r.ok) {
        useBtn.disabled = false;
        useBtn.textContent = '就用这个意识';
        errBox.replaceChildren(statusBox('err', r.error || '保存失败'));
        return;
      }
      await markStep({ consciousness: true });
      ctx.goNext();
    });
  };

  drawCards();
}
