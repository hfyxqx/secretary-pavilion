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
import { openTailscaleLoginQr } from './authQr.js';
import {
  BRIDGE_TIP_TEXT,
  openAuthQrOnce,
  openBridgeGuide,
  renderMcpHandsCard,
  watchForAuthQr,
  type EndBrief,
  type EnvironmentProbe,
  type LastAutoApply,
  type TsnetMobileStatus,
} from './mcpHands.js';

/**
 * Agent 与工具：已接入 agent 的在线状态、各自伸过来的工具、最近请求、桥接安装与基础连接。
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
  autoRemote?: boolean;
  autoRemoteState?: string;
  autoRemoteError?: string;
  autoRemoteAt?: number;
  remoteDisabled?: boolean;
  autoUpdateState?: string;
  autoUpdateError?: string;
  autoUpdateAt?: number;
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

async function downloadHelperPackage(id: string, platformKey: string, adapter: string, btn: HTMLButtonElement): Promise<void> {
  const st = getSettings();
  const platform = platformKey || 'linux-arm64';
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
      bridgeMap.get(id)?.autoRemote === false ? false : true,
      bridgeMap.get(id)?.autoRemoteState || '',
      bridgeMap.get(id)?.autoRemoteError || '',
      bridgeMap.get(id)?.remoteDisabled === true,
      bridgeMap.get(id)?.autoUpdateState || '',
      bridgeMap.get(id)?.autoUpdateError || '',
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

async function openPushHelper(id: string, name: string, probe: EnvironmentProbe | null, onDone?: () => void): Promise<void> {
  let curProbe: EnvironmentProbe | null = probe;
  const body = el('div');
  const platformNote = note('');
  const adapterNote = note('');
  body.appendChild(platformNote);
  body.appendChild(adapterNote);
  const reprobeBtn = button('重新探测', 'ghost');
  const probeRow = el('div', { class: 'row', style: 'gap:6px;align-items:center;margin-top:6px;flex-wrap:wrap' });
  probeRow.appendChild(reprobeBtn);
  probeRow.appendChild(el('span', { class: 'muted', style: 'font-size:12px' }, '桥接已连上但仍未探测到？先更新第一波桥接部件，再点这里。'));
  body.appendChild(probeRow);
  const writeLabel = el('label', { class: 'row', style: 'gap:6px;align-items:center;margin-top:8px;cursor:pointer' });
  const writeBox = el('input', { type: 'radio', name: `sp-helper-write-${id}` });
  writeBox.disabled = true;
  writeLabel.appendChild(writeBox);
  writeLabel.appendChild(el('span', {}, '带自动改配置版（推送后自动把模型接口改到手机本机隧道）'));
  body.appendChild(writeLabel);
  const tunnelLabel = el('label', { class: 'row', style: 'gap:6px;align-items:center;margin-top:4px;cursor:pointer' });
  const tunnelBox = el('input', { type: 'radio', name: `sp-helper-write-${id}` });
  tunnelBox.checked = true;
  tunnelLabel.appendChild(tunnelBox);
  tunnelLabel.appendChild(el('span', {}, '仅隧道版（不碰 agent 配置，只提供 127.0.0.1 通道）'));
  body.appendChild(tunnelLabel);

  const applyProbe = (p: EnvironmentProbe | null): void => {
    curProbe = p;
    const platformKey = p?.platformKey || '未探测到（点「重新探测」重试）';
    platformNote.textContent = `目标平台：${platformKey}${p?.osRelease ? ` · ${p.osRelease}` : ''}${p?.android?.isAndroid ? ` · Android${p.android.termux ? '/Termux' : ''}${p.android.proot ? ' proot' : ''}` : ''}`;
    const adapter = String(p?.recommendedAdapter || '');
    const adaptersText = (p?.configAdapters || [])
      .map((a) => `${a.id || a.label || '?'}：${a.writable ? '可写' : '不可写'}（${a.path || ''}）`)
      .join('；');
    adapterNote.textContent = `可自动改写的配置：${adapter || '未探测到'}${adaptersText ? ` · ${adaptersText}` : ''}`;
    adapterNote.className = adapter ? 'note' : 'note warn';
    const hadAdapter = !writeBox.disabled;
    writeBox.disabled = !adapter;
    if (!adapter) {
      writeBox.checked = false;
      tunnelBox.checked = true;
    } else if (!hadAdapter) {
      writeBox.checked = true;
    } else if (!writeBox.checked && !tunnelBox.checked) {
      writeBox.checked = true;
    }
  };
  applyProbe(curProbe);

  let reprobing = false;
  let dialogOpen = true;
  let probeUpdated = false;
  const reprobe = async (): Promise<void> => {
    if (reprobing) return;
    reprobing = true;
    setLoading(reprobeBtn, '探测中…');
    const r = await api<{ ok?: boolean; error?: string; result?: EnvironmentProbe }>(
      '/v1/admin/mcp-hands/probe',
      'POST',
      { endId: id },
    );
    reprobing = false;
    setLoading(reprobeBtn, null);
    if (r.ok && r.data?.ok && r.data.result) {
      applyProbe(r.data.result);
      probeUpdated = true;
      if (!dialogOpen) onDone?.();
      return;
    }
    if (dialogOpen) {
      toast(r.data?.error || r.error || '探测失败，先确认第一波桥接已连接并刷新', { error: true });
    }
  };
  reprobeBtn.addEventListener('click', () => void reprobe());
  body.appendChild(el('label', { style: 'display:block;margin-top:10px' }, '授权密钥（可选，登录页打不开时免扫码）'));
  const keyInput = el('input', {
    type: 'password',
    placeholder: 'tskey-auth-…（留空则走扫码/网页登录）',
    autocomplete: 'off',
  });
  body.appendChild(keyInput);
  body.appendChild(
    note('推送后桥接会自己下载对应平台助手并启动；首次需在设备行点「扫码登录」完成一次授权，填了授权密钥就直接登录（老桥接不认授权密钥时，先在设备行点「更新桥接部件」）。'),
  );
  const offlineRow = el('div', { class: 'row', style: 'margin-top:10px;flex-wrap:wrap' });
  const offlineBtn = button('下载离线助手更新包', 'ghost', () =>
    void downloadHelperPackage(
      id,
      String(curProbe?.platformKey || 'linux-arm64'),
      String(curProbe?.recommendedAdapter || ''),
      offlineBtn,
    ),
  );
  offlineRow.appendChild(offlineBtn);
  body.appendChild(offlineRow);
  body.appendChild(note('桥接自动下载失败或连不上时，可下载离线包放到设备里覆盖安装。'));
  const answer = modal({
    title: `推送第二波远程助手 · ${name}`,
    body,
    confirmLabel: '开始推送',
    cancelLabel: '取消',
  });
  if (!curProbe) void reprobe();
  const ok = await answer;
  dialogOpen = false;
  // 探测结果只在弹窗关闭后回写设备列表：重画会替换原按钮，弹窗会被 watchOpener 自动关掉
  if (probeUpdated) onDone?.();
  if (!ok) return;
  const writeConfig = writeBox.checked && !writeBox.disabled;
  const authKey = keyInput.value.trim();
  toast('正在推送远程助手…等待桥接下载并启动（可能要半分钟），完成后会提示结果', { sticky: true });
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
        ? ' · Tailscale 登录完成后自动替换为远程配置'
        : res.applied
          ? ' · 已替换为远程配置'
          : ` · 替换为远程配置未成功：${res.applyError || '可稍后点「下发远程配置」重试'}`;
    }
    toast(
      `已推送远程助手（${res?.platformKey || curProbe?.platformKey || '未知平台'}${res?.adapter ? ' · 自动改配置' : ' · 仅隧道'}）${applyNote}`,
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
      note('在下方「连接 agent 客户端」给要接入的 agent 生成专属密钥，把 API 地址和专属密钥填进TA的模型设置，随便说一句话，TA就会出现在这里。'),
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
    if (b?.autoUpdateState === 'updating') {
      meta.appendChild(pill('正在自动更新桥接', 'off'));
    } else if (b?.autoUpdateState === 'updated') {
      const upPill = pill('桥接已自动更新', 'ok');
      upPill.title = '连上后检测到新版本并已自动热重启生效';
      meta.appendChild(upPill);
    } else if (b?.autoUpdateState === 'restart_required') {
      const rsPill = pill('桥接已更新，待重启生效', 'warn');
      rsPill.title = b.autoUpdateError || '已写入新版本，需重启桥接/客户端插件或换装外壳后生效';
      meta.appendChild(rsPill);
    } else if (b?.autoUpdateState === 'failed') {
      const failPill = pill('桥接自动更新失败', 'err');
      failPill.title = b.autoUpdateError || '可点「更新桥接部件」手动重试';
      meta.appendChild(failPill);
    }
    const tm = b?.tsnetMobile;
    if (tm?.enabled) {
      const tmPill = tm.ready
        ? pill('远程助手已就绪', 'ok')
        : tm.state === 'auth_required'
          ? pill('远程助手待登录', 'warn')
          : tm.state === 'error'
            ? pill('远程助手出错', 'err')
            : pill('远程助手启动中', 'off');
      tmPill.title = tm.error || (tm.ready ? `本机 127.0.0.1:${tm.localPort ?? 18787} 已就绪` : tm.state || '');
      meta.appendChild(tmPill);
      if (tm.state === 'auth_required' && tm.authUrl) {
        const authUrl = tm.authUrl;
        const authBtn = button('扫码登录', 'ghost', () => openTailscaleLoginQr(String(info.name || id), authUrl, id));
        authBtn.title = '登录页打不开？点「推送远程助手」并填 Tailscale 授权密钥重新推送';
        meta.appendChild(authBtn);
      }
      if (b?.autoApply) {
        const pendingPill = pill(tm.ready ? '正在替换为远程配置' : '待替换为远程配置', 'warn');
        pendingPill.title = 'Tailscale 登录就绪后会把模型接口替换为远程配置';
        meta.appendChild(pendingPill);
      } else if (b?.lastAutoApply && tm.ready && Date.now() - (Number(b.lastAutoApply.at) || 0) < 10 * 60 * 1000) {
        const la = b.lastAutoApply;
        const applyPill = pill(la.ok ? '已替换为远程配置' : '替换为远程配置失败', la.ok ? 'ok' : 'err');
        applyPill.title = la.ok ? la.baseUrl || '' : la.error || '';
        meta.appendChild(applyPill);
      }
    }
    if (b?.configured && tm && tm.enabled === true) {
      // 已启用远程助手（由上方 tm 状态区展示）
    } else if (b?.remoteDisabled === true) {
      const disPill = pill('远程助手已禁用', 'off');
      disPill.title = '已手动禁用远程助手；以后可重新推送';
      meta.appendChild(disPill);
    } else if (b?.autoRemoteState === 'pending') {
      const pend = pill('远程助手待推送', 'warn');
      pend.title = b.autoRemoteError || '条件就绪后会自动推送远程助手';
      meta.appendChild(pend);
    } else if (b?.autoRemoteState === 'pushing') {
      meta.appendChild(pill('正在自动推送远程助手', 'off'));
    } else if (b?.autoRemoteState === 'failed') {
      const fail = pill('远程助手自动安装失败', 'err');
      fail.title = b.autoRemoteError || '可点「推送远程助手」重试';
      meta.appendChild(fail);
    }
    const bridgeDetected = status === 'connected' || Boolean(b?.bridgeVersion) || Boolean(b?.probe) || remoteOnly;
    const remoteDetected = tm?.enabled === true;
    const disableWrap = el('div', { class: 'row', style: 'margin-left:auto;gap:6px;align-items:center' });
    if (remoteDetected) {
      const disRemoteBtn = button('禁用远程', 'ghost', async () => {
        const ok = await modal({
          title: `禁用 ${info.name || id} 的远程助手？`,
          body: '禁用后会停掉这台设备的远程隧道助手，改回局域网/本机直连；桥接工具仍保持可用。以后需要时可再手动推送远程助手。',
          confirmLabel: '禁用远程助手',
          cancelLabel: '取消',
          danger: true,
        });
        if (!ok) return;
        setLoading(disRemoteBtn, '禁用中…');
        const r = await api<{ ok?: boolean; error?: string }>('/v1/admin/mcp-hands/disable-remote', 'POST', { endId: id });
        setLoading(disRemoteBtn, null);
        if (r.ok && r.data?.ok) {
          toast('已禁用远程助手：改回局域网/本机直连');
          onBridgeChanged();
        } else {
          toast(r.data?.error || r.error || '禁用远程助手失败', { error: true });
        }
      });
      disRemoteBtn.classList.add('sm');
      disRemoteBtn.title = '停掉该端的远程隧道助手并恢复直连';
      disableWrap.appendChild(disRemoteBtn);
    }
    if (bridgeDetected && !remoteOnly) {
      const disBtn = button('禁用桥接', 'ghost', async () => {
        const ok = await modal({
          title: `禁用 ${info.name || id} 的桥接部件？`,
          body: '禁用后远程仅保留发消息与传文件；调用工具以及后续桥接功能不可用。以后随时可用设备卡片的「更新桥接部件 / 重新启用桥接」恢复。',
          confirmLabel: '禁用桥接部件',
          cancelLabel: '取消',
          danger: true,
        });
        if (!ok) return;
        setLoading(disBtn, '禁用中…');
        const r = await api<{ ok?: boolean; error?: string }>('/v1/admin/mcp-hands/uninstall-bridge', 'POST', { endId: id });
        setLoading(disBtn, null);
        if (r.ok && r.data?.ok) {
          toast('已禁用桥接部件：远程仅保留消息与传文件');
          onBridgeChanged();
        } else {
          toast(r.data?.error || r.error || '禁用桥接部件失败', { error: true });
        }
      });
      disBtn.classList.add('sm');
      disBtn.title = '只保留发消息与传文件，停止调用工具；以后可用「更新桥接部件」重新启用';
      disableWrap.appendChild(disBtn);
    }
    if (disableWrap.childElementCount > 0) meta.appendChild(disableWrap);
    box.appendChild(meta);

    const actions = el('div', { class: 'device-actions' });
    const openGuide = (): void => void openBridgeGuide({ id, name: info.name || id }, { onDone: onBridgeChanged });
    const openReinstall = (): void =>
      void openBridgeGuide({ id, name: info.name || id }, { onDone: onBridgeChanged, reinstall: true });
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

    // 卡片只留当前最有用的操作：看请求 / 安装或检查桥接（未连）/ 推送远程助手（已连）/ 就绪后才给下发配置 / 仅版本旧或已禁用时给更新
    actions.appendChild(button('看TA最近一次请求', 'ghost', () => openLastRequest(id, String(info.name || id))));
    if (status !== 'connected') {
      const bridgeBtn = button(b?.configured ? '检查桥接…' : '安装桥接…', 'primary', openGuide);
      attachBridgeTip(bridgeBtn, BRIDGE_TIP_TEXT);
      actions.appendChild(bridgeBtn);
    } else if (!remoteOnly) {
      const canManualPush = b?.remoteDisabled === true || b?.autoRemoteState === 'failed' || b?.autoRemoteState === 'pending';
      if (canManualPush) {
        actions.appendChild(
          button(b?.autoRemoteState === 'failed' ? '重试推送远程助手' : '推送远程助手', 'primary', () =>
            void openPushHelper(id, String(info.name || id), b?.probe || null, onBridgeChanged),
          ),
        );
      }
      if (b?.tsnetMobile?.ready) {
        const applyBtn = button('下发远程配置', 'ghost');
        applyBtn.addEventListener('click', () => void applyConnection(applyBtn));
        actions.appendChild(applyBtn);
      }
    }
    if (bridgeDetected) {
      const reinstallBtn = button('换装桥接…', 'ghost', openReinstall);
      reinstallBtn.title = '重新发一句 msg 指令换装/切换桥接版本（按当前专属密钥生成对应安装包）';
      actions.appendChild(reinstallBtn);
    }
    const needsBridgeUpdate = Boolean(
      b?.configured && bridgeDetected && (remoteOnly || (latestBridgeVersion && versionOlder(String(b.bridgeVersion || ''), latestBridgeVersion))),
    );
    if (needsBridgeUpdate) {
      const updateBtn = button(remoteOnly ? '重新启用桥接' : '更新桥接部件', 'ghost');
      updateBtn.addEventListener('click', () => void updateBridge(updateBtn));
      actions.appendChild(updateBtn);
    }
    for (const ab of Array.from(actions.querySelectorAll('button'))) ab.classList.add('sm');
    box.appendChild(actions);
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
  root.appendChild(note('每张 agent 卡片下方可「安装桥接…」：装好后秘书阁不用聊天就能直接调用TA的工具、读写文件、装技能；「看TA最近一次请求」可查看TA发来的最近内容。'));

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
        autoRemote: e.autoRemote !== false,
        autoRemoteState: String(e.autoRemoteState || ''),
        autoRemoteError: String(e.autoRemoteError || ''),
        autoRemoteAt: Number(e.autoRemoteAt) || 0,
        remoteDisabled: e.remoteDisabled === true,
        autoUpdateState: String(e.autoUpdateState || ''),
        autoUpdateError: String(e.autoUpdateError || ''),
        autoUpdateAt: Number(e.autoUpdateAt) || 0,
      });
    }
    for (const e of r.data?.ends || []) {
      const tm = e.tsnetMobile;
      if (tm?.state === 'auth_required' && tm.authUrl) openAuthQrOnce(String(e.name || e.id), tm.authUrl, e.id);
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
