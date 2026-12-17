import { api } from './shared.js';
import { renderNav, pageByKey, isPageKey, type PageKey, type PageOpts } from './nav.js';
import { renderProxyDown, renderNeedToken } from './errors.js';
import { startPolling, stopPolling } from './state.js';
import { modal, toast } from './ui.js';
import { clearDirtyProbe, confirmDiscard, isDirty } from './dirty.js';
import { mountTopbar } from './topbar.js';
import { renderWizard } from './wizard/index.js';
import { stopPoll } from './wizard/run.js';
import { openTestbench } from './testbench.js';
// 副作用导入：在任何页面渲染之前先按已存偏好上好明暗与主题色。
import './theme.js';

let current: PageKey = 'overview';

function mainHost(): HTMLElement {
  const m = document.getElementById('main');
  if (!m) throw new Error('缺少 #main');
  return m;
}

function navHost(): HTMLElement {
  const n = document.getElementById('nav');
  if (!n) throw new Error('缺少 #nav');
  return n;
}

/** 渲染一页；`render` 同步抛错与 Promise 拒绝落到同一条错误路径。 */
async function renderPage(key: PageKey, host: HTMLElement, opts?: PageOpts): Promise<void> {
  try {
    await pageByKey(key).render(host, opts);
  } catch (e) {
    host.replaceChildren();
    const box = document.createElement('div');
    box.className = 'empty';
    box.textContent = `页面加载失败：${e instanceof Error ? e.message : String(e)}`;
    host.appendChild(box);
  }
}

export function go(key: PageKey, opts?: PageOpts): void {
  // 先验 key 再动状态：未知 key 不改 current、不重绘导航、不清空 #main，
  // 也不停当前页的轮询——压根没导航，就不该打断任何东西。
  if (!isPageKey(key)) return;
  // 桥接的旧「远程访问」页自带 3s 轮询，且只有回调返回 true 才会自己停。
  // 不在这里停掉的话，代理挂掉时它会一直空转，还会活过之后每一次导航。
  stopPoll();
  // 干净时同步直接走（不 await）；有没保存的修改才弹确认，用户点了「放弃修改」才导航。
  if (!isDirty()) {
    navigate(key, opts);
    return;
  }
  void confirmDiscard('离开这一页').then((ok) => {
    if (ok) navigate(key, opts);
  });
}

/** 真正换页：清掉上一页的脏探针 → 重绘导航 → 清空内容区 → 渲染新页。 */
function navigate(key: PageKey, opts?: PageOpts): void {
  // 探针必须在新页面开始渲染之前清掉：新页面的 render 会在第一个 await 之前
  // 同步登记自己的探针，放到渲染之后清会把新探针一起抹掉。
  clearDirtyProbe();
  current = key;
  document.body.classList.remove('wizard-mode');
  renderNav(navHost(), current, (k) => go(k));
  const host = mainHost();
  // 每页包一层 .page-enter：换页动画挂在这层上，页面自己拿到的 host 也是它。
  // 引导、代理未启动、口令不对和开机加载屏仍直接用 #main，不套这一层。
  const wrap = document.createElement('div');
  wrap.className = 'page-enter';
  host.replaceChildren(wrap);
  void renderPage(key, wrap, opts);
}

// 页面之间带参数跳转的唯一入口：window.dispatchEvent(
//   new CustomEvent('secretary-pavilion:navigate', { detail: { page: 'memory', file: 'USER.md' } })
// )
window.addEventListener('secretary-pavilion:navigate', (e) => {
  const detail = (e as CustomEvent).detail as { page?: unknown; file?: string; sessionId?: string } | null;
  // 派发方把 page 当普通 string 用，拼错时静默忽略：不改 current、不清空 #main。
  if (!detail || !isPageKey(detail.page)) return;
  go(detail.page, { file: detail.file, sessionId: detail.sessionId });
});

async function boot(autoTokenTried = false, pending?: { page?: string; testbench?: boolean }): Promise<void> {
  let mounted: HTMLElement | null = null;
  try {
    stopPoll();
    stopPolling();
    document.body.classList.add('wizard-mode');
    const host = mainHost();
    mounted = host;
    const loading = document.createElement('div');
    loading.className = 'boot-screen';
    loading.textContent = '正在启动代理…';
    host.replaceChildren(loading);

    // 启动器先拉代理、再拉管理端，端口可能晚几秒才就绪；在 Electron 启动画面里等待并显示进度，
    // 不再让用户去看外部命令行窗口。
    let health = await api('/v1/health', 'GET', undefined, { timeoutMs: 1500 });
    for (let i = 0; i < 15 && !health.ok && health.status !== 401; i += 1) {
      loading.textContent = `正在等待代理就绪…（${i + 1}/15）`;
      await new Promise((r) => setTimeout(r, 700));
      health = await api('/v1/health', 'GET', undefined, { timeoutMs: 1500 });
    }
    if (!health.ok && health.status !== 401) {
      renderProxyDown(host, () => void boot());
      return;
    }

    loading.textContent = '正在读取引导状态…';
    const setup = await api<{ setup: { completed: boolean } }>('/v1/admin/setup');
    if (!setup.ok) {
      if (setup.status === 401) {
        if (!autoTokenTried) {
          const local = await window.secretaryPavilion.getLocalToken();
          if (local) {
            const { saveSettings } = await import('./shared.js');
            saveSettings({ token: local });
            return boot(true);
          }
        }
        renderNeedToken(host, () => void boot(true));
        return;
      }
      renderProxyDown(host, () => void boot());
      return;
    }

    if (!setup.data?.setup?.completed) {
      renderNav(navHost(), current, (k) => go(k));
      await renderWizard(host, (next) => void boot(false, next));
      return;
    }

    document.body.classList.remove('wizard-mode');
    const topbarHost = document.getElementById('topbar');
    if (topbarHost && !topbarHost.dataset.mounted) {
      topbarHost.dataset.mounted = '1';
      mountTopbar(topbarHost, {
        onNavigate: (k) => go(k),
        onRerunWizard: async () => {
          // 重置引导是一次服务端写入，三个入口（顶栏、关于、危险区）必须同一个安全级别：
          // 先过危险确认（取消默认聚焦），用户不点「重新打开引导」就什么都不做。
          const confirmed = await modal({
            title: '重新打开引导？',
            body: '会先把「引导已完成」的标记清掉，然后直接打开分步引导。不会删除任何数据。',
            confirmLabel: '重新打开引导',
            cancelLabel: '取消',
            danger: true,
          });
          if (!confirmed) return;
          // api() 出错时返回 { ok:false, error } 而不抛；桥缺失时又会直接 reject。
          // 两条路径都要落到提示上，且不得再 boot()——否则界面会跳回引导却没人知道为什么。
          try {
            const r = await api('/v1/admin/setup', 'POST', { completed: false });
            if (!r.ok) {
              toast(r.error || '操作失败', { error: true });
              return;
            }
          } catch (e) {
            console.error('重新打开引导失败', e);
            toast('操作失败', { error: true });
            return;
          }
          void boot();
        },
      });
    }
    startPolling();
    if (pending?.page && isPageKey(pending.page)) go(pending.page);
    else go(current);
    if (pending?.testbench) openTestbench();
  } catch (e) {
    // 预加载桥缺失 / IPC 断线 / 取本机口令失败：不能让 boot() 变成未处理拒绝，
    // 否则界面永远停在「正在连接代理…」。统一落到「代理还没有启动」+ 重试按钮。
    console.error('启动失败', e);
    const fallback = mounted ?? document.getElementById('main');
    if (fallback) renderProxyDown(fallback, () => void boot());
  }
}

window.addEventListener('secretary-pavilion:open-wizard', () => void boot());
window.addEventListener('secretary-pavilion:open-testbench', () => openTestbench());
void boot();
