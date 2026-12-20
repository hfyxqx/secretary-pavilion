import { api, el, esc, getSettings, saveSettings } from '../shared.js';
import { errorState } from '../errors.js';
import { getState, subscribe } from '../state.js';
import { writeClipboard } from '../clipboard.js';
import { getTheme, setTheme, getAccent, setAccent, type ThemeMode, type AccentKey } from '../theme.js';
import {
  button,
  card,
  copyField,
  dangerZone,
  field,
  kvList,
  modal,
  note,
  pageHeader,
  segmented,
  setLoading,
  skeleton,
  statusBox,
  toast,
} from '../ui.js';

/* ------------------------------------------------------------------ *
 * 外观偏好：只影响管理端自己，存在 localStorage['secretary-pavilion.ui']
 * ------------------------------------------------------------------ */

type Density = 'comfortable' | 'compact';
type FontSize = 'small' | 'medium' | 'large';

interface UiPrefs {
  density: Density;
  fontSize: FontSize;
}

const UI_KEY = 'secretary-pavilion.ui';

/**
 * 字号三档：只改写 :root 里的 --fs-* 令牌。
 * 写在 documentElement 的内联样式上，优先级高于 style.css 的 :root，不必改样式表。
 * （样式表里还有不少写死 px 的字号，所以这一档目前只带动一部分界面文字。）
 */
const FONT_SCALES: Record<FontSize, Record<string, string>> = {
  small: { '--fs-12': '11px', '--fs-13': '12px', '--fs-14': '13px', '--fs-16': '15px', '--fs-20': '18px', '--fs-24': '21px' },
  medium: { '--fs-12': '12px', '--fs-13': '13px', '--fs-14': '14px', '--fs-16': '16px', '--fs-20': '20px', '--fs-24': '24px' },
  large: { '--fs-12': '13px', '--fs-13': '14px', '--fs-14': '15px', '--fs-16': '17px', '--fs-20': '22px', '--fs-24': '26px' },
};

/** 同一个键下还存着 theme / accent（见 theme.ts），读整块、只挑本页认识的字段。 */
function readUiStore(): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(UI_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readPrefs(): UiPrefs {
  const parsed = readUiStore();
  const density: Density = parsed.density === 'compact' ? 'compact' : 'comfortable';
  const size = parsed.fontSize;
  const fontSize: FontSize = size === 'small' || size === 'large' ? size : 'medium';
  return { density, fontSize };
}

function writePrefs(patch: Partial<UiPrefs>): UiPrefs {
  const next: UiPrefs = { ...readPrefs(), ...patch };
  try {
    // 合并写：整块覆盖会把 theme / accent 一起抹掉。
    localStorage.setItem(UI_KEY, JSON.stringify({ ...readUiStore(), ...next }));
  } catch {
    /* 存不下就只在本次会话里生效 */
  }
  return next;
}

function applyPrefs(prefs: UiPrefs): void {
  document.body.classList.toggle('density-compact', prefs.density === 'compact');
  const scale = FONT_SCALES[prefs.fontSize];
  const style = document.documentElement.style;
  for (const [name, value] of Object.entries(scale)) style.setProperty(name, value);
}

// 模块被引入时先按已存偏好校正一次，这样刷新后不必先打开本页才生效。
try {
  applyPrefs(readPrefs());
} catch {
  /* DOM 还没就绪时忽略；进入本页时会再校正一次 */
}

/* ------------------------------------------------------------------ *
 * 服务端载荷（只取本页用得到的字段）
 * ------------------------------------------------------------------ */

interface ConsciousnessInfo {
  ok?: boolean;
  error?: string;
  config?: { root?: string; vault?: string; db?: string };
  maintenance?: { schedule?: { db?: { ready?: boolean; file?: string } } };
  paths?: {
    repoRoot?: string;
    configFile?: string;
    dataDir?: string;
    logsDir?: string;
    root?: string;
    vault?: string;
    db?: string;
  };
}

interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error?: string;
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

let offState: (() => void) | null = null;

/** 状态库在 <数据目录>/state/<文件> 时取上一级，否则退回到状态库所在目录。 */
function dataDirOf(dbFile: string): string {
  const raw = dbFile.trim();
  if (!raw) return '';
  const sep = raw.includes('\\') ? '\\' : '/';
  const norm = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  const m = /^(.*)\/state\/[^/]+$/.exec(norm);
  const dir = m ? m[1] : norm.replace(/\/[^/]*$/, '');
  return sep === '\\' ? dir.replace(/\//g, '\\') : dir;
}

async function copyText(text: string): Promise<boolean> {
  return writeClipboard(text);
}

/**
 * 让系统文件管理器打开一个目录，并把「到底开没开」的真实结果带回来。
 *
 * 页面自己做不到：`window.open` 现在一律被主进程的 setWindowOpenHandler deny
 * （子窗口会继承 preload，能读到本机口令），返回值永远是 null，页面分不清成功失败。
 * 所以改为主进程用 shell.openPath 打开，再把结果告诉页面。
 * 桥缺失 / IPC 断线 / 主进程打不开，一律当失败，由调用方给兜底提示。
 */
async function openDirInSystem(dir: string): Promise<boolean> {
  // 全局 Window 声明（shared.ts）里没有这一条通道，这里按 preload 实际暴露的形状收窄。
  const bridge = window.secretaryPavilion as unknown as { openPath?: (dir: string) => Promise<boolean> };
  if (typeof bridge?.openPath !== 'function') return false;
  try {
    return (await bridge.openPath(dir)) === true;
  } catch {
    return false;
  }
}

async function openDataDir(dir: string): Promise<void> {
  // 真的打开了就什么都不说：文件管理器窗口自己会弹出来。
  if (await openDirInSystem(dir)) return;
  const copied = await copyText(dir);
  toast(copied ? '没能直接打开目录，路径已复制。' : '没能打开目录，也没能复制路径。', { error: true });
}

function openWizard(): void {
  window.dispatchEvent(new CustomEvent('secretary-pavilion:open-wizard'));
}

/**
 * 预加载桥 `request` 的返回形状（见 main/index.ts 的 `proxy:request`）：
 * 成功 → `{ ok, status, json, text }`；主进程自己抛错 → `{ ok:false, status:0, error }`。
 */
type ProbeResult = Awaited<ReturnType<typeof window.secretaryPavilion.request>>;

/**
 * 用「候选」地址试连一次 GET /v1/admin/setup，全程不写任何设置。
 *
 * 探这条而不是 /v1/health：/v1/health 在服务端鉴权之前就被派发（server/src/server.js:40-43），
 * 口令填错也照样 200；/v1/admin/* 一律先过 authorized()（server/src/server.js:44-50），
 * 口令错或没填就是 401，于是错的口令永远存不进去。
 *
 * 只有真的应答了才算通过；否则返回一句能直接上屏的大白话原因。
 * 原因统一说「这个地址或访问口令没通过检查」——真正的问题可能是口令，不能一口咬定地址错；
 * 也不把技术原文（状态码、报错串）当标题。
 */
async function probeCandidate(baseUrl: string, token: string): Promise<{ ok: boolean; reason: string }> {
  let res: ProbeResult;
  try {
    res = await window.secretaryPavilion.request({ baseUrl, token, path: '/v1/admin/setup', method: 'GET' });
  } catch {
    // 预加载桥缺失 / IPC 断线：连检查请求都发不出去。
    return { ok: false, reason: '管理端没能发出检查请求，没法验证这个地址和访问口令。' };
  }
  // 主进程 fetch 抛错（连不上、地址不合法）时走这里，status 为 0。
  if (res.error) {
    return { ok: false, reason: '这个地址或访问口令没通过检查：连接没有建立起来。' };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, reason: '这个地址或访问口令没通过检查：代理没放行，多半是访问口令不对。' };
  }
  if (!res.ok) {
    return { ok: false, reason: '这个地址或访问口令没通过检查：代理没有正常应答。' };
  }
  // GET /v1/admin/setup 成功时固定带一个 setup 对象（server/src/routes/admin.js:437-463）；
  // 没有就说明这个地址指向了别的东西。
  const body = (res.json ?? null) as { setup?: unknown } | null;
  if (!body || typeof body.setup !== 'object' || body.setup === null) {
    return { ok: false, reason: '这个地址或访问口令没通过检查：应答的不是秘书阁代理。' };
  }
  return { ok: true, reason: '' };
}

/**
 * 「重新打开引导 / 重置引导」共用动作：确认 → 调对应接口 → 打开分步引导。
 * 外壳只有在引导未完成时才渲染向导；失败就只给提示、不派发事件——否则界面会原地重连、什么都不发生。
 */
async function runOnboardingReset(
  copy: { title: string; body: string | HTMLElement; confirmLabel: string },
  failPrefix: string,
  req: { path: string; body: Record<string, unknown> } = { path: '/v1/admin/setup', body: { completed: false } },
): Promise<{ ok: boolean; data?: { backupDir?: string; removedAgents?: string[] } }> {
  const confirmed = await modal({
    title: copy.title,
    body: copy.body,
    confirmLabel: copy.confirmLabel,
    cancelLabel: '取消',
    danger: true,
  });
  if (!confirmed) return { ok: false };

  const r = await api<{ ok?: boolean; error?: string; backupDir?: string; removedAgents?: string[] }>(
    req.path,
    'POST',
    req.body,
  ).catch(() => null);
  if (!r) {
    toast(`${failPrefix}：连不上代理。`, { error: true });
    return { ok: false };
  }
  if (!isOkBody(r)) {
    toast(responseError(r), { error: true });
    return { ok: false };
  }
  openWizard();
  return { ok: true, data: r.data || undefined };
}

async function reopenOnboarding(): Promise<void> {
  await runOnboardingReset(
    {
      title: '重新打开引导？',
      body: '会先把「引导已完成」的标记清掉，然后直接打开分步引导。不会删除任何数据。',
      confirmLabel: '重新打开引导',
    },
    '没能打开引导',
  );
}

/* ------------------------------------------------------------------ *
 * 各分区
 * ------------------------------------------------------------------ */

function connStatus(): HTMLElement {
  const st = getState();
  if (st.online && !st.authFailed) {
    return statusBox('ok', `已连上代理：${getSettings().baseUrl || '（还没填地址）'}`);
  }
  if (st.authFailed) {
    return statusBox('err', '访问口令不对，代理没放行。改完口令后点「保存并重连」。');
  }
  return statusBox('err', '现在连不上代理。确认它正在运行后，点「保存并重连」再试一次。');
}

function connCard(statusHost: HTMLElement): HTMLElement {
  const box = card('连接');
  const s = getSettings();

  const baseInput = el('input', { placeholder: 'http://127.0.0.1:18787' });
  baseInput.value = s.baseUrl || '';
  const baseField = field('代理地址', baseInput, { hint: '管理端连的就是这个地址，一般是本机的代理。' });

  const tokenInput = el('input', { type: 'password', placeholder: '没开鉴权可以留空' });
  tokenInput.value = s.token || '';
  const tokenField = field('访问口令', tokenInput, { hint: '和「远程访问」里生成的口令保持一致。' });

  let saving = false;

  const save = button('保存并重连', 'primary', () => {
    void saveAndReconnect();
  });

  async function saveAndReconnect(): Promise<void> {
    const baseUrl = baseInput.value.trim();
    const token = tokenInput.value.trim();
    if (!baseUrl) {
      baseField.setError('先填代理地址。');
      return;
    }
    if (!/^https?:\/\//i.test(baseUrl)) {
      baseField.setError('地址要以 http:// 或 https:// 开头。');
      return;
    }
    baseField.setError('');
    if (saving) return;
    saving = true;
    setLoading(save, '连接中…');
    try {
      // 先拿候选地址试连，没应答就什么都不改：地址写错还照存再重连，
      // 外壳会隐藏导航、只剩「重试」，这个表单就再也回不来了。
      const probe = await probeCandidate(baseUrl, token);
      if (!probe.ok) {
        baseField.setError(`${probe.reason}原来的地址还在用，什么都没改。`);
        return;
      }
      try {
        saveSettings({ baseUrl, token });
      } catch {
        toast('设置没能存到本机。', { error: true });
        return;
      }
      toast('已保存，正在重新连接');
      openWizard();
    } finally {
      saving = false;
      setLoading(save, null);
    }
  }

  for (const input of [baseInput, tokenInput]) {
    input.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Enter') save.click();
    });
  }

  box.appendChild(baseField.root);
  box.appendChild(tokenField.root);
  box.appendChild(statusHost);
  const row = el('div', { class: 'row', style: 'margin-top:12px' });
  row.appendChild(save);
  box.appendChild(row);
  return box;
}

function appearanceCard(): HTMLElement {
  const box = card('外观');
  const prefs = readPrefs();

  const themeMode = segmented(
    [
      { key: 'light', label: '浅色' },
      { key: 'dark', label: '深色' },
      { key: 'system', label: '跟随系统' },
    ],
    getTheme(),
    (key) => setTheme(key as ThemeMode),
  );
  const accent = segmented(
    [
      { key: 'blue', label: '墨青' },
      { key: 'ink', label: '雾蓝' },
      { key: 'violet', label: '绛紫' },
    ],
    getAccent(),
    (key) => setAccent(key as AccentKey),
  );

  const density = segmented(
    [
      { key: 'comfortable', label: '舒适' },
      { key: 'compact', label: '紧凑' },
    ],
    prefs.density,
    (key) => applyPrefs(writePrefs({ density: key === 'compact' ? 'compact' : 'comfortable' })),
  );
  const fontSize = segmented(
    [
      { key: 'small', label: '小' },
      { key: 'medium', label: '中' },
      { key: 'large', label: '大' },
    ],
    prefs.fontSize,
    (key) =>
      applyPrefs(
        writePrefs({ fontSize: key === 'small' || key === 'large' ? (key as FontSize) : 'medium' }),
      ),
  );

  box.appendChild(
    field('主题', themeMode.root, {
      hint: '只影响管理端自己；「跟随系统」会跟着系统的明暗设置走，改完立刻生效。',
    }).root,
  );
  box.appendChild(
    field('主题色', accent.root, { hint: '只影响管理端自己；按钮和强调色会换成这一色。' }).root,
  );
  box.appendChild(field('密度', density.root, { hint: '只影响管理端自己；紧凑会收窄间距。' }).root);
  box.appendChild(
    field('字号', fontSize.root, {
      hint: '只影响管理端自己；改完立刻生效，刷新后保持。目前只有一部分界面文字会跟着变大变小，其余文字的大小是写死的。',
    }).root,
  );
  return box;
}

function dataCard(): { box: HTMLElement; body: HTMLElement } {
  const box = card('数据与位置');
  const body = el('div');
  body.appendChild(skeleton('detail', 3));
  box.appendChild(body);
  return { box, body };
}

async function loadPaths(body: HTMLElement): Promise<void> {
  const r: ApiResult<ConsciousnessInfo> | null = await api<ConsciousnessInfo>('/v1/admin/consciousness').catch(
    () => null,
  );
  if (!r) {
    body.replaceChildren(errorState({ ok: false, status: 0, error: '读取数据位置失败' }, () => void reloadPaths(body)));
    return;
  }
  if (!r.ok || !r.data || r.data.ok === false) {
    body.replaceChildren(
      errorState({ ok: false, status: r.status, error: r.error || r.data?.error }, () => void reloadPaths(body)),
    );
    return;
  }

  const cfg = r.data.config || {};
  const db = r.data.maintenance?.schedule?.db;
  const paths = r.data.paths || {};
  const dbFile = paths.db || db?.file || cfg.db || '';
  const dataDir = paths.dataDir || dataDirOf(dbFile);

  body.replaceChildren();
  body.appendChild(
    kvList([
      ['仓库根目录', paths.repoRoot || '（未提供）'],
      ['意识根', paths.root || cfg.root || '（未配置）'],
      ['知识库', paths.vault || cfg.vault || '（未配置）'],
      ['状态库', dbFile || '（未配置）'],
      ['索引', '和状态库在同一个文件里，没有单独目录'],
      ['配置', paths.configFile || '（未提供）'],
      ['日志目录', paths.logsDir || '（未提供）'],
    ]),
  );
  body.appendChild(note('以上是代理实际解析后的路径（随安装位置、环境变量与配置变化）。'));
  if (db && db.ready === false) {
    body.appendChild(note('状态库现在还没准备好，上面的路径可能还没有对应文件。', 'warn'));
  }
  if (dataDir) {
    body.appendChild(copyField('数据目录', dataDir, paths.dataDir ? '代理实际使用的数据目录（随安装位置或 INTELLIGENT_PROXY_DATA 设置）。' : '按状态库位置推算；打开的就是这个目录。'));
    const row = el('div', { class: 'row' });
    row.appendChild(button('打开数据目录', 'ghost', () => void openDataDir(dataDir)));
    body.appendChild(row);
  } else {
    body.appendChild(note('代理没有给出状态库位置，暂时没法打开数据目录。', 'warn'));
  }
}

function reloadPaths(body: HTMLElement): Promise<void> {
  body.replaceChildren(skeleton('detail', 3));
  return loadPaths(body);
}

function aboutCard(): HTMLElement {
  const box = card('关于');
  const version = el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:8px' }, '版本读取中…');
  box.appendChild(version);
  const readVersion = window.secretaryPavilion.appVersion;
  if (readVersion) {
    void readVersion()
      .then((v) => {
        version.textContent = `管理端版本 ${v || '—'}`;
      })
      .catch(() => {
        version.textContent = '管理端版本读取失败';
      });
  } else {
    version.textContent = '管理端版本 —';
  }
  box.appendChild(copyField('协议文档', 'docs/PROTOCOL.md', '相对仓库根目录，用编辑器打开。'));
  const row = el('div', { class: 'row' });
  row.appendChild(button('重新打开引导', 'ghost', () => void reopenOnboarding()));
  box.appendChild(row);
  box.appendChild(note('点了会先把「引导已完成」的标记清掉，再打开分步引导；不会删除任何数据。'));
  return box;
}

import { isOkBody, responseError } from '../shared.js';

async function resetOnboarding(): Promise<void> {
  const body = el('div');
  body.appendChild(
    el(
      'p',
      { style: 'margin:0 0 8px' },
      esc('会清掉引导状态和所有 agent 接入记录：设备登记、专属口令、桥接配置、截取的系统提示词、tools.md 的 end:* 分节、技能传送记录、转发表。'),
    ),
  );
  body.appendChild(
    el(
      'p',
      { style: 'margin:0 0 8px' },
      esc('删除前会自动把这些文件备份到数据目录下的 backups/reset-时间戳/，可找回；聊天记录、记忆、知识库、核心文档和模型配置保留。'),
    ),
  );
  body.appendChild(el('p', { style: 'margin:0' }, esc('完成后直接打开分步引导，可以重新测一遍接入全流程。')));
  const res = await runOnboardingReset(
    { title: '重置引导状态？', body, confirmLabel: '重置引导' },
    '重置没成功',
    { path: '/v1/admin/setup/reset', body: {} },
  );
  if (res.ok) {
    toast(res.data?.backupDir ? `已重置引导与接入记录（备份在 ${res.data.backupDir}）` : '已重置引导与接入记录');
  }
}

function dangerSection(): HTMLElement {
  const wrap = el('div', { style: 'margin-top:16px' });
  wrap.appendChild(
    dangerZone('重置引导状态', '清空引导状态和所有 agent 接入记录（先自动备份，可找回），用来重新测一遍全流程。', {
      label: '重置引导',
      onClick: resetOnboarding,
    }),
  );
  return wrap;
}

/* ------------------------------------------------------------------ *
 * 页面入口
 * ------------------------------------------------------------------ */

export async function renderSettings(host: HTMLElement): Promise<void> {
  applyPrefs(readPrefs());
  offState?.();

  const root = el('div');
  root.appendChild(pageHeader('设置', '管理端怎么连代理、外观、危险操作'));

  const statusHost = el('div');
  let lastConnKey = '';
  // 顶栏每 15 秒刷新一次状态；这里只跟着重画这一行，自己不轮询。
  const paintConn = (): void => {
    if (!statusHost.isConnected) {
      offState?.();
      offState = null;
      lastConnKey = '';
      return;
    }
    const st = getState();
    const key = `${st.health === null}|${st.online}|${st.authFailed}|${getSettings().baseUrl || ''}`;
    if (key === lastConnKey) return;
    lastConnKey = key;
    statusHost.replaceChildren(connStatus());
  };

  root.appendChild(connCard(statusHost));
  root.appendChild(appearanceCard());
  const data = dataCard();
  root.appendChild(data.box);
  root.appendChild(aboutCard());
  root.appendChild(dangerSection());

  host.replaceChildren(root);
  offState = subscribe(paintConn);
  lastConnKey = '';
  paintConn();
  await loadPaths(data.body);
}
