import { api, el, esc, getSettings } from '../shared.js';
import { writeClipboard } from '../clipboard.js';
import { button, card, modal, note, pill, setLoading, toast } from '../ui.js';
import { openTailscaleLoginQr } from './authQr.js';

export interface TsnetMobileStatus {
  enabled?: boolean;
  state?: string;
  ready?: boolean;
  reused?: boolean;
  ip?: string;
  dnsName?: string;
  authUrl?: string;
  error?: string;
  localPort?: number;
}

export interface EnvironmentProbe {
  agent?: string;
  platform?: string;
  arch?: string;
  platformKey?: string;
  node?: string;
  home?: string;
  shell?: string;
  osRelease?: string;
  android?: { isAndroid?: boolean; termux?: boolean; proot?: boolean };
  configAdapters?: Array<{ id?: string; label?: string; path?: string; exists?: boolean; writable?: boolean }>;
  recommendedAdapter?: string;
}

export interface LastAutoApply {
  ok?: boolean;
  error?: string;
  at?: number;
  baseUrl?: string;
}

export interface EndBrief {
  id: string;
  name?: string;
  online?: boolean;
  mcpConfigured?: boolean;
  mcpStatus?: string;
  mcpRemoteOnly?: boolean;
  bridgeVersion?: string;
  tsnetMobile?: TsnetMobileStatus | null;
  probe?: EnvironmentProbe | null;
  autoApply?: boolean;
  lastAutoApply?: LastAutoApply | null;
  autoRemote?: boolean;
  autoRemoteState?: string;
  autoRemoteError?: string;
  autoRemoteAt?: number;
  remoteDisabled?: boolean;
  autoUpdateState?: string;
  autoUpdateError?: string;
  autoUpdateAt?: number;
}

interface AgentConnection {
  id: string;
  name?: string;
  token?: string;
  createdAt?: string;
  connected?: boolean;
  online?: boolean;
  lastSeen?: number | null;
  confirmedAt?: string | null;
  confirmedName?: string;
  promptChars?: number;
}

interface AgentConnPayload {
  ok?: boolean;
  apiBase?: string;
  chatEndpoint?: string;
  localhostApiBase?: string;
  connections?: AgentConnection[];
}

interface BridgeGuide {
  ok?: boolean;
  endId: string;
  name: string;
  agent: string;
  config: { id: string; name: string; token: string; skillsDir: string; port: number };
  suggestedUrl: string;
  localhostUrl: string;
  publicBundleUrl: string;
  bundleUrl: string;
  bundleFilename: string;
  files: Array<{ path: string; size: number }>;
  tutorial: string[];
  prompt: string;
  standaloneAllowed?: boolean;
  standalone?: boolean;
  withRemote?: boolean;
}

export const BRIDGE_TIP_TEXT =
  '桥接：在客户端所在设备上装的「无会话调用」小服务。装好后秘书阁不用聊天就能直接调用TA设备上的工具、读写文件、把技能装进TA的技能目录；点按钮按提示安装或重新连接。';

async function downloadBundle(g: BridgeGuide): Promise<void> {
  const s = getSettings();
  try {
    const res = await window.secretaryPavilion.download({
      baseUrl: s.baseUrl,
      token: s.token,
      path: g.bundleUrl,
    });
    if (!res?.ok || !res.data) {
      toast(`下载失败（${res?.error || '未知错误'}）`, { error: true });
      return;
    }
    const bytes = res.data instanceof Uint8Array ? res.data : new Uint8Array(res.data);
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const blob = new Blob([buf], { type: 'application/zip' });
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = res.filename || g.bundleFilename || `sp-bridge-${g.endId}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
    toast('打包文件已下载');
  } catch (e) {
    toast(`下载失败：${String((e as Error)?.message || e)}`, { error: true });
  }
}

const authQrShown = new Set<string>();

export function openAuthQrOnce(name: string, authUrl: string, endId = ''): void {
  if (!authUrl || authQrShown.has(authUrl)) return;
  authQrShown.add(authUrl);
  openTailscaleLoginQr(name, authUrl, endId);
}

/** 推送/自动推送助手后等它启动；进入待登录就自动弹二维码；带自动改配置时等就绪后提示结果。 */
export async function watchForAuthQr(endId: string, name: string, opts: { expectAutoApply?: boolean } = {}): Promise<void> {
  const rounds = opts.expectAutoApply ? 80 : 20;
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const r = await api<{
      ok?: boolean;
      hands?: Array<{
        id?: string;
        tsnetMobile?: { state?: string; authUrl?: string; ready?: boolean } | null;
        autoApply?: boolean;
        lastAutoApply?: LastAutoApply | null;
        autoRemoteState?: string;
        autoRemoteError?: string;
      }>;
    }>('/v1/admin/mcp-hands');
    if (!r.ok) continue;
    const hand = (r.data?.hands || []).find((h) => String(h.id || '').toLowerCase() === endId.toLowerCase());
    const tm = hand?.tsnetMobile;
    if (tm?.ready) {
      if (!opts.expectAutoApply) return;
      if (hand?.autoApply) continue;
      const last = hand?.lastAutoApply;
      if (last && last.ok) {
        toast(`已自动下发模型配置${last.baseUrl ? `：${last.baseUrl}` : ''}`);
      } else if (last && last.ok === false) {
        toast(`自动下发模型配置失败：${last.error || '未知原因'}，可稍后点「下发远程配置」重试`, { error: true });
      }
      return;
    }
    if (tm?.state === 'auth_required' && tm.authUrl) {
      openAuthQrOnce(name, tm.authUrl, endId);
      continue;
    }
    if (hand?.autoRemoteState === 'failed' && hand?.autoRemoteError) {
      toast(`自动安装远程助手失败：${hand.autoRemoteError}`, { error: true });
      return;
    }
  }
}

const bridgeInstallWatching = new Set<string>();

/** 打开安装引导后后台等桥接上线：连上自动刷新卡片，远程助手需要登录时自动弹二维码。 */
async function watchBridgeInstall(endId: string, name: string, onDone?: () => void): Promise<void> {
  const key = endId.toLowerCase();
  if (bridgeInstallWatching.has(key)) return;
  bridgeInstallWatching.add(key);
  try {
    let sawConnected = false;
    let idleAfterConnected = 0;
    for (let i = 0; i < 240; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const r = await api<{
        ok?: boolean;
        hands?: Array<{
          id?: string;
          status?: string;
          tsnetMobile?: { enabled?: boolean; state?: string; authUrl?: string; ready?: boolean } | null;
          autoApply?: boolean;
          lastAutoApply?: LastAutoApply | null;
          autoRemote?: boolean;
          autoRemoteState?: string;
          autoRemoteError?: string;
        }>;
      }>('/v1/admin/mcp-hands');
      if (!r.ok) continue;
      const hand = (r.data?.hands || []).find((h) => String(h.id || '').toLowerCase() === key);
      if (!hand) continue;
      const tm = hand.tsnetMobile;
      if (hand.status === 'connected' && !sawConnected) {
        sawConnected = true;
        toast(`桥接已连接：${name}`);
        onDone?.();
      }
      if (tm?.state === 'auth_required' && tm.authUrl) {
        openAuthQrOnce(name, tm.authUrl, endId);
        continue;
      }
      if (tm?.ready) {
        if (hand.autoApply) continue;
        const last = hand.lastAutoApply;
        if (last?.ok) toast(`已自动下发模型配置${last.baseUrl ? `：${last.baseUrl}` : ''}`);
        else if (last?.ok === false) {
          toast(`自动下发模型配置失败：${last.error || '未知原因'}，可稍后点「下发远程配置」重试`, { error: true });
        }
        return;
      }
      if (hand.autoRemoteState === 'failed' && hand.autoRemoteError) {
        toast(`自动安装远程助手失败：${hand.autoRemoteError}`, { error: true });
        return;
      }
      if (sawConnected && tm?.enabled !== true && hand.autoRemote === false) {
        idleAfterConnected += 1;
        if (idleAfterConnected >= 2) return;
      }
    }
  } finally {
    bridgeInstallWatching.delete(key);
  }
}

/** 为某个已接入的 agent 打开“安装/换装桥接”说明：五种模式各发一句 msg01/msg02/msg1/msg2/msg3。 */
export async function openBridgeGuide(
  end: EndBrief,
  { onDone, reinstall = false }: { onDone?: () => void; reinstall?: boolean } = {},
): Promise<void> {
  const r = await api<BridgeGuide>(`/v1/admin/mcp-hands/guide?endId=${encodeURIComponent(end.id)}`);
  if (!r.ok || !r.data) {
    toast(r.error || '生成安装引导失败', { error: true });
    return;
  }
  const g = r.data;
  const body = el('div', { class: 'bridge-guide' });
  body.appendChild(
    el(
      'div',
      { class: 'bridge-guide-intro' },
      reinstall
        ? '对 TA 只发对应编号即可换装（按当前专属密钥生成对应版本）：'
        : '对 TA 只发对应编号即可：',
    ),
  );
  const options: Array<[string, string, string]> = [
    ['msg1', '只装桥接', '让秘书阁无会话调用这台设备的工具、读写文件、装技能；不开远程连接'],
    ['msg2', '只装远程连接', '先装桥接作运行宿主，连上探测环境后自动续装对应版本的远程助手并关闭桥接工具，只留远程通道；最后登录一次'],
    ['msg3', '两波一次解决', '先只装桥接；连上后探测系统环境，再自动续装对应版本的远程助手（推荐）'],
    ['msg01', '桥接 + 常驻桥接', '只装桥接并开启关闭客户端后也保持连接；不装远程（Windows 启动项；安卓无 root 用 Termux:Boot，有 root 用 service.d）'],
    ['msg02', '桥接 + 常驻桥接 + 远程', '桥接和常驻都开，并自动续装对应版本的远程助手（Windows 启动项；安卓无 root 用 Termux:Boot，有 root 用 service.d）'],
  ];
  for (const [code, title, desc] of options) {
    const row = el('div', {
      style: 'margin-top:10px;padding:10px 12px;border:1px solid var(--border,#333);border-radius:8px;background:var(--panel-2,#1b2233)',
    });
    const head = el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' });
    head.appendChild(el('span', { style: 'font-family:var(--mono,monospace);font-weight:700;font-size:14px' }, esc(code)));
    head.appendChild(el('span', { style: 'font-weight:600;font-size:13px' }, esc(title)));
    if (code === 'msg01' || code === 'msg02') head.appendChild(el('span', { class: 'muted', style: 'font-size:11px' }, esc('常驻')));
    row.appendChild(head);
    row.appendChild(el('div', { class: 'muted', style: 'font-size:12px;line-height:1.7;margin-top:4px' }, esc(desc)));
    body.appendChild(row);
  }
  const arm = await api<{ ok?: boolean; error?: string }>('/v1/admin/mcp-hands/arm', 'POST', {
    endId: g.endId,
    url: g.suggestedUrl,
  });
  if (!arm.ok || arm.data?.ok === false) {
    toast(arm.data?.error || arm.error || '预先挂接桥接地址失败', { error: true });
    return;
  }
  toast('已开始等待桥接启动：TA 装好后会自动连上，不需要再点完成');
  void watchBridgeInstall(g.endId, g.name, onDone);
  await modal({
    title: reinstall ? `为 ${g.name} 换装桥接` : `为 ${g.name} 安装桥接`,
    body,
    confirmLabel: '知道了',
    cancelLabel: null,
  });
}

/** Agent 与工具页附带卡片：基础连接（每 agent 一个专属密钥，把新的 agent 客户端接到代理聊天）。 */
export function renderMcpHandsCard(): HTMLElement {
  const root = card('连接 agent 客户端');
  root.appendChild(
    note('这里管「基础连接」：把新的 agent 软件接到代理聊天（每个 agent 一个专属密钥）。接上后TA会出现在上面的 agent 卡片列表里，每张卡片都可以「安装桥接…」开放无会话调用。'),
  );
  const connectBox = el('div', { style: 'margin-top:10px' });
  root.appendChild(connectBox);
  const expandedConfirmed = new Set<string>();
  let lastAgentData: AgentConnPayload | null = null;

  const renderConnect = (info: AgentConnPayload): void => {
    lastAgentData = info;
    connectBox.replaceChildren();
    connectBox.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:6px' }, '基础连接（把新的 agent 客户端接到代理聊天）'));
    connectBox.appendChild(
      el(
        'div',
        { class: 'muted', style: 'font-size:12px;line-height:1.7' },
        '每个 agent 一个专属密钥、一一对应：用哪个密钥连进来就记成哪个 agent，不用在客户端另填 id。在 Operit / Hermes 的模型或 API 设置里填TA的 API 地址和密钥。',
      ),
    );
    connectBox.appendChild(
      el(
        'div',
        { class: 'muted', style: 'font-size:12px;line-height:1.7' },
        '填好后让客户端随便发一条测试消息：代理会自动认出TA是哪个软件，并把TA的系统提示词处理进 tools.md 对应分节，不需要再点按钮。',
      ),
    );
    const conns = Array.isArray(info.connections) ? info.connections : [];
    const apiBase = info.apiBase || '-';
    const chatEndpoint = info.chatEndpoint || '-';
    if (!conns.length) {
      connectBox.appendChild(
        el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' }, '还没有生成过基础连接密钥。点下面按钮给第一个 agent（比如 hermes / operit）生成专属密钥。'),
      );
    }
    for (const c of conns) {
      const item = el('div', { class: 'list-item', style: 'cursor:default' });
      const head = el('div', { class: 'row', style: 'justify-content:space-between;align-items:center' });
      head.appendChild(el('div', { style: 'font-weight:600;font-size:13px' }, esc(`${c.name || c.id}（${c.id}）`)));
      const confirmed = Boolean(c.confirmedAt);
      const pillWrap = el('div', { class: 'row', style: 'align-items:center;gap:6px' });
      pillWrap.appendChild(
        c.online
          ? pill('已连上代理', 'ok')
          : c.connected
            ? pill('代理上有记录（当前离线）', 'warn')
            : pill('还没用这个密钥连过', 'off'),
      );
      if (confirmed) pillWrap.appendChild(pill('系统提示词已处理', 'ok'));
      head.appendChild(pillWrap);
      item.appendChild(head);
      if (confirmed) {
        const show = expandedConfirmed.has(c.id);
        item.appendChild(
          el(
            'div',
            { class: 'muted', style: 'font-size:12px;margin-top:4px' },
            esc(
              `已确认接入${c.confirmedName ? `（${c.confirmedName}）` : ''}${c.promptChars ? ` · 系统提示词 ${c.promptChars} 字已处理` : ''}；API 地址和密钥已收起，要改客户端配置时再展开。`,
            ),
          ),
        );
        const ctrlRow = el('div', { class: 'row', style: 'margin-top:8px;flex-wrap:wrap' });
        ctrlRow.appendChild(
          button(show ? '收起接入信息' : '显示接入信息', 'ghost', () => {
            if (expandedConfirmed.has(c.id)) expandedConfirmed.delete(c.id);
            else expandedConfirmed.add(c.id);
            if (lastAgentData) renderConnect(lastAgentData);
          }),
        );
        ctrlRow.appendChild(button('移除', 'ghost', () => void removeConnection(c)));
        if (!show) {
          item.appendChild(ctrlRow);
          connectBox.appendChild(item);
          continue;
        }
        item.appendChild(ctrlRow);
      }
      const rows: Array<{ label: string; value: string; alt?: { value: string; label: string } }> = [
        { label: 'API 地址（Base URL）', value: apiBase, alt: { value: chatEndpoint, label: '完整链接' } },
        { label: '专属密钥（Bearer Token）', value: c.token || '' },
      ];
      for (const { label, value, alt } of rows) {
        const row = el('div', { class: 'row', style: 'align-items:center;gap:8px;margin-top:4px' });
        row.appendChild(el('span', { class: 'muted', style: 'font-size:12px;min-width:150px' }, esc(label)));
        const codeEl = el('code', { class: 'mono', style: 'font-size:12px;word-break:break-all;flex:1' }, esc(value));
        row.appendChild(codeEl);
        let shown = value;
        if (alt) {
          const toggle = button(alt.label, 'ghost', () => {
            shown = shown === value ? alt.value : value;
            codeEl.textContent = shown;
            toggle.textContent = shown === value ? alt.label : '只看 API 地址';
          });
          toggle.style.flexShrink = '0';
          row.appendChild(toggle);
        }
        const cp = button('复制', 'ghost', async () => {
          const ok = await writeClipboard(shown);
          toast(ok ? `已复制：${label}` : '复制失败', { error: !ok });
        });
        cp.style.flexShrink = '0';
        row.appendChild(cp);
        item.appendChild(row);
      }
      const btnRow = el('div', { class: 'row', style: 'margin-top:8px;flex-wrap:wrap' });
      if (!confirmed) {
        btnRow.appendChild(el('span', { class: 'muted', style: 'font-size:12px;align-self:center' }, esc('发过测试消息后会自动处理系统提示词')));
      }
      btnRow.appendChild(
        button('复制这个 agent 的接入信息', 'ghost', async () => {
          const text = [
            `客户端：${c.name || c.id}（${c.id}）`,
            `API 地址（Base URL）：${apiBase}`,
            `专属密钥（Bearer Token）：${c.token || ''}`,
          ].join('\n');
          const ok = await writeClipboard(text);
          toast(ok ? '接入信息已复制' : '复制失败', { error: !ok });
        }),
      );
      if (!confirmed) {
        btnRow.appendChild(button('移除', 'ghost', () => void removeConnection(c)));
      }
      item.appendChild(btnRow);
      connectBox.appendChild(item);
    }
    const addBtn = button('＋ 新增 agent 连接密钥', 'ghost', async () => {
      const box = el('div');
      box.appendChild(
        el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:6px' }, '给新的 agent 起一个 id（英文小写，如 hermes / operit）并生成专属密钥；同一个 id 重复点会复用同一个密钥。'),
      );
      const idInput = el('input', { placeholder: 'agent id，如 hermes', type: 'text' });
      const nameInput = el('input', { placeholder: '显示名称，如 Hermes', type: 'text' });
      box.appendChild(idInput);
      box.appendChild(nameInput);
      const ok = await modal({ title: '新增 agent 连接密钥', body: box, confirmLabel: '生成密钥' });
      if (!ok) return;
      const r = await api('/v1/admin/agent-connections', 'POST', { id: idInput.value.trim(), name: nameInput.value.trim() });
      if (!r.ok) {
        toast(r.error || '生成失败', { error: true });
        return;
      }
      toast('已生成专属密钥');
      await load();
    });
    addBtn.style.marginTop = '8px';
    connectBox.appendChild(addBtn);
  };

  const removeConnection = async (c: AgentConnection): Promise<void> => {
    const ok = await modal({
      title: `移除 ${c.name || c.id}？`,
      body: '会清理这个 agent 的全部连接记录：专属密钥、桥接与远程配置、设备登记、截取的系统提示词、tools.md 里TA的分节和技能传送记录；聊天记录保留。手机上的桥接/助手文件需在手机端自行删除。移除后可重新接入。',
      confirmLabel: '移除',
      danger: true,
    });
    if (!ok) return;
    const r = await api<{ ok?: boolean; error?: string }>(`/v1/admin/agent-connections/${encodeURIComponent(c.id)}`, 'DELETE');
    toast(r.ok ? '已移除并清理相关记录' : r.error || '移除失败', { error: !r.ok });
    if (r.ok) void load();
  };

  let lastConnSig = '';
  const load = async (): Promise<void> => {
    const cc = await api<AgentConnPayload>('/v1/admin/agent-connections');
    if (cc.ok && cc.data) {
      const sig = JSON.stringify(cc.data.connections || []);
      if (sig === lastConnSig) return;
      lastConnSig = sig;
      renderConnect(cc.data);
    } else {
      connectBox.replaceChildren(el('div', { class: 'status-box err' }, esc(cc.error || '读取连接密钥失败')));
    }
  };

  void load();
  const timer = setInterval(() => {
    if (!root.isConnected) {
      clearInterval(timer);
      return;
    }
    void load();
  }, 4000);
  return root;
}
