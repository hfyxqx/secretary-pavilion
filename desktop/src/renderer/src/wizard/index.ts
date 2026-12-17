import { api, el } from '../shared.js';
import { fetchStatus, ghostButton, stopPoll, type SetupStatus, type WizardCtx } from './run.js';
import { renderStepIntro } from './stepIntro.js';
import { renderStepModel } from './stepModel.js';
import { renderStepEngineSelect } from './stepConsciousness.js';
import { renderStepEngineView } from './stepEngine.js';
import { renderStepImport } from './stepImport.js';
import { renderStepConnect } from './stepConnect.js';

const STEPS = [
  { key: 'intro', title: '全流程概览' },
  { key: 'model', title: '接入模型 API' },
  { key: 'consciousness', title: '意识引擎' },
  { key: 'engineView', title: '引擎查看' },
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
    onDone,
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
