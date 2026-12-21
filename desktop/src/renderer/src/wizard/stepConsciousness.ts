import { api, el, esc } from '../shared.js';
import { bigButton, markStep, statusBox, stepActions, type WizardCtx } from './run.js';

interface EngineInfo {
  id?: string;
  label?: string;
  ready: boolean;
  error?: string;
  details?: Record<string, any>;
}

interface ProbeResult {
  ok: boolean;
  info?: EngineInfo;
  docs?: Array<Record<string, any>>;
  environment?: string;
  error?: string;
}

interface ConsciousnessData {
  provider?: string;
  config?: { mem0?: { baseUrl?: string } };
}

const CARDS: Array<{ id: string; title: string; badge: string; desc: string }> = [
  {
    id: 'builtin',
    title: '内置引擎',
    badge: '默认自带 · 整套机制',
    desc: '秘书阁自带的整套机制：核心文档 + 每日记忆 + 项目档案 + 知识库；SQLite 是权威层，Obsidian 知识库是镜像层，夜间定时任务自动同步与整理。',
  },
  {
    id: 'mem0',
    title: 'Mem0',
    badge: '记忆服务（可选）',
    desc: '人格与知识库仍由本地提供；记忆的写入与检索交给 Mem0 服务，本地的夜间整理回路不启用。',
  },
];

export async function renderStepEngineSelect(ctx: WizardCtx): Promise<void> {
  const p = ctx.panel;
  const data = await api<ConsciousnessData>('/v1/admin/consciousness');
  const cons = data.data?.config || {};
  const initial = data.data?.provider || 'builtin';

  let provider = ctx.state.engine?.provider || (initial === 'mem0' ? 'mem0' : 'builtin');
  let mem0Base = ctx.state.engine?.mem0Base || String(cons.mem0?.baseUrl || '');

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
    p.appendChild(el('h2', { class: 'step-title' }, '先确认秘书阁的「意识引擎」'));
    p.appendChild(
      el(
        'p',
        { class: 'step-lead' },
        '意识引擎是承载核心文档与记忆机制的底座，决定TA记得什么、怎么记。默认用内置整套机制；现在里面还是空的，下一步可以导入旧助手的人格与记忆，或从头编写核心文档。接好之后，再看这个引擎的全面信息。',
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
      ctx.state.engine = {
        provider,
        mem0Base: mem0Base.trim(),
        info,
        docs: r.data?.docs || [],
        environment: r.data?.environment || '',
      };
      await markStep({ consciousness: true });
      ctx.goNext();
    });
  };

  drawCards();
}
