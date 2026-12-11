import { api, el, esc } from '../shared.js';
import { bigButton, markStep, statusBox, stepActions, type WizardCtx } from './run.js';

interface EngineInfo {
  id?: string;
  label?: string;
  ready: boolean;
  error?: string;
  details?: Record<string, any>;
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

interface ConsciousnessData {
  provider?: string;
  config?: { mem0?: { baseUrl?: string } };
  preview?: string;
  info?: EngineInfo;
  maintenance?: { schedule?: { times?: { tidy?: string; index?: string; dream?: string }; db?: { ready?: boolean } } };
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
    id: 'builtin',
    title: '内置意识',
    badge: '默认自带 · 整套机制',
    desc: '秘书阁自带的完整意识：核心文档 + 每日记忆 + 项目档案 + 知识库；SQLite 是权威层，Obsidian 知识库是镜像层，夜间三条任务自动同步与整理。',
  },
  {
    id: 'mem0',
    title: 'Mem0',
    badge: '记忆服务（可选）',
    desc: '人格与知识库仍由本地提供；记忆的写入与检索交给 Mem0 服务，本地的夜间整理回路不启用。',
  },
];

export async function renderStepConsciousness(ctx: WizardCtx): Promise<void> {
  const p = ctx.panel;
  const data = await api<ConsciousnessData>('/v1/admin/consciousness');
  const cons = data.data?.config || {};
  const initial = data.data?.provider || 'builtin';
  const schedule = data.data?.maintenance?.schedule || {};

  let provider = initial === 'mem0' ? 'mem0' : 'builtin';
  let mem0Base = String(cons.mem0?.baseUrl || '');

  const mem0Extra = (): HTMLElement => {
    const extra = el('div', { class: 'ec-extra' });
    extra.appendChild(el('label', {}, 'Mem0 服务地址'));
    const baseIn = el('input', { placeholder: 'http://127.0.0.1:18888' });
    baseIn.value = mem0Base;
    baseIn.addEventListener('input', () => {
      mem0Base = baseIn.value;
    });
    extra.appendChild(baseIn);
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
    if (card.id === 'mem0' && selected) node.appendChild(mem0Extra());
    const select = (): void => {
      if (provider === card.id) return;
      provider = card.id;
      drawCards();
    };
    node.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.ec-extra')) return;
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
    p.appendChild(el('h2', { class: 'step-title' }, '先确认秘书阁的「意识」'));
    p.appendChild(
      el(
        'p',
        { class: 'step-lead' },
        '意识是核心文档与记忆机制的合称，决定它是谁、记得什么。默认使用内置整套机制；接好之后，你会先看到这份意识的全面信息，再决定用不用。',
      ),
    );

    for (const card of CARDS) p.appendChild(makeCard(card));

    const resultBox = el('div');
    p.appendChild(resultBox);

    const attachBtn = bigButton('检查并接入');
    p.appendChild(stepActions(attachBtn));

    attachBtn.addEventListener('click', async () => {
      resultBox.replaceChildren();
      if (provider === 'mem0' && !mem0Base.trim()) {
        resultBox.appendChild(statusBox('err', '请填写 Mem0 服务地址'));
        return;
      }
      attachBtn.disabled = true;
      attachBtn.textContent = '检查中…';
      const r = await api<ProbeResult>('/v1/admin/consciousness/test', 'POST', {
        provider,
        baseUrl: mem0Base.trim(),
      });
      attachBtn.disabled = false;
      attachBtn.textContent = '检查并接入';
      if (!r.ok) {
        resultBox.appendChild(statusBox('err', r.error || '检查失败'));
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

  const logicRows = (prov: string): Array<[string, string, string]> => {
    if (prov === 'mem0') {
      return [
        ['每轮对话后', '写入 Mem0', '把这一轮的对话交给 Mem0 服务，由它自己抽取与保存。'],
        ['维护', '由 Mem0 负责', '秘书阁不在本地写笔记、也不做夜间整理；核心文档仍由本地提供。'],
        ['每次对话开始', '回忆注入', '向 Mem0 检索相关记忆注入上下文；Mem0 不可用时退回本地笔记检索。'],
      ];
    }
    return [
      ['每轮对话后', '收录要点', '代理从这一轮对话里挑出值得记住的（偏好、身份事实、重要决定、进行中的事项），追加到当天的每日笔记；同时把对话事件写入 SQLite 权威层。'],
      [
        `夜间 ${schedule.times?.tidy || '23:00'} / ${schedule.times?.index || '23:15'} / ${schedule.times?.dream || '23:30'}`,
        '三条同步任务',
        '会话整理：把未归档对话导出为知识库「20-对话」的 md；重建索引：把意识根与知识库增量分块入 SQLite；整理提升：读最近几天每日笔记，按规则改写 MEMORY / USER 并写入 DREAMS 日志。',
      ],
      ['每次对话开始', '回忆注入', 'SQLite 索引检索 + 每日笔记词频检索合并，取最相关的前几条拼进上下文。'],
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
    const changeBtn = bigButton('更换引擎');
    changeBtn.style.marginLeft = 'auto';
    head.appendChild(changeBtn);
    wrap.appendChild(head);
    wrap.appendChild(
      el(
        'p',
        { class: 'step-lead', style: 'margin:8px 0 16px' },
        '下面是它的全面信息：先检查核心文档是否准确、完整，再了解之后的记忆怎么维护。',
      ),
    );

    const d = info.details || {};
    const chips = el('div', { class: 'row', style: 'margin-bottom:14px' });
    if (typeof d.persona === 'number') chips.appendChild(el('span', { class: 'tag' }, `人格 ${d.persona} 份`));
    if (typeof d.daily === 'number') chips.appendChild(el('span', { class: 'tag' }, `每日记忆 ${d.daily} 篇`));
    if (typeof d.projects === 'number') chips.appendChild(el('span', { class: 'tag' }, `项目档案 ${d.projects} 篇`));
    if (typeof d.kb === 'number') chips.appendChild(el('span', { class: 'tag' }, `知识库 ${d.kb} 篇`));
    if (typeof d.indexChunks === 'number') chips.appendChild(el('span', { class: 'tag' }, `索引 ${d.indexChunks} 块`));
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
          } else {
            bodyBox.appendChild(el('div', { class: 'muted', style: 'font-size:12px;line-height:1.7' }, '这份文档现在为空，可以接入后在管理台里补上。'));
          }
        }
      });
      docCard.appendChild(rowWrap);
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
    wrap.appendChild(flowCard);

    const errBox = el('div');
    wrap.appendChild(errBox);

    const useBtn = bigButton('就用这个意识');
    wrap.appendChild(stepActions(useBtn));

    changeBtn.addEventListener('click', () => drawCards());
    useBtn.addEventListener('click', async () => {
      useBtn.disabled = true;
      useBtn.textContent = '保存中…';
      const patch: any = {
        consciousness: {
          provider: prov,
          mem0: { baseUrl: mem0Base.trim() },
        },
      };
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
