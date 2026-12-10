import { api, el, esc, getSettings, saveSettings, updateConnState } from './shared.js';
import { renderWizard } from './wizard/index.js';
import { renderConfig, renderOverview } from './views_basic.js';
import { renderAccessPage } from './views_access.js';
import { renderConsciousness } from './views_consciousness.js';
import { renderIdentity, renderMemory, renderPrompts, renderSessions } from './views_data.js';

type ViewKey = 'overview' | 'consciousness' | 'sessions' | 'identity' | 'memory' | 'prompts' | 'access' | 'settings';

const VIEWS: Record<ViewKey, (main: HTMLElement) => Promise<void>> = {
  overview: renderOverview,
  consciousness: renderConsciousness,
  sessions: renderSessions,
  identity: renderIdentity,
  memory: renderMemory,
  prompts: renderPrompts,
  access: renderAccessPage,
  settings: renderConfig,
};

const NAV_LABELS: Record<ViewKey, string> = {
  overview: '概览',
  consciousness: '智能体意识',
  sessions: '对话记录',
  identity: '人格与身份',
  memory: '记忆',
  prompts: '统一提示词',
  access: '远程访问',
  settings: '设置',
};

function nav(view: ViewKey): void {
  const main = document.getElementById('main');
  if (!main) return;
  document.body.classList.remove('wizard-mode');
  for (const btn of document.querySelectorAll('#nav button')) {
    btn.classList.toggle('active', (btn as HTMLElement).dataset.view === view);
  }
  main.replaceChildren();
  VIEWS[view](main).catch((e) => {
    main.replaceChildren();
    const box = el('div', { class: 'empty' }, esc(`页面加载失败：${e instanceof Error ? e.message : String(e)}`));
    main.appendChild(box);
  });
}

function renderSidebar(): void {
  const navEl = document.getElementById('nav');
  if (!navEl) return;
  navEl.replaceChildren();
  for (const key of Object.keys(NAV_LABELS) as ViewKey[]) {
    const btn = el('button', { 'data-view': key }, NAV_LABELS[key]);
    navEl.appendChild(btn);
  }
}

function bootScreen(title: string, detail: string, retry?: () => void): HTMLElement {
  const wrap = el('div', { class: 'boot-screen' });
  wrap.appendChild(el('div', { class: 'title' }, esc(title)));
  wrap.appendChild(el('div', {}, esc(detail)));
  if (retry) {
    const btn = el('button', { class: 'btn', style: 'margin-top:8px' }, '重试');
    btn.addEventListener('click', retry);
    wrap.appendChild(btn);
  }
  return wrap;
}

function tokenScreen(): HTMLElement {
  const wrap = el('div', { class: 'boot-screen' });
  wrap.appendChild(el('div', { class: 'title' }, '需要访问口令'));
  wrap.appendChild(el('div', {}, '本机窗口应能自动读取口令；如果没有自动进入，把「远程访问」里生成的口令粘贴到这里。'));
  const input = el('input', { type: 'password', placeholder: '粘贴访问口令', style: 'max-width:320px;text-align:center' });
  input.value = getSettings().token || '';
  wrap.appendChild(input);
  const btn = el('button', { class: 'btn', style: 'margin-top:6px' }, '连接');
  wrap.appendChild(btn);
  const submit = () => {
    saveSettings({ token: input.value.trim() });
    void boot(true);
  };
  btn.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') submit();
  });
  return wrap;
}

let navBound = false;

async function boot(autoTokenTried = false): Promise<void> {
  const main = document.getElementById('main');
  if (!main) return;
  stopExistingPoll();
  document.body.classList.add('wizard-mode');
  main.replaceChildren(bootScreen('正在连接代理…', '稍等片刻'));
  updateConnState();

  const health = await api('/v1/health');
  if (!health.ok) {
    main.replaceChildren(
      bootScreen(
        '代理还没有启动',
        '请双击桌面上的「Intelligent Proxy」图标启动本地服务，然后再点重试。',
        () => void boot(),
      ),
    );
    return;
  }

  const setup = await api<{ setup: { completed: boolean } }>('/v1/admin/setup');
  if (!setup.ok) {
    if (setup.status === 401) {
      if (!autoTokenTried) {
        const local = await window.intelligentProxy.getLocalToken();
        if (local) {
          saveSettings({ token: local });
          return boot(true);
        }
      }
      main.replaceChildren(tokenScreen());
      return;
    }
    main.replaceChildren(bootScreen('连接异常', setup.error || '无法读取初始化状态', () => void boot()));
    return;
  }

  if (!setup.data?.setup?.completed) {
    renderSidebar();
    await renderWizard(main, () => void boot());
    return;
  }

  document.body.classList.remove('wizard-mode');
  renderSidebar();
  if (!navBound) {
    navBound = true;
    document.getElementById('nav')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('button');
      const view = btn?.dataset.view as ViewKey | undefined;
      if (view && VIEWS[view]) nav(view);
    });
  }
  nav('overview');
}

// 切到引导时停掉引导页的内部轮询（renderWizard 自身管理）
function stopExistingPoll(): void {
  void import('./wizard/run.js').then((m) => m.stopPoll());
}

window.addEventListener('intelligent-proxy:open-wizard', () => void boot());
void boot();
