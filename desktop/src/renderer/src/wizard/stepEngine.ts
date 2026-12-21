import { api, el, esc } from '../shared.js';
import { advanced } from '../ui.js';
import { bigButton, ghostButton, markStep, statusBox, stepActions, type EngineSelection, type WizardCtx } from './run.js';
import {
  renderConversationFlow,
  renderDreamFlow,
  renderEventsFlow,
  renderKnowledgeFlow,
  renderMem0Flow,
  renderSchedulerFlow,
  renderTidyFlow,
} from './flowchart.js';

const DOC_META: Record<string, { label: string; icon: string }> = {
  'SOUL.md': { label: '人格', icon: '♥' },
  'AGENTS.md': { label: '做事准则', icon: '⚑' },
  'USER.md': { label: '关于你', icon: '☺' },
  'MEMORY.md': { label: '长期记忆', icon: '✦' },
  'DREAMS.md': { label: '整理日志', icon: '☾' },
  'tools.md': { label: '软件提示词', icon: '⚙' },
};

interface MaintItem {
  when: string;
  title: string;
  desc: string;
}

interface ConsciousnessData {
  provider?: string;
  config?: {
    mem0?: { baseUrl?: string };
    tidy?: { policy?: string; archiveAfterDays?: number; allowDelete?: boolean };
    schedule?: { tidy?: string; knowledge?: string; dream?: string; health?: string; profile?: string; eventsMinutes?: number; catchUp?: boolean };
    backup?: { everyDays?: number; keep?: number };
  };
  maintenance?: {
    recallTopK?: number;
    schedule?: {
      enabled?: boolean;
      times?: { tidy?: string; index?: string; knowledge?: string; dream?: string; health?: string; profile?: string };
      eventsMinutes?: number;
      catchUp?: boolean;
    };
  };
}

function logicPlan(prov: string, data: ConsciousnessData): { groups: Array<{ title: string; items: MaintItem[] }>; footnotes: string[] } {
  const cons = data.config || {};
  const schedule = data.maintenance?.schedule || {};
  if (prov === 'mem0') {
    return {
      groups: [
        {
          title: '每次对话',
          items: [
            { when: '每轮对话后', title: '写入 Mem0', desc: '把这一轮对话交给 Mem0 服务，由它自己抽取与保存；秘书阁本地不写每日笔记、也不跑夜间整理。' },
            { when: '每次对话开始', title: '回忆注入', desc: '向 Mem0 检索相关记忆注入上下文；Mem0 不可用时退回本地笔记检索。' },
          ],
        },
        {
          title: '仍由本地负责',
          items: [
            { when: '始终', title: '核心文档与知识库', desc: '人格、身份、用户画像等核心文档和知识库仍留在本地，可在管理台「核心文档」里随时查看和编辑。' },
            { when: '随时', title: '换回内置', desc: '想用整套内置引擎时，在管理台「夜间回路与健康」里更换引擎即可。' },
          ],
        },
      ],
      footnotes: ['Mem0 模式不启用本地夜间回路：没有会话整理、整理提升、健康巡检等定时任务。'],
    };
  }
  const tidyAt = schedule.times?.tidy || cons.schedule?.tidy || '23:00';
  const knowledgeAt = schedule.times?.knowledge || schedule.times?.index || cons.schedule?.knowledge || '23:15';
  const dreamAt = schedule.times?.dream || cons.schedule?.dream || '23:30';
  const healthAt = schedule.times?.health || cons.schedule?.health || '08:30';
  const profileAt = schedule.times?.profile || cons.schedule?.profile || 'Sun 22:00';
  const eventsMinutes = Number(schedule.eventsMinutes) || Number(cons.schedule?.eventsMinutes) || 15;
  const catchUp = schedule.catchUp !== undefined ? schedule.catchUp : cons.schedule?.catchUp !== false;
  const recallTopK = Number(data.maintenance?.recallTopK) || 5;
  const backupEveryDays = Number(cons.backup?.everyDays) || 3;
  const backupKeep = Number(cons.backup?.keep) || 5;
  return {
    groups: [
      {
        title: '每次对话',
        items: [
          { when: '每次对话开始', title: '回忆注入', desc: `SQLite 索引检索 + 每日笔记词频检索合并，取最相关的前 ${recallTopK} 条拼进上下文。` },
          { when: '每轮对话后', title: '记录对话', desc: '按会话 id 归并记录（同一会话下的多轮消息/绑定算同一条，不按一句一条）；消息明细写进 SQLite 会话事件，不调模型抽取记忆；用户明说「记住：…」时直接写入长期记忆。' },
        ],
      },
      {
        title: '定时维护（时间与数字来自当前配置）',
        items: [
          { when: `每 ${eventsMinutes} 分钟`, title: '事件消费', desc: '消费新产生的会话事件，更新会话节点与状态记录；失败的事件单独留底，不丢。' },
          { when: tidyAt, title: '会话整理', desc: '按体量与闲置时长把陈旧会话归档（删除前先归档，可恢复）；归档时从整段会话抽取长期记忆（偏好、身份事实、重要决定、进行中的事项）写入每日笔记；main 端与固定会话不动。' },
          { when: knowledgeAt, title: '知识库与索引', desc: '已归档对话导出成知识库「20-对话」的 md；校准注册表与磁盘；增量分块重建索引（关键词 + 向量）。' },
          { when: dreamAt, title: '整理提升', desc: 'Light → REM → Deep 三步整理最近每日笔记：改写长期记忆 MEMORY / USER，并写 DREAMS 日志；动手前先快照核心文档。' },
          { when: healthAt, title: '健康巡检', desc: '只读检查注册表、磁盘、索引与归档是否一致，生成一份巡检报告（只报告，不改数据）。' },
          { when: profileAt, title: '画像回顾', desc: '回顾最近 7 天的每日笔记，更新TA对你的画像（USER.md）。' },
        ],
      },
    ],
    footnotes: [
      `每 ${backupEveryDays} 天自动备份一次状态库与意识数据到数据目录的 backups/，保留最近 ${backupKeep} 份。`,
      catchUp ? '错过时间点也会补：当天稍后启动时按顺序补跑（补跑已开启）。' : '错过时间点不会补跑：需要那个时间点代理正开着（补跑已关闭）。',
    ],
  };
}

async function ensureEngine(ctx: WizardCtx, data: ConsciousnessData): Promise<EngineSelection> {
  if (ctx.state.engine) return ctx.state.engine;
  const provider = data.provider === 'mem0' ? 'mem0' : 'builtin';
  const mem0Base = String(data.config?.mem0?.baseUrl || '');
  const r = await api<{ ok: boolean; info?: EngineSelection['info']; docs?: Array<Record<string, any>>; environment?: string; error?: string }>(
    '/v1/admin/consciousness/test',
    'POST',
    { provider, baseUrl: mem0Base },
  );
  const engine: EngineSelection = {
    provider,
    mem0Base,
    info: r.data?.info || { ready: true },
    docs: r.data?.docs || [],
    environment: r.data?.environment || '',
  };
  ctx.state.engine = engine;
  return engine;
}

export async function renderStepEngineView(ctx: WizardCtx): Promise<void> {
  const p = ctx.panel;
  const wrapEl = p.parentElement;
  wrapEl?.classList.add('wide');
  p.replaceChildren();
  p.appendChild(statusBox('waiting', '正在读取引擎信息…'));

  const [c, cfgRes] = await Promise.all([
    api<ConsciousnessData>('/v1/admin/consciousness'),
    api<{ config?: { maxRounds?: number } }>('/v1/admin/config'),
  ]);
  const data: ConsciousnessData = c.data || {};
  const maxRounds = Number(cfgRes.data?.config?.maxRounds) || 32;
  const engine = await ensureEngine(ctx, data);
  const fresh = await api<{ ok?: boolean; docs?: Array<Record<string, any>>; environment?: string }>(
    '/v1/admin/consciousness/test',
    'POST',
    { provider: engine.provider, baseUrl: engine.mem0Base || '' },
  );
  if (fresh.ok) {
    if (Array.isArray(fresh.data?.docs)) engine.docs = fresh.data.docs;
    if (fresh.data?.environment) engine.environment = fresh.data.environment;
  }
  const prov = engine.provider;
  const docs = engine.docs || [];
  const envText = engine.environment || '';

  p.replaceChildren();
  const wrap = el('div', { class: 'screen-fade' });
  p.appendChild(wrap);

  const errBox = el('div');
  const useBtn = bigButton('就用这个引擎');
  const head = el('div', { class: 'attach-head' });
  head.appendChild(el('span', { class: 'attach-check' }, '✓'));
  head.appendChild(el('h2', { class: 'step-title', style: 'margin:0' }, esc(`已接入：${engine.info?.label || prov}`)));
  head.appendChild(el('span', { class: 'tag ok' }, '已就绪'));
  const changeBtn = ghostButton('更换引擎');
  changeBtn.style.marginLeft = 'auto';
  head.appendChild(changeBtn);
  head.appendChild(useBtn);
  wrap.appendChild(head);
  wrap.appendChild(
    el(
      'p',
      { class: 'step-lead', style: 'margin:8px 0 12px' },
      '下面是你现在（导入或编辑后）的核心文档与之后真实的程序运行流程：核心文档方块一眼看完；想看TA每天怎么照顾自己，再展开下面的运行流程。',
    ),
  );
  wrap.appendChild(errBox);

  const sections = el('div', { class: 'engine-sections' });

  const docCard = el('div', { class: 'card' });
  docCard.appendChild(el('h3', { style: 'margin-top:0' }, '核心文档'));
  const tiles = el('div', { class: 'doc-tiles' });
  for (const doc of docs) {
    const file = String(doc.file || '');
    const meta = DOC_META[file] || { label: file, icon: '▤' };
    const empty = !doc.chars || doc.placeholder;
    const statusText = doc.placeholder ? '占位' : doc.present === false ? '缺失' : empty ? '空' : '有内容';
    const statusCls = doc.placeholder || empty || doc.present === false ? '' : 'ok';
    const tile = el('div', { class: 'doc-tile', title: `${file} · ${statusText}` });
    tile.appendChild(el('div', { class: 'doc-tile-ic' }, meta.icon));
    tile.appendChild(el('div', { class: 'doc-tile-name' }, esc(meta.label)));
    tile.appendChild(el('div', { class: 'doc-tile-file mono' }, esc(file)));
    const row = el('div', { class: 'doc-tile-meta' });
    row.appendChild(el('span', { class: `tag ${statusCls}`.trim() }, statusText));
    if (doc.chars) row.appendChild(el('span', { class: 'doc-tile-size' }, `${doc.chars} 字`));
    tile.appendChild(row);
    tiles.appendChild(tile);
  }
  docCard.appendChild(tiles);

  if (envText) {
    const envBox = el('div', { class: 'env-builtin' });
    const envHead = el('div', { class: 'row', style: 'margin-bottom:6px' });
    envHead.appendChild(el('span', { class: 'tag ok' }, 'AGENTS.md 内置基线 · 只读'));
    envHead.appendChild(el('span', { class: 'muted', style: 'font-size:12px' }, '每轮随 AGENTS.md 注入块拼在自定义准则之前，不写进任何文件'));
    envBox.appendChild(envHead);
    const pre = el('div', { class: 'pre env-pre' });
    pre.textContent = envText;
    envBox.appendChild(pre);
    docCard.appendChild(envBox);
  }

  const flowCard = el('div', { class: 'card flow-card' });
  flowCard.appendChild(el('h3', { style: 'margin-top:0' }, '程序运行流程（分支与循环）'));
  flowCard.appendChild(
    el(
      'div',
      { class: 'muted', style: 'font-size:13px;margin-bottom:12px;line-height:1.75' },
      '这是代码真实的执行路径：实线是正常推进，菱形是判断，虚线是回边 / 循环；阈值与数字来自当前配置。下面按顺序整页滚动查看即可，没有嵌套滚动框。',
    ),
  );
  const stack = el('div', { class: 'flow-stack' });
  if (prov === 'mem0') {
    stack.appendChild(renderMem0Flow());
    stack.appendChild(
      el(
        'div',
        { class: 'status-box waiting', style: 'margin-top:4px' },
        'Mem0 模式没有本地夜间维护回路：事件消费、会话整理、知识维护、梦境、巡检、画像等定时任务都不启用。',
      ),
    );
  } else {
    const schedule = data.maintenance?.schedule || {};
    const eventsMinutes = Number(schedule.eventsMinutes) || Number(data.config?.schedule?.eventsMinutes) || 15;
    const catchUp = schedule.catchUp !== undefined ? schedule.catchUp : data.config?.schedule?.catchUp !== false;
    stack.appendChild(renderConversationFlow(maxRounds));
    stack.appendChild(renderSchedulerFlow(eventsMinutes, catchUp));
    stack.appendChild(renderEventsFlow());
    stack.appendChild(renderTidyFlow(data));
    stack.appendChild(renderDreamFlow(data));
    stack.appendChild(renderKnowledgeFlow());
  }
  flowCard.appendChild(stack);

  sections.appendChild(docCard);
  sections.appendChild(
    el(
      'div',
      { class: 'muted', style: 'font-size:12px;line-height:1.7;margin:2px 0 4px' },
      '会话整理策略（闲置多久归档、哪些会话永不处理）和夜间回路开关 / 时间都可以之后在「夜间回路与健康」页调整，这里先用默认值即可。',
    ),
  );
  const flowAdv = advanced('想了解TA每天怎么照顾自己？展开看运行流程（分支与循环）');
  flowAdv.body.appendChild(flowCard);
  sections.appendChild(flowAdv.root);
  wrap.appendChild(sections);

  changeBtn.addEventListener('click', () => {
    wrapEl?.classList.remove('wide');
    ctx.goTo('consciousness');
  });

  useBtn.addEventListener('click', async () => {
    useBtn.disabled = true;
    useBtn.textContent = '保存中…';
    const r = await api('/v1/admin/config', 'PUT', {
      consciousness: { provider: prov, mem0: { baseUrl: engine.mem0Base || '' } },
    });
    if (!r.ok) {
      useBtn.disabled = false;
      useBtn.textContent = '就用这个引擎';
      errBox.replaceChildren(statusBox('err', r.error || '保存失败'));
      return;
    }
    await markStep({ engineView: true });
    wrapEl?.classList.remove('wide');
    ctx.goNext();
  });
}
