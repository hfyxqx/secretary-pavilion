import { el, esc } from '../shared.js';
import { bigButton, ghostButton, markStep, type WizardCtx } from './run.js';

const FLOW: Array<{ icon: string; title: string; desc: string; time: string; prep?: string }> = [
  {
    icon: '⚡',
    title: '接入模型 API',
    desc: '填一个真实可用的模型服务作为默认主 API；这就是代理思考用的大脑，之后可随时换。',
    time: '约 2–3 分钟',
    prep: '模型服务地址、密钥、模型名（也可以先跳过）',
  },
  {
    icon: '◈',
    title: '意识引擎与核心文档',
    desc: '默认用内置引擎；先导入旧助手记忆或从头编写核心文档，再看这个引擎的文档状态与运行流程。',
    time: '约 1–2 分钟',
    prep: '可选：本机已有的 agent 软件',
  },
  {
    icon: '⌁',
    title: '连接第一台 agent',
    desc: '为你常用的 agent 生成专属连接和专属密钥，填进客户端就能用；也可以先不接。',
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
  p.appendChild(el('h2', { class: 'step-title' }, 'TA是什么 · 先花一分钟看懂'));
  p.appendChild(
    el(
      'p',
      { class: 'step-lead' },
      '秘书阁是夹在你常用的客户端和模型 API 之间的「代理」：客户端和模型都不用换；手机、电脑共用同一份人格、记忆和知识库。',
    ),
  );

  const diagram = el('div', { class: 'intro-diagram' });
  const node = (title: string, sub: string) => {
    const box = el('div', { class: 'intro-node' });
    box.appendChild(el('div', { class: 'intro-node-title' }, esc(title)));
    box.appendChild(el('div', { class: 'intro-node-sub' }, esc(sub)));
    return box;
  };
  diagram.appendChild(node('你的客户端', '手机 / 电脑上的 agent'));
  diagram.appendChild(el('div', { class: 'intro-arrow' }, '→'));
  diagram.appendChild(node('秘书阁代理', '人格 · 记忆 · 知识库 · 工具路由'));
  diagram.appendChild(el('div', { class: 'intro-arrow' }, '→'));
  diagram.appendChild(node('模型 API', 'DeepSeek / OpenAI 兼容等'));
  p.appendChild(diagram);
  p.appendChild(
    el(
      'div',
      { class: 'muted', style: 'font-size:12px;margin:8px 0 14px;line-height:1.7' },
      esc('以前：客户端直接连模型，每个软件各聊各的，换个设备就失忆。现在：都先经过秘书阁，聊过的事、学到的知识自动沉淀下来，下次谁接上都记得。'),
    ),
  );

  p.appendChild(el('h3', { style: 'margin:0 0 8px;font-size:13px' }, '接下来要做的（每步都能跳过，随时可以先逛管理台）'));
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
  summary.appendChild(el('span', { class: 'tag ok' }, '全程约 6–9 分钟'));
  summary.appendChild(el('span', { class: 'muted', style: 'font-size:12px' }, '所有配置只保存在本机；之后随时能在「设置」里重看引导。'));
  p.appendChild(summary);

  const actions = el('div', { class: 'step-actions' });
  const start = bigButton('开始设置');
  const browse = ghostButton('先逛管理台');
  actions.appendChild(browse);
  actions.appendChild(start);
  p.appendChild(actions);
  start.addEventListener('click', async () => {
    start.disabled = true;
    await markStep({ intro: true });
    ctx.goNext();
  });
  browse.addEventListener('click', () => ctx.exit());
}
