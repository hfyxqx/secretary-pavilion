import { api, el } from '../shared.js';
import { mountAccessPanel } from '../views_access.js';
import { bigButton, fetchStatus, ghostButton, markStep, stopPoll, stepActions, type SetupStatus, type WizardCtx } from './run.js';
import { renderStepModel } from './stepModel.js';
import { renderStepConsciousness } from './stepConsciousness.js';
import { renderStepConnect } from './stepConnect.js';
import { renderReviewStep, renderStepPrompt } from './stepPrompt.js';

const STEPS = [
  { key: 'model', title: '接入模型' },
  { key: 'consciousness', title: '智能体意识' },
  { key: 'end1', title: '连上第一只手' },
  { key: 'capture', title: '看看它发来的内容' },
  { key: 'review', title: '挑出要保存的部分' },
  { key: 'hand', title: '把它收为一只手' },
  { key: 'end2', title: '第二只手（可选）' },
  { key: 'remote', title: '出门也能连上' },
  { key: 'done', title: '完成' },
] as const;

type StepKey = (typeof STEPS)[number]['key'];

function guessState(status: SetupStatus | null): { firstEnd?: string; secondEnd?: string } {
  const online = Object.entries(status?.ends || {})
    .filter(([, e]) => e.online)
    .map(([id]) => id);
  const captures = Object.keys(status?.captureEnds || {});
  const first = online[0] || captures[0];
  const second = online.find((id) => id !== first) || captures.find((id) => id !== first);
  return { firstEnd: first, secondEnd: second };
}

export async function renderWizard(main: HTMLElement, onDone: () => void): Promise<void> {
  document.body.classList.add('wizard-mode');
  stopPoll();

  const status = await fetchStatus();
  const cfg = await api('/v1/admin/setup/client-config');
  const stepsFlags: Record<string, boolean> = { ...(status?.setup.steps || {}) };
  let current = STEPS.findIndex((s) => s.key !== 'done' && !stepsFlags[s.key]);
  if (current === -1) current = STEPS.length - 1;

  const layout = el('div', { class: 'wizard-wrap' });
  const panel = el('div', { class: 'step-panel' });
  const footer = el('div', { class: 'wizard-footer' });
  layout.appendChild(panel);
  layout.appendChild(footer);
  main.replaceChildren(layout);

  const ctx: WizardCtx = {
    panel,
    clientCfg: cfg.data || { baseUrl: '', chatEndpoint: '', token: '' },
    state: guessState(status),
    goNext: (steps = 1) => {
      current = Math.min(current + steps, STEPS.length - 1);
      void draw();
    },
    goTo: (key) => {
      const idx = STEPS.findIndex((s) => s.key === key);
      if (idx >= 0) {
        current = idx;
        void draw();
      }
    },
    refreshStatus: fetchStatus,
  };

  function updateFooter(): void {
    footer.replaceChildren();
    const track = el('div', { class: 'progress-track' });
    STEPS.forEach((s, i) => {
      track.appendChild(el('span', { class: `progress-seg ${i < current ? 'done' : i === current ? 'current' : ''}` }));
    });
    footer.appendChild(track);
    const meta = el('div', { class: 'progress-meta' });
    const back = ghostButton('上一步');
    back.style.visibility = current > 0 ? 'visible' : 'hidden';
    back.addEventListener('click', () => {
      current = Math.max(0, current - 1);
      void draw();
    });
    meta.appendChild(back);
    meta.appendChild(el('span', {}, `第 ${current + 1} 步 / 共 ${STEPS.length} 步 · ${STEPS[current].title}`));
    footer.appendChild(meta);
  }

  async function draw(): Promise<void> {
    stopPoll();
    const fresh = await fetchStatus();
    if (fresh) Object.assign(stepsFlags, fresh.setup.steps);
    updateFooter();
    const key = STEPS[current].key;
    if (key === 'model') renderStepModel(ctx);
    else if (key === 'consciousness') void renderStepConsciousness(ctx);
    else if (key === 'end1') renderStepConnect(ctx, 'first');
    else if (key === 'capture') renderStepPrompt(ctx);
    else if (key === 'review') renderReviewStep(ctx);
    else if (key === 'hand') renderStepHand(ctx);
    else if (key === 'end2') renderStepConnect(ctx, 'second');
    else if (key === 'remote') renderStepRemote(ctx);
    else renderDone(ctx, onDone);
  }

  function renderStepRemote(c: WizardCtx): void {
    const p = c.panel;
    p.replaceChildren();
    p.appendChild(el('h2', { class: 'step-title' }, '出门也能连上'));
    p.appendChild(
      el(
        'p',
        { class: 'step-lead' },
        '不在家也想用？代理可以内置 Tailscale（推荐），或用 Cloudflare 开一个临时公网地址。先开一种，或者直接跳过，之后在管理台里随时再开。',
      ),
    );
    const host = el('div');
    p.appendChild(host);
    void mountAccessPanel(host);
    const skip = ghostButton('先跳过');
    const done = bigButton('这一步完成了');
    const actions = stepActions(done, skip);
    p.appendChild(actions);
    const finish = async () => {
      await markStep({ remote: true });
      c.goNext();
    };
    done.addEventListener('click', () => void finish());
    skip.addEventListener('click', () => void finish());
  }

  function renderStepHand(c: WizardCtx): void {
    const p = c.panel;
    p.replaceChildren();
    p.appendChild(el('h2', { class: 'step-title' }, '把它收为一只手'));
    const lead = el(
      'p',
      { class: 'step-lead' },
      '这台 agent 软件从现在起就是代理的一只手：你确认保留的技能、运行环境与工具约定，会增量并入代理的统一提示词——已有的内容一字不动，只加入这只手的资料。',
    );
    p.appendChild(lead);

    const preview = el('div', { class: 'pre', style: 'max-height:280px' });
    preview.textContent = '还没有统一提示词。点下面的按钮开始。';
    p.appendChild(preview);

    const genBtn = bigButton('把它收为一只手');
    const regenBtn = ghostButton('重新并入');
    regenBtn.style.display = 'none';
    const actions = stepActions(genBtn, regenBtn);
    p.appendChild(actions);

    const finish = async () => {
      const isSecondHand = Boolean(c.state.secondEnd && c.state.firstEnd === c.state.secondEnd);
      if (isSecondHand) {
        await markStep({ hand: true, end2: true });
        c.goTo('remote');
      } else {
        await markStep({ hand: true });
        c.goNext();
      }
    };

    const ensureNext = (): void => {
      if (actions.querySelector('.next-btn')) return;
      const next = bigButton('下一步');
      next.classList.add('next-btn');
      next.addEventListener('click', () => void finish());
      actions.appendChild(next);
    };

    const loadPreview = async (): Promise<boolean> => {
      const info = await api('/v1/admin/prompts');
      const unified = info.data?.unified || '';
      preview.textContent = unified || '还没有统一提示词。点下面的按钮开始。';
      const cap = c.state.firstEnd ? info.data?.captures?.[c.state.firstEnd] : null;
      if (cap?.software) {
        lead.textContent = `这台「${cap.software}」从现在起就是代理的一只手：你确认保留的技能、运行环境与工具约定，会增量并入代理的统一提示词——已有的内容一字不动，只加入这只手的资料。`;
      }
      return Boolean(unified);
    };

    const generate = async (btn: HTMLButtonElement) => {
      btn.disabled = true;
      btn.textContent = '并入中…';
      const r = await api('/v1/admin/prompts/unify', 'POST');
      btn.disabled = false;
      btn.textContent = '把它收为一只手';
      if (!r.ok) {
        preview.textContent = `并入失败：${r.error || '未知原因'}`;
        return;
      }
      const has = await loadPreview();
      if (!has) return;
      regenBtn.style.display = '';
      ensureNext();
    };

    genBtn.addEventListener('click', () => void generate(genBtn));
    regenBtn.addEventListener('click', () => void generate(regenBtn));

    void loadPreview().then((has) => {
      if (has) {
        genBtn.textContent = '重新并入这只手';
        ensureNext();
      }
    });
  }

  function renderDone(c: WizardCtx, done: () => void): void {
    const p = c.panel;
    p.replaceChildren();
    const hero = el('div', { class: 'done-hero' });
    hero.appendChild(el('div', { class: 'big' }, '✓'));
    hero.appendChild(el('h2', { class: 'step-title', style: 'margin:0' }, '代理已就位'));
    hero.appendChild(
      el(
        'p',
        { class: 'step-lead', style: 'margin-top:10px' },
        '现在你可以在任意一端和它聊天。会话、记忆和提示词都由代理统一管理，两边看到的是同一个它。',
      ),
    );
    p.appendChild(hero);

    const actions = stepActions();
    const enter = bigButton('进入管理台');
    actions.appendChild(enter);
    p.appendChild(actions);

    enter.addEventListener('click', async () => {
      enter.disabled = true;
      enter.textContent = '正在进入…';
      stopPoll();
      await markStep({}, true);
      document.body.classList.remove('wizard-mode');
      done();
    });

    const back = el('div', { class: 'row', style: 'margin-top:14px' });
    const reopen = ghostButton('返回修改某一步');
    back.appendChild(reopen);
    p.appendChild(back);
    reopen.addEventListener('click', () => {
      current = 0;
      void draw();
    });
  }

  await draw();
}
