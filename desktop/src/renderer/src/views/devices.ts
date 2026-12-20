import { api, el, esc, fmtTime, getSettings } from '../shared.js';
import {
  badge,
  button,
  card,
  copyField,
  drawer,
  emptyState,
  kvList,
  modal,
  note,
  pageHeader,
  pill,
  setLoading,
  skeleton,
  statusBox,
  table,
  td,
  toast,
} from '../ui.js';
import { subscribe, type ProxyState } from '../state.js';
import { BRIDGE_TIP_TEXT, openBridgeGuide, renderMcpHandsCard, type EndBrief, type EnvironmentProbe, type LastAutoApply, type TsnetMobileStatus } from './mcpHands.js';
import { openTailscaleLoginQr } from './authQr.js';

/**
 * Agent 与工具：已接入 agent 的在线状态、各自伸过来的工具、最近请求、桥接安装与普通连接。
 */

interface EndInfo {
  name?: string;
  lastSeen?: number;
  online?: boolean;
}

interface BridgeState {
  configured: boolean;
  status: string;
  remoteOnly: boolean;
  bridgeVersion?: string;
  tsnetMobile?: TsnetMobileStatus | null;
  probe?: EnvironmentProbe | null;
  autoApply?: boolean;
  lastAutoApply?: LastAutoApply | null;
}

interface ToolInfo {
  name: string;
  description?: string;
  paramCount?: number;
}

function versionOlder(a: string, b: string): boolean {
  const pa = String(a || '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x < y;
  }
  return false;
}

function saveDownloadBlob(data: Uint8Array, filename: string): void {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const href = URL.createObjectURL(new Blob([buf], { type: 'application/zip' }));
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

function endsOf(s: ProxyState): Array<[string, EndInfo]> {
  const raw = (s.health?.ends || {}) as Record<string, EndInfo | null | undefined>;
  return Object.entries(raw)
    .filter(([, info]) => Boolean(info))
    .map(([id, info]) => [id, info as EndInfo] as [string, EndInfo])
    .sort((a, b) => {
      const onlineA = a[1].online === true ? 0 : 1;
      const onlineB = b[1].online === true ? 0 : 1;
      if (onlineA !== onlineB) return onlineA - onlineB;
      return String(a[1].name || a[0]).localeCompare(String(b[1].name || b[0]), 'zh-CN');
    });
}

function toolsMapOf(s: ProxyState): Record<string, ToolInfo[]> {
  const raw = s.overview?.tools;
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, ToolInfo[]> = {};
  for (const [id, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    out[id] = list
      .filter((t) => t && typeof t === 'object' && typeof (t as ToolInfo).name === 'string')
      .map((t) => t as ToolInfo);
  }
  return out;
}

function stateKey(s: ProxyState, bridgeMap: Map<string, BridgeState>, bridgeError = '', latestVersion = ''): string {
  return JSON.stringify([
    bridgeError,
    latestVersion,
    s.health === null,
    endsOf(s).map(([id, info]) => [
      id,
      String(info.name ?? ''),
      info.online === true,
      fmtTime(info.lastSeen),
      bridgeMap.get(id)?.configured || false,
      bridgeMap.get(id)?.status || '',
      bridgeMap.get(id)?.remoteOnly || false,
      bridgeMap.get(id)?.bridgeVersion || '',
      bridgeMap.get(id)?.tsnetMobile?.state || '',
      bridgeMap.get(id)?.tsnetMobile?.authUrl || '',
      bridgeMap.get(id)?.tsnetMobile?.ready || false,
      bridgeMap.get(id)?.probe?.platformKey || '',
      bridgeMap.get(id)?.probe?.recommendedAdapter || '',
      bridgeMap.get(id)?.autoApply || false,
      bridgeMap.get(id)?.lastAutoApply?.at || 0,
      bridgeMap.get(id)?.lastAutoApply?.ok ?? null,
    ]),
    toolsMapOf(s),
  ]);
}

let tipNode: HTMLElement | null = null;
let tipScrollBound = false;

function hideBridgeTip(): void {
  if (tipNode) {
    tipNode.remove();
    tipNode = null;
  }
}

function attachBridgeTip(target: HTMLElement, text: string): void {
  const show = (): void => {
    hideBridgeTip();
    const tip = el('div', { class: 'bridge-tip' });
    tip.style.cssText =
      'position:fixed;z-index:2000;max-width:380px;padding:10px 12px;border-radius:8px;background:var(--panel-2,#1b2233);border:1px solid var(--border,#333);box-shadow:var(--shadow,0 6px 24px rgba(0,0,0,.35));font-size:12px;line-height:1.7;color:var(--text,#e6e6e6);white-space:normal;pointer-events:none';
    tip.textContent = text;
    document.body.appendChild(tip);
    const r = target.getBoundingClientRect();
    const w = Math.min(380, window.innerWidth - 16);
    tip.style.width = `${w}px`;
    const th = tip.offsetHeight;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
    let top = r.bottom + 6;
    if (top + th > window.innerHeight - 8) top = Math.max(8, r.top - th - 6);
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
    tipNode = tip;
  };
  target.addEventListener('mouseenter', show);
  target.addEventListener('mouseleave', hideBridgeTip);
  target.addEventListener('focus', show);
  target.addEventListener('blur', hideBridgeTip);
  target.addEventListener('click', hideBridgeTip);
  if (!tipScrollBound) {
    tipScrollBound = true;
    window.addEventListener('scroll', hideBridgeTip, true);
  }
}

function openLastRequest(id: string, name: string): void {
  const d = drawer(`最近一次请求 · ${name || id}`);
  d.body.appendChild(skeleton('detail', 4));
  void (async () => {
    const r = await api<any>(`/v1/admin/clients/${encodeURIComponent(id)}/last-request`);
    d.body.replaceChildren();
    if (!r.ok) {
      d.body.appendChild(emptyState(r.status === 404 ? '还没有收到该端的请求。' : r.error || '读取最近请求失败'));
      return;
    }
    const data = r.data || {};
    const messages: Array<{ role?: string; content?: string; chars?: number }> = Array.isArray(data.messages) ? data.messages : [];
    d.body.appendChild(
      kvList([
        ['端', `${name || id}（${id}）`],
        ['模型', String(data.model || data.clientModel || '—')],
        ['消息条数', `${messages.length} 条${typeof data.systemCount === 'number' ? ` · 系统提示词 ${data.systemCount} 条` : ''}`],
      ]),
    );
    if (!messages.length) {
      d.body.appendChild(note('这次请求里没有可展示的消息。'));
      return;
    }
    for (const m of messages) {
      const item = el('div', { class: 'card', style: 'margin-top:10px;padding:10px' });
      item.appendChild(el('div', { class: 'row', style: 'margin-bottom:6px' }, esc(String(m.role || 'message'))));
      const pre = el('div', { class: 'pre', style: 'white-space:pre-wrap;max-height:180px;font-size:11.5px' });
      pre.textContent =
        typeof m.content === 'string'
          ? m.content
          : m.chars
            ? `（正文不落盘；上次请求共 ${m.chars} 字，重启后不再保留内容）`
            : '';
      item.appendChild(pre);
      d.body.appendChild(item);
    }
  })();
}

interface PushHelperResult {
  ok?: boolean;
  error?: string;
  result?: {
    ok?: boolean;
    platformKey?: string;
    adapter?: string;
    writeConfig?: boolean;
    localPort?: number;
    binaryBytes?: number;
    error?: string;
    applied?: boolean;
    applyPending?: boolean;
    applyError?: string;
  };
}

const authQrShown = new Set<string>();

/** 推送助手后等它启动；一旦进入待登录就自动弹出二维码，手机扫码授权；带自动改配置时等就绪后下发结果。 */
async function watchForAuthQr(endId: string, name: string, opts: { expectAutoApply?: boolean } = {}): Promise<void> {
  const rounds = opts.expectAutoApply ? 40 : 20;
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const r = await api<{
      ok?: boolean;
      hands?: Array<{
        id?: string;
        tsnetMobile?: { state?: string; authUrl?: string; ready?: boolean } | null;
        autoApply?: boolean;
        lastAutoApply?: LastAutoApply | null;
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
      if (!authQrShown.has(tm.authUrl)) {
        authQrShown.add(tm.authUrl);
        openTailscaleLoginQr(name, tm.authUrl);
      }
      continue;
    }
  }
}

async function openPushHelper(id: string, name: string, probe: EnvironmentProbe | null, onDone?: () => void): Promise<void> {
  const platformKey = probe?.platformKey || '未探测到（先确保第一波桥接已连接并刷新）';
  const adapter = String(probe?.recommendedAdapter || '');
  const body = el('div');
  body.appendChild(
    note(
      `目标平台：${platformKey}${probe?.osRelease ? ` · ${probe.osRelease}` : ''}${probe?.android?.isAndroid ? ` · Android${probe.android.termux ? '/Termux' : ''}${probe.android.proot ? ' proot' : ''}` : ''}`,
    ),
  );
  const adaptersText = (probe?.configAdapters || [])
    .map((a) => `${a.id || a.label || '?'}：${a.writable ? '可写' : '不可写'}（${a.path || ''}）`)
    .join('；');
  body.appendChild(
    note(
      `可自动改写的配置：${adapter || '未探测到'}${adaptersText ? ` · ${adaptersText}` : ''}`,
      adapter ? 'muted' : 'warn',
    ),
  );
  const writeLabel = el('label', { class: 'row', style: 'gap:6px;align-items:center;margin-top:8px;cursor:pointer' });
  const writeBox = el('input', { type: 'radio', name: `sp-helper-write-${id}` });
  writeBox.checked = Boolean(adapter);
  writeBox.disabled = !adapter;
  writeLabel.appendChild(writeBox);
  writeLabel.appendChild(el('span', {}, '带自动改配置版（推送后自动把模型接口改到手机本机隧道）'));
  body.appendChild(writeLabel);
  const tunnelLabel = el('label', { class: 'row', style: 'gap:6px;align-items:center;margin-top:4px;cursor:pointer' });
  const tunnelBox = el('input', { type: 'radio', name: `sp-helper-write-${id}` });
  tunnelBox.checked = !adapter;
  tunnelLabel.appendChild(tunnelBox);
  tunnelLabel.appendChild(el('span', {}, '仅隧道版（不碰 agent 配置，只提供 127.0.0.1 通道）'));
  body.appendChild(tunnelLabel);
  body.appendChild(el('label', { style: 'display:block;margin-top:10px' }, '授权密钥（可选，登录页打不开时免扫码）'));
  const keyInput = el('input', {
    type: 'password',
    placeholder: 'tskey-auth-…（留空则走扫码/网页登录）',
    autocomplete: 'off',
  });
  body.appendChild(keyInput);
  body.appendChild(
    note('推送后桥接会自己下载对应平台助手并启动；首次需在设备行点「Tailscale 登录」完成一次授权，填了授权密钥就直接登录（老桥接不认授权密钥时，先在设备行点「更新桥接部件」）。'),
  );
  const ok = await modal({
    title: `推送第二波远程助手 · ${name}`,
    body,
    confirmLabel: '开始推送',
    cancelLabel: '取消',
  });
  if (!ok) return;
  const writeConfig = writeBox.checked && !writeBox.disabled;
  const authKey = keyInput.value.trim();
  const r = await api<PushHelperResult>('/v1/admin/mcp-hands/push-helper', 'POST', {
    endId: id,
    writeConfig,
    ...(authKey ? { authKey } : {}),
  });
  if (r.ok && r.data?.ok && r.data.result?.ok !== false) {
    const res = r.data.result;
    let applyNote = '';
    if (res?.writeConfig) {
      applyNote = res.applyPending
        ? ' · Tailscale 登录完成后自动下发模型配置'
        : res.applied
          ? ' · 已自动改好模型接口'
          : ` · 自动改配置未成功：${res.applyError || '可稍后点「下发远程配置」重试'}`;
    }
    toast(
      `已推送远程助手（${res?.platformKey || platformKey}${res?.adapter ? ' · 自动改配置' : ' · 仅隧道'}）${applyNote}`,
      { error: Boolean(res?.writeConfig && !res.applied && !res.applyPending) },
    );
    onDone?.();
    void watchForAuthQr(id, name, { expectAutoApply: Boolean(res?.applyPending) });
  } else {
    toast(r.data?.result?.error || r.data?.error || r.error || '推送助手失败', { error: true });
  }
}

function build(
  s: ProxyState,
  bridgeMap: Map<string, BridgeState>,
  bridgeError: string,
  onBridgeChanged: () => void,
  onScrollToConnect: () => void,
  latestVersion = '',
): HTMLElement {
  const wrap = el('div');
  if (s.health === null) {
    wrap.appendChild(statusBox('waiting', '正在读取设备状态…'));
    wrap.appendChild(skeleton('list', 3));
    return wrap;
  }

  const ends = endsOf(s);
  const tools = toolsMapOf(s);
  const allToolCount = Object.values(tools).reduce((n, list) => n + list.length, 0);
  const latestBridgeVersion = latestVersion;
  if (!ends.length) {
    wrap.appendChild(
      emptyState('还没有任何 agent 连上来。', { label: '怎么接一台', onClick: onScrollToConnect }),
    );
    wrap.appendChild(
      note('在下方「连接 agent 客户端」给要接入的 agent 生成专属口令，把 API 地址和口令填进它的模型设置，随便说一句话，它就会出现在这里。'),
    );
    return wrap;
  }

  const online = ends.filter(([, info]) => info.online === true).length;
  const verText = latestBridgeVersion ? ` · 最新桥接部件版本 v${latestBridgeVersion}` : '';
  wrap.appendChild(note(`一共 ${ends.length} 个 agent，现在在线 ${online} 个，共伸过来 ${allToolCount} 个工具${verText}。`));
  if (bridgeError) {
    wrap.appendChild(
      statusBox('err', `桥接状态暂时没读到（${bridgeError}）。下面桥接一列可能不准，点右上角「刷新」重试。`),
    );
  }

  const cards = el('div', { class: 'device-list' });
  for (const [id, info] of ends) {
    const list = tools[id] || [];
    const b = bridgeMap.get(id);
    const status = b?.status || '';
    const remoteOnly = Boolean(b?.remoteOnly);

    const box = el('div', { class: 'device-card' });
    const head = el('div', { class: 'device-head' });
    const nameBox = el('div', { class: 'device-name' });
    nameBox.appendChild(el('span', { class: 'device-title' }, esc(String(info.name || id))));
    if (info.name && info.name !== id) nameBox.appendChild(el('span', { class: 'muted mono device-id' }, esc(id)));
    head.appendChild(nameBox);
    const headRight = el('div', { class: 'row', style: 'gap:6px;align-items:center' });
    headRight.appendChild(info.online === true ? pill('在线', 'ok') : pill('离线', 'off'));
    headRight.appendChild(el('span', { class: 'muted', style: 'font-size:12px' }, esc(`工具 ${list.length} 个 · 最近联系 ${fmtTime(info.lastSeen)}`)));
    head.appendChild(headRight);
    box.appendChild(head);

    const meta = el('div', { class: 'row', style: 'gap:6px;align-items:center;flex-wrap:wrap;margin-top:8px' });
    const bridgePill = bridgeError && !b
      ? pill('桥接状态未知', 'warn')
      : remoteOnly
        ? pill('桥接已禁用', 'warn')
        : status === 'connected'
          ? pill('桥接已连接', 'ok')
          : b?.configured
            ? pill('桥接未连上', 'warn')
            : pill('未装桥接', 'off');
    if (remoteOnly) bridgePill.title = '桥接已禁用：只保留发消息与传文件，调用工具和后续桥接功能不可用';
    meta.appendChild(bridgePill);
    if (b?.bridgeVersion && !remoteOnly) {
      const verPill = latestBridgeVersion && versionOlder(b.bridgeVersion, latestBridgeVersion)
        ? pill(`桥接 v${b.bridgeVersion}（可更新）`, 'warn')
        : pill(`桥接 v${b.bridgeVersion}`, 'off');
      verPill.title = latestBridgeVersion
        ? `当前安装版本 v${b.bridgeVersion} · 最新桥接部件版本 v${latestBridgeVersion}`
        : `当前安装版本 v${b.bridgeVersion}`;
      meta.appendChild(verPill);
    }
    const tm = b?.tsnetMobile;
    if (tm?.enabled) {
      const tmPill = tm.ready
        ? pill('手机助手已就绪', 'ok')
        : tm.state === 'auth_required'
          ? pill('手机助手待登录', 'warn')
          : tm.state === 'error'
            ? pill('手机助手出错', 'err')
            : pill('手机助手启动中', 'off');
      tmPill.title = tm.error || (tm.ready ? `本机 127.0.0.1:${tm.localPort ?? 18787} 已就绪` : tm.state || '');
      meta.appendChild(tmPill);
      if (tm.state === 'auth_required' && tm.authUrl) {
        const authUrl = tm.authUrl;
        const authBtn = button('扫码登录', 'ghost', () => openTailscaleLoginQr(String(info.name || id), authUrl));
        authBtn.title = '登录页打不开？点「推送远程助手」并填 Tailscale 授权密钥重新推送';
        meta.appendChild(authBtn);
      }
      if (b?.autoApply) {
        const pendingPill = pill(tm.ready ? '正在下发模型配置' : '待自动下发模型配置', 'warn');
        pendingPill.title = 'Tailscale 登录就绪后会自动改写模型接口配置';
        meta.appendChild(pendingPill);
      } else if (b?.lastAutoApply && tm.ready && Date.now() - (Number(b.lastAutoApply.at) || 0) < 10 * 60 * 1000) {
        const la = b.lastAutoApply;
        const applyPill = pill(la.ok ? '模型配置已自动下发' : '模型配置自动下发失败', la.ok ? 'ok' : 'err');
        applyPill.title = la.ok ? la.baseUrl || '' : la.error || '';
        meta.appendChild(applyPill);
      }
    }
    box.appendChild(meta);

    const actions = el('div', { class: 'device-actions' });
    const moreBox = el('div', {
      class: 'device-more',
      style: 'display:none;flex-direction:column;gap:8px;margin-top:10px;padding-top:10px;border-top:1px solid rgba(127,127,127,0.18)',
    });
    const openGuide = (): void => void openBridgeGuide({ id, name: info.name || id }, { onDone: onBridgeChanged });
    const probeHand = async (btn: HTMLButtonElement): Promise<void> => {
      setLoading(btn, '探测中…');
      const r = await api<{ ok?: boolean; error?: string }>('/v1/admin/mcp-hands/probe', 'POST', { endId: id });
      setLoading(btn, null);
      if (r.ok && r.data?.ok !== false) {
        toast('已重新探测该 agent 的环境与配置可写性');
        onBridgeChanged();
      } else {
        toast(r.data?.error || r.error || '重新探测失败', { error: true });
      }
    };
    const applyConnection = async (btn: HTMLButtonElement): Promise<void> => {
      setLoading(btn, '下发中…');
      const r = await api<{
        ok?: boolean;
        error?: string;
        result?: { ok?: boolean; path?: string; adapter?: string; error?: string };
      }>('/v1/admin/mcp-hands/apply-connection', 'POST', { endId: id });
      setLoading(btn, null);
      const res = r.data?.result;
      if (r.ok && r.data?.ok && res?.ok !== false) {
        toast(`已下发远程配置${res?.path ? `：${res.path}` : ''}`);
      } else {
        toast(res?.error || r.data?.error || r.error || '下发远程配置失败', { error: true });
      }
    };
    const downloadHelper = async (btn: HTMLButtonElement): Promise<void> => {
      const st = getSettings();
      const platform = String(b?.probe?.platformKey || 'linux-arm64');
      const adapter = String(b?.probe?.recommendedAdapter || '');
      const path =
        `/v1/admin/mcp-hands/helper-bundle?endId=${encodeURIComponent(id)}&platform=${encodeURIComponent(platform)}` +
        `&writeConfig=${adapter ? 1 : 0}&adapter=${encodeURIComponent(adapter)}`;
      setLoading(btn, '下载中…');
      const res = await window.secretaryPavilion.download({ baseUrl: st.baseUrl, token: st.token, path }).catch(() => null);
      setLoading(btn, null);
      if (!res?.ok || !res.data) {
        toast(`下载失败（${res?.error || '未知错误'}）`, { error: true });
        return;
      }
      saveDownloadBlob(res.data, res.filename || `sp-helper-${id}.zip`);
      toast(`助手更新包已下载（${platform}${adapter ? ' · 自动改配置版' : ' · 仅隧道版'}）`);
    };
    const updateBridge = async (btn: HTMLButtonElement): Promise<void> => {
      setLoading(btn, '更新中…');
      const r = await api<{
        ok?: boolean;
        error?: string;
        message?: string;
        result?: { updated?: boolean; restartRequired?: boolean; version?: string; runningVersion?: string };
      }>('/v1/admin/mcp-hands/update-bridge', 'POST', { endId: id });
      setLoading(btn, null);
      if (r.ok && r.data?.ok) {
        const restart = Boolean(r.data.result?.restartRequired);
        const msg =
          r.data.message ||
          (restart
            ? `更新成功：桥接部件已写入 v${r.data.result?.version || '?'}，重启桥接/客户端插件后生效`
            : `更新成功：桥接部件已是 v${r.data.result?.version || '?'} 并已恢复工具`);
        toast(msg, restart ? { sticky: true } : undefined);
        onBridgeChanged();
      } else {
        toast(r.data?.error || r.error || '更新桥接部件失败', { error: true });
      }
    };
    const disableBridge = async (btn: HTMLButtonElement): Promise<void> => {
      const ok = await modal({
        title: `禁用 ${info.name || id} 的桥接部件？`,
        body: '禁用后远程仅保留发消息与传文件；调用工具以及后续桥接功能不可用。以后随时可在「更多 → 更新桥接部件」重新启用。',
        confirmLabel: '禁用桥接部件',
        cancelLabel: '取消',
        danger: true,
      });
      if (!ok) return;
      setLoading(btn, '禁用中…');
      const r = await api<{ ok?: boolean; error?: string }>('/v1/admin/mcp-hands/uninstall-bridge', 'POST', { endId: id });
      setLoading(btn, null);
      if (r.ok && r.data?.ok) {
        toast('已禁用桥接部件：远程仅保留消息与传文件');
        onBridgeChanged();
      } else {
        toast(r.data?.error || r.error || '禁用桥接部件失败', { error: true });
      }
    };

    // 主操作直接可见（最多 3 项），其余收进「更多」，每个都带一句说明
    actions.appendChild(button('看它最近一次请求', 'ghost', () => openLastRequest(id, String(info.name || id))));
    if (status === 'connected') {
      if (!remoteOnly) {
        actions.appendChild(
          button('推送手机助手', 'primary', () =>
            void openPushHelper(id, String(info.name || id), b?.probe || null, onBridgeChanged),
          ),
        );
      }
    } else {
      const bridgeBtn = button(b?.configured ? '检查桥接…' : '安装桥接…', 'primary', openGuide);
      attachBridgeTip(bridgeBtn, BRIDGE_TIP_TEXT);
      actions.appendChild(bridgeBtn);
    }

    if (b?.configured || status === 'connected') {
      const addMore = (label: string, desc: string, click: (btn: HTMLButtonElement) => void): void => {
        const row = el('div', { class: 'row', style: 'align-items:flex-start;gap:8px;flex-wrap:nowrap' });
        const btn = button(label, 'ghost');
        btn.classList.add('sm');
        btn.style.flexShrink = '0';
        btn.addEventListener('click', () => click(btn));
        row.appendChild(btn);
        row.appendChild(el('div', { class: 'muted', style: 'font-size:11.5px;line-height:1.5' }, esc(desc)));
        moreBox.appendChild(row);
      };
      if (status === 'connected' && !remoteOnly) {
        addMore('重新探测', '让桥接只读探测宿主平台、架构与可写配置（不读密钥）', (btn) => void probeHand(btn));
        addMore('下发远程配置', '把 agent 的模型接口切到本机隧道，原配置先备份', (btn) => void applyConnection(btn));
      }
      if (b?.configured) {
        addMore('重新安装桥接…', '重新生成并核对桥接包（同一 agent 的专属口令不变）', openGuide);
        addMore('下载助手更新包', '手动下载当前平台的手机助手覆盖包', (btn) => void downloadHelper(btn));
        addMore('更新桥接部件', '把新版桥接部件写到设备上（通常需重启桥接后生效）', (btn) => void updateBridge(btn));
        if (!remoteOnly) {
          addMore('禁用桥接部件', '只保留发消息与传文件，停止调用工具', (btn) => void disableBridge(btn));
        }
      }
      const moreBtn = button('更多 ▾', 'ghost');
      moreBtn.classList.add('sm');
      moreBtn.addEventListener('click', () => {
        const open = moreBox.style.display === 'none';
        moreBox.style.display = open ? 'flex' : 'none';
        moreBtn.textContent = open ? '收起 ▴' : '更多 ▾';
      });
      actions.appendChild(moreBtn);
    }
    for (const ab of Array.from(actions.querySelectorAll('button'))) ab.classList.add('sm');
    box.appendChild(actions);
    box.appendChild(moreBox);
    cards.appendChild(box);
  }
  wrap.appendChild(cards);

  if (allToolCount === 0) {
    wrap.appendChild(note('还没有 agent 伸过来工具。装好桥接的 agent 会自动把工具清单同步到这里。'));
  } else {
    const toolsCard = card(`工具清单（${allToolCount}）`);
    const toolRows: HTMLElement[][] = [];
    for (const [id, info] of ends) {
      const list = tools[id] || [];
      for (const tool of list) {
        const desc = String(tool.description || '—');
        const descCell = td(desc.length > 60 ? `${desc.slice(0, 60)}…` : desc);
        descCell.title = desc;
        toolRows.push([
          td(badge(String(info.name || id))),
          td(tool.name),
          td(`${id}__${tool.name}`),
          descCell,
          td(typeof tool.paramCount === 'number' ? String(tool.paramCount) : '—'),
        ]);
      }
    }
    toolsCard.appendChild(table(['Agent', '原始工具名', '注入给模型的名字', '说明', '参数'], toolRows));
    toolsCard.appendChild(
      note('此外还有代理内置工具（proxy__*）不需要设备接入，例如 core_read / core_write、memory_search / memory_append、transfer_file 等；模型会按当前手与点名授权自动选用。'),
    );
    wrap.appendChild(toolsCard);
  }
  return wrap;
}

export async function renderDevices(host: HTMLElement, opts?: { file?: string; sessionId?: string }): Promise<void> {
  void opts;
  const refreshBtn = button('刷新', 'ghost');
  const testBtn = button('试一句', 'ghost', () => {
    window.dispatchEvent(new CustomEvent('secretary-pavilion:open-testbench'));
  });
  const root = el('div');
  root.appendChild(
    pageHeader('Agent 与工具', '有哪些 agent 在线、每个伸过来哪些工具、怎么再接一个', [testBtn, refreshBtn]),
  );
  root.appendChild(note('每张 agent 卡片下方可「安装桥接…」：装好后秘书阁不用聊天就能直接调用它的工具、读写文件、装技能；「看它最近一次请求」可查看它发来的最近内容。'));

  const body = el('div');
  root.appendChild(body);
  const connectCard = renderMcpHandsCard();
  root.appendChild(connectCard);
  host.replaceChildren(root);
  const scrollToConnect = (): void => {
    connectCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  let bridgeMap = new Map<string, BridgeState>();
  let bridgeError = '';
  let latestBridgeVersion = '';
  let off: (() => void) | null = null;
  let lastKey = '';
  let lastState: ProxyState | null = null;

  const paint = (s: ProxyState): void => {
    const key = stateKey(s, bridgeMap, bridgeError, latestBridgeVersion);
    if (key === lastKey) return;
    lastKey = key;
    body.replaceChildren(build(s, bridgeMap, bridgeError, onBridgeChanged, scrollToConnect, latestBridgeVersion));
  };

  const refreshBridge = async (btn?: HTMLButtonElement): Promise<void> => {
    if (btn) setLoading(btn, '连接中…');
    const r = await api<{ ok?: boolean; ends?: EndBrief[]; latestBridgeVersion?: string }>('/v1/admin/mcp-hands');
    if (btn) setLoading(btn, null);
    if (!r.ok) {
      bridgeError = r.error || '刷新桥接连接失败';
      if (btn) toast(bridgeError, { error: true });
      lastKey = '';
      if (lastState) paint(lastState);
      return;
    }
    bridgeError = '';
    latestBridgeVersion = String(r.data?.latestBridgeVersion || '');
    const next = new Map<string, BridgeState>();
    for (const e of r.data?.ends || []) {
      next.set(e.id, {
        configured: Boolean(e.mcpConfigured),
        status: String(e.mcpStatus || ''),
        remoteOnly: Boolean(e.mcpRemoteOnly),
        bridgeVersion: String(e.bridgeVersion || ''),
        tsnetMobile: e.tsnetMobile || null,
        probe: e.probe || null,
        autoApply: e.autoApply === true,
        lastAutoApply: e.lastAutoApply || null,
      });
    }
    bridgeMap = next;
    lastKey = '';
    if (lastState) paint(lastState);
    if (btn) toast('已刷新桥接状态');
  };

  async function refreshBridgesWithReconnect(btn: HTMLButtonElement): Promise<void> {
    setLoading(btn, '正在重连…');
    const r = await api('/v1/admin/mcp-hands/refresh', 'POST', {});
    if (!r.ok) {
      setLoading(btn, null);
      toast(r.error || '重连桥接失败', { error: true });
      return;
    }
    setLoading(btn, null);
    toast('已重连 MCP 桥接并刷新状态');
    await refreshBridge();
  }

  function onBridgeChanged(): void {
    void refreshBridge();
  }

  refreshBtn.addEventListener('click', () => void refreshBridgesWithReconnect(refreshBtn));

  off = subscribe((s) => {
    if (!root.isConnected) {
      off?.();
      off = null;
      return;
    }
    lastState = s;
    paint(s);
  });
  void refreshBridge();
}
