import { el, esc } from '../shared.js';
import { bigButton, markStep, type WizardCtx } from './run.js';

const FLOW: Array<{ icon: string; title: string; desc: string; time: string; prep?: string }> = [
  {
    icon: '◎',
    title: '全流程概览',
    desc: '先看清接下来要做哪几件事、各要多久，方便安排时间。',
    time: '约 1 分钟',
  },
  {
    icon: '⚡',
    title: '接入模型 API',
    desc: '填一个真实可用的模型服务作为默认主 API；想一次多存几个可选「一次性多存几个」。',
    time: '约 2–3 分钟',
    prep: '模型服务地址、密钥、模型名',
  },
  {
    icon: '◈',
    title: '选择意识引擎',
    desc: '决定人格与记忆存在哪：内置整套机制（默认）或 Mem0 记忆服务。',
    time: '约 1 分钟',
  },
  {
    icon: '▦',
    title: '查看核心文档',
    desc: '核心文档方块一眼看完；右侧是它之后怎么自己维护的流程图。',
    time: '约 1 分钟',
  },
  {
    icon: '⇄',
    title: '导入或从头培养意识',
    desc: '可扫描本机已有 agent 软件并导入（展示被改写/脱敏的部分），或从头写核心文档（AI 帮写），也可跳过。',
    time: '约 2–5 分钟',
    prep: '可选：本机已有 agent 软件 / 想让它成为什么',
  },
  {
    icon: '⌁',
    title: '连接第一台 agent',
    desc: '先用局域网连上客户端，试发一条消息截取系统提示词并保存，引导即完成。',
    time: '约 2 分钟',
    prep: '一个 agent 客户端（电脑或手机）',
  },
];

function iconSvg(kind: string): HTMLElement {
  const box = el('span', { class: 'intro-ic' });
  box.textContent = kind;
  return box;
}

export function renderStepIntro(ctx: WizardCtx): void {
  const p = ctx.panel;
  p.replaceChildren();
  p.appendChild(el('h2', { class: 'step-title' }, '第一次使用 · 全流程一览'));
  p.appendChild(
    el(
      'p',
      { class: 'step-lead' },
      '配置过程稍长，但每一步都很短。先花一分钟看完全程与需要提前准备的东西，再开始动手。',
    ),
  );

  const flow = el('div', { class: 'intro-flow' });
  FLOW.forEach((step, i) => {
    const card = el('div', { class: 'intro-step' });
    card.appendChild(el('div', { class: 'intro-rail' }, i === 0 ? '' : '↓'));
    const body = el('div', { class: 'intro-card' });
    const head = el('div', { class: 'intro-head' });
    head.appendChild(el('span', { class: 'intro-num' }, String(i + 1)));
    head.appendChild(iconSvg(step.icon));
    head.appendChild(el('span', { class: 'intro-name' }, esc(step.title)));
    head.appendChild(el('span', { class: 'intro-time' }, esc(step.time)));
    body.appendChild(head);
    body.appendChild(el('div', { class: 'intro-desc' }, esc(step.desc)));
    if (step.prep) body.appendChild(el('div', { class: 'intro-prep' }, `需准备：${step.prep}`));
    card.appendChild(body);
    flow.appendChild(card);
  });
  p.appendChild(flow);

  const summary = el('div', { class: 'intro-summary' });
  summary.appendChild(el('span', { class: 'tag ok' }, '全程约 8–12 分钟'));
  summary.appendChild(el('span', { class: 'muted', style: 'font-size:12px' }, '中途可以随时返回上一步，所有配置都只保存在本机。'));
  p.appendChild(summary);

  const start = bigButton('开始');
  const actions = el('div', { class: 'step-actions' });
  actions.appendChild(start);
  p.appendChild(actions);
  start.addEventListener('click', async () => {
    start.disabled = true;
    await markStep({ intro: true });
    ctx.goNext();
  });
}
