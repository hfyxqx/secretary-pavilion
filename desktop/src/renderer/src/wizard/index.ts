import { api, el } from '../shared.js';
import { fetchStatus, ghostButton, stopPoll, type SetupStatus, type WizardCtx } from './run.js';
import { renderStepIntro } from './stepIntro.js';
import { renderStepModel } from './stepModel.js';
import { renderStepEngineSelect } from './stepConsciousness.js';
import { renderStepEngineView } from './stepEngine.js';
import { renderStepImport } from './stepImport.js';
import { renderStepConnect } from './stepConnect.js';

const STEPS = [
  { key: 'intro', title: 'TA是什么' },
  { key: 'model', title: '接入模型 API' },
  { key: 'consciousness', title: '意识引擎' },
  { key: 'engineView', title: '核心文档与流程' },
  { key: 'import', title: '导入已有意识' },
  { key: 'connect', title: '连接第一台 agent' },
] as const;

function guessState(status: SetupStatus | null): { firstEnd?: string; secondEnd?: string } {
  const online = Object.entries(status?.ends || {})
    .filter(([, e]) => e.online)
    .map(([id]) => id);
  const captures = Object.keys(status?.captureEnds || {});
  const first = online[0] || captures[0];
  const second = online.find((id) => id !== first) || captures.find((id) => id !== first);
  return { firstEnd: first, secondEnd: second };
}

export async function renderWizard(
  main: HTMLElement,
  onDone: (next?: { page?: string; testbench?: boolean }) => void,
): Promise<void> {
  document.body.classList.add('wizard-mode');
  stopPoll();

  const status = await fetchStatus();
  const cfg = await api('/v1/admin/setup/client-config');
  const stepsFlags: Record<string, boolean> = { ...(status?.setup.steps || {}) };
  let current = STEPS.findIndex((s) => !stepsFlags[s.key]);
  if (current === -1) current = 0;
  let maxVisited = Math.max(0, current);

  const exitWizard = (): void => {
    sessionStorage.setItem('sp.wizard.paused', '1');
    stopPoll();
    document.body.classList.remove('wizard-mode');
    onDone({ page: 'overview' });
  };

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
      maxVisited = Math.max(maxVisited, current);
      void draw();
    },
    goTo: (key) => {
      const idx = STEPS.findIndex((s) => s.key === key);
      if (idx >= 0) {
        current = idx;
        maxVisited = Math.max(maxVisited, current);
        void draw();
      }
    },
    refreshStatus: fetchStatus,
    onDone,
    exit: exitWizard,
  };

  function updateFooter(): void {
    footer.replaceChildren();
    const track = el('div', { class: 'progress-track' });
    STEPS.forEach((s, i) => {
      const reachable = i <= maxVisited || stepsFlags[s.key];
      const seg = el('span', {
        class: `progress-seg ${i < current ? 'done' : i === current ? 'current' : ''}`,
        title: reachable ? `跳到第 ${i + 1} 步：${s.title}` : s.title,
      });
      if (reachable) {
        seg.style.cursor = 'pointer';
        seg.addEventListener('click', () => {
          current = i;
          maxVisited = Math.max(maxVisited, current);
          void draw();
        });
      }
      track.appendChild(seg);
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
    const key = STEPS[current].key;
    const right = el('div', { class: 'row', style: 'margin-left:auto;gap:6px' });
    if (key !== 'intro') {
      const skip = ghostButton(key === 'connect' ? '先不接，进入管理台' : '跳过此步');
      skip.addEventListener('click', async () => {
        skip.disabled = true;
        try {
          if (key === 'connect') {
            await api('/v1/admin/setup', 'POST', { steps: { ...stepsFlags, connect: true }, completed: true });
            sessionStorage.removeItem('sp.wizard.paused');
            stopPoll();
            document.body.classList.remove('wizard-mode');
            onDone({ page: 'overview' });
            return;
          }
          await api('/v1/admin/setup', 'POST', { steps: { [key]: true } });
          stepsFlags[key] = true;
          current = Math.min(current + 1, STEPS.length - 1);
          maxVisited = Math.max(maxVisited, current);
          void draw();
        } finally {
          skip.disabled = false;
        }
      });
      right.appendChild(skip);
    }
    const exitBtn = ghostButton('退出引导，先逛管理台');
    exitBtn.addEventListener('click', exitWizard);
    right.appendChild(exitBtn);
    meta.appendChild(right);
    footer.appendChild(meta);
  }

  async function draw(): Promise<void> {
    stopPoll();
    layout.classList.remove('wide');
    const fresh = await fetchStatus();
    if (fresh) Object.assign(stepsFlags, fresh.setup.steps);
    updateFooter();
    const key = STEPS[current].key;
    if (key === 'intro') renderStepIntro(ctx);
    else if (key === 'model') renderStepModel(ctx);
    else if (key === 'consciousness') void renderStepEngineSelect(ctx);
    else if (key === 'engineView') void renderStepEngineView(ctx);
    else if (key === 'import') renderStepImport(ctx);
    else renderStepConnect(ctx);
  }

  await draw();
}
