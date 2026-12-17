import { api, el, esc, fmtTime } from '../shared.js';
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
import { BRIDGE_TIP_TEXT, openBridgeGuide, renderMcpHandsCard, type EndBrief, type EnvironmentProbe, type TsnetMobileStatus } from './mcpHands.js';

/**
 * 设备与工具：设备在线状态、每台伸过来的工具、最近请求、桥接安装与接入新设备。
 */

interface EndInfo {
  name?: string;
  lastSeen?: number;
  online?: boolean;
}

interface BridgeState {
  configured: boolean;
  status: string;
  tsnetMobile?: TsnetMobileStatus | null;
  probe?: EnvironmentProbe | null;
}

interface ToolInfo {
  name: string;
  description?: string;
  paramCount?: number;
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

function stateKey(s: ProxyState, bridgeMap: Map<string, BridgeState>): string {
  return JSON.stringify([
    s.health === null,
    endsOf(s).map(([id, info]) => [
      id,
      String(info.name ?? ''),
      info.online === true,
      fmtTime(info.lastSeen),
      bridgeMap.get(id)?.configured || false,
      bridgeMap.get(id)?.status || '',
      bridgeMap.get(id)?.tsnetMobile?.state || '',
      bridgeMap.get(id)?.tsnetMobile?.authUrl || '',
      bridgeMap.get(id)?.probe?.platformKey || '',
      bridgeMap.get(id)?.probe?.recommendedAdapter || '',
    ]),
    toolsMapOf(s),
  ]);
}

let tipNode: HTMLElement | null = null;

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
  window.addEventListener('scroll', hideBridgeTip, true);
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
    const messages: Array<{ role?: string; content?: string }> = Array.isArray(data.messages) ? data.messages : [];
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
      pre.textContent = String(m.content ?? '');
      item.appendChild(pre);
      d.body.appendChild(item);
    }
  })();
}

interface DshShareResult {
  ok?: boolean;
  endId?: string;
  filename?: string;
  file?: string;
  link?: string;
  baseUrl?: string;
  apiKey?: string;
  providerRoute?: string;
  error?: string;
}

interface PushHelperResult {
  ok?: boolean;
  error?: string;
  result?: { ok?: boolean; platformKey?: string; adapter?: string; localPort?: number; binaryBytes?: number; error?: string };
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
  writeLabel.appendChild(el('span', {}, '带自动改配置版（桥接可下发 apply_connection 改模型配置）'));
  body.appendChild(writeLabel);
  const tunnelLabel = el('label', { class: 'row', style: 'gap:6px;align-items:center;margin-top:4px;cursor:pointer' });
  const tunnelBox = el('input', { type: 'radio', name: `sp-helper-write-${id}` });
  tunnelBox.checked = !adapter;
  tunnelLabel.appendChild(tunnelBox);
  tunnelLabel.appendChild(el('span', {}, '仅隧道版（不碰 agent 配置，只提供 127.0.0.1 通道）'));
  body.appendChild(tunnelLabel);
  body.appendChild(
    note('推送后桥接会自己下载对应平台助手并启动；首次需在设备行点「Tailscale 登录」完成一次授权。'),
  );
  const ok = await modal({
    title: `推送第二波远程助手 · ${name}`,
    body,
    confirmLabel: '开始推送',
    cancelLabel: '取消',
  });
  if (!ok) return;
  const writeConfig = writeBox.checked && !writeBox.disabled;
  const r = await api<PushHelperResult>('/v1/admin/mcp-hands/push-helper', 'POST', { endId: id, writeConfig });
  if (r.ok && r.data?.ok && r.data.result?.ok !== false) {
    toast(
      `已推送远程助手（${r.data.result?.platformKey || platformKey}${r.data.result?.adapter ? ' · 自动改配置' : ' · 仅隧道'}）`,
    );
    onDone?.();
  } else {
    toast(r.data?.result?.error || r.data?.error || r.error || '推送助手失败', { error: true });
  }
}

async function openDshShare(id: string, name: string): Promise<void> {
  const r = await api<DshShareResult>(`/v1/admin/mcp-hands/dsh-share?endId=${encodeURIComponent(id)}`);
  if (!r.ok || !r.data?.ok) {
    toast(r.data?.error || r.error || '生成 DSH Go 配置分享失败', { error: true });
    return;
  }
  const s = r.data;
  const body = el('div');
  body.appendChild(note('DSH Go 的分享配置会剥离密钥：导入渠道后还要把下面的 API Key 填进该渠道一次。'));
  const ol = el('ol', { style: 'padding-left:18px;font-size:12.5px;line-height:1.8' });
  ol.appendChild(el('li', {}, esc(`把 ${s.filename || '配置文件'} 发到手机并用 DSH Go 打开，或在 DSH Go 里转发分享链接。`)));
  ol.appendChild(el('li', {}, esc(`确认导入渠道 ${s.providerRoute || 'custom-secretary-pavilion'}（模型接口 ${s.baseUrl || ''}）。`)));
  ol.appendChild(el('li', {}, '到「设置 → 模型 → 自定义渠道」里把 API Key 填成下面的专属口令（只需补一次）。'));
  body.appendChild(ol);
  body.appendChild(copyField('分享链接', s.link || '', '发给 DSH Go 打开/分享给它导入。'));
  body.appendChild(copyField('API Key（导入后补填）', s.apiKey || '', '该 agent 的专属口令。'));
  const dlRow = el('div', { class: 'row', style: 'margin-top:10px' });
  const dl = button(`下载 ${s.filename || '配置文件'}`, 'ghost', () => {
    const blob = new Blob([s.file || ''], { type: 'application/vnd.dshgo+json' });
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = s.filename || 'sp-dsh.dshgo';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  });
  dlRow.appendChild(dl);
  body.appendChild(dlRow);
  await modal({ title: `DSH Go 配置分享 · ${name}`, body, confirmLabel: '关闭', cancelLabel: '取消' });
}

function renderNewDeviceCard(): HTMLElement {
  const box = card('接一台新设备（通用 OpenAI 接口）');
  const body = el('div');
  body.appendChild(skeleton('detail', 2));
  box.appendChild(body);
  void (async () => {
    const r = await api<{ baseUrl?: string; chatEndpoint?: string; token?: string }>('/v1/admin/setup/client-config');
    body.replaceChildren();
    if (!r.ok) {
      body.appendChild(statusBox('err', r.error || '读取接入信息失败'));
      return;
    }
    const cfg = r.data || {};
    body.appendChild(
      note('任何支持 OpenAI 兼容接口的客户端都可以先从这里接入；需要无会话工具调用或接收技能时，再在设备行或下方给对应 agent 安装桥接。'),
    );
    body.appendChild(copyField('完整端点（chat/completions）', cfg.chatEndpoint || '', '客户端要求填「模型接口 / Chat Completions URL」时用这条。'));
    body.appendChild(copyField('基础地址（Base URL）', cfg.baseUrl ? `${cfg.baseUrl}/v1` : '', '客户端会自己补 /chat/completions 时用这条。'));
    body.appendChild(
      copyField(
        '访问口令（Bearer Token）',
        cfg.token || '（未设置，可留空）',
        cfg.token ? '和「远程访问」里的口令是同一个。' : '当前没有设置鉴权口令；建议到「远程访问」生成一个。',
      ),
    );
    const row = el('div', { class: 'row', style: 'margin-top:10px' });
    const probeBtn = button('探测一下能不能连', 'ghost');
    const out = el('div', { style: 'margin-top:8px' });
    probeBtn.addEventListener('click', async () => {
      setLoading(probeBtn, '检测中…');
      const p = await api<{ ok?: boolean; status?: number; error?: string; url?: string }>('/v1/admin/setup/probe', 'POST');
      setLoading(probeBtn, null);
      out.replaceChildren(
        p.ok && p.data?.ok
          ? statusBox('ok', `连接正常（HTTP ${p.data.status ?? 200}）`)
          : statusBox('err', `没连上：${p.data?.error || p.error || `HTTP ${p.data?.status ?? '?'}`}`),
      );
    });
    row.appendChild(probeBtn);
    body.appendChild(row);
    body.appendChild(out);
  })();
  return box;
}

function build(s: ProxyState, bridgeMap: Map<string, BridgeState>, onBridgeChanged: () => void): HTMLElement {
  const wrap = el('div');
  if (s.health === null) {
    wrap.appendChild(statusBox('waiting', '正在读取设备状态…'));
    wrap.appendChild(skeleton('list', 3));
    return wrap;
  }

  const ends = endsOf(s);
  const tools = toolsMapOf(s);
  const allToolCount = Object.values(tools).reduce((n, list) => n + list.length, 0);
  if (!ends.length) {
    wrap.appendChild(emptyState('还没有任何设备连上来。'));
    wrap.appendChild(
      note('在上面「接一台新设备」或下方「连接 agent 客户端 → 普通连接」里生成接入信息，填进客户端的模型设置里，随便说一句话，它就会出现在这里。'),
    );
    return wrap;
  }

  const online = ends.filter(([, info]) => info.online === true).length;
  wrap.appendChild(note(`一共 ${ends.length} 台，现在在线 ${online} 台，共伸过来 ${allToolCount} 个工具。`));

  const rows = ends.map(([id, info]) => {
    const name = el('div');
    const title = el('div', { style: 'font-weight:600' });
    title.textContent = String(info.name || id);
    name.appendChild(title);
    if (info.name && info.name !== id) {
      const sub = el('div', { class: 'muted mono', style: 'font-size:var(--fs-12);margin-top:2px' });
      sub.textContent = id;
      name.appendChild(sub);
    }
    const state = info.online === true ? pill('在线', 'ok') : pill('离线', 'off');
    const list = tools[id] || [];

    const b = bridgeMap.get(id);
    const status = b?.status || '';
    const bridgeCell = el('div', { class: 'row', style: 'align-items:center;gap:6px;flex-wrap:wrap' });
    bridgeCell.appendChild(
      status === 'connected' ? pill('桥接已连接', 'ok') : b?.configured ? pill('桥接未连上', 'warn') : pill('未装桥接', 'off'),
    );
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
      bridgeCell.appendChild(tmPill);
      if (tm.state === 'auth_required' && tm.authUrl) {
        const loginBtn = button('Tailscale 登录', 'ghost', () => window.open(tm.authUrl, '_blank'));
        loginBtn.style.fontSize = '11.5px';
        loginBtn.style.padding = '2px 8px';
        bridgeCell.appendChild(loginBtn);
      }
    }
    const btn = button(
      status === 'connected' ? '重新安装桥接…' : b?.configured ? '检查桥接…' : '安装桥接…',
      'ghost',
      () => void openBridgeGuide({ id, name: info.name || id }, { onDone: onBridgeChanged }),
    );
    btn.style.fontSize = '11.5px';
    btn.style.padding = '2px 8px';
    attachBridgeTip(btn, BRIDGE_TIP_TEXT);
    bridgeCell.appendChild(btn);

    const actionCell = el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' });
    const reqBtn = button('看它最近一次请求', 'ghost', () => openLastRequest(id, String(info.name || id)));
    reqBtn.style.fontSize = '11.5px';
    reqBtn.style.padding = '2px 8px';
    actionCell.appendChild(reqBtn);
    if (/dsh/i.test(`${id} ${info.name || ''}`)) {
      const dshBtn = button('DSH 配置分享', 'ghost', () => void openDshShare(id, String(info.name || id)));
      dshBtn.style.fontSize = '11.5px';
      dshBtn.style.padding = '2px 8px';
      actionCell.appendChild(dshBtn);
    }
    if (status === 'connected') {
      const pushBtn = button('推送远程助手', 'ghost', () =>
        void openPushHelper(id, String(info.name || id), b?.probe || null, onBridgeChanged),
      );
      pushBtn.style.fontSize = '11.5px';
      pushBtn.style.padding = '2px 8px';
      actionCell.appendChild(pushBtn);
      const applyBtn = button('下发连接配置', 'ghost', async () => {
        setLoading(applyBtn, '下发中…');
        const r = await api<{ ok?: boolean; error?: string; result?: { ok?: boolean; path?: string; adapter?: string; error?: string } }>(
          '/v1/admin/mcp-hands/apply-connection',
          'POST',
          { endId: id },
        );
        setLoading(applyBtn, null);
        const res = r.data?.result;
        if (r.ok && r.data?.ok && res?.ok !== false) {
          toast(`已下发连接配置${res?.path ? `：${res.path}` : ''}`);
        } else {
          toast(res?.error || r.data?.error || r.error || '下发连接配置失败', { error: true });
        }
      });
      applyBtn.style.fontSize = '11.5px';
      applyBtn.style.padding = '2px 8px';
      actionCell.appendChild(applyBtn);
    }

    return [
      td(name),
      td(state),
      td(`${list.length} 个`),
      td(bridgeCell),
      td(fmtTime(info.lastSeen)),
      td(actionCell),
    ];
  });
  wrap.appendChild(table(['设备', '状态', '工具', '桥接', '最近一次联系', '操作'], rows));

  const toolsCard = card(`工具清单（${allToolCount}）`);
  const toolRows: HTMLElement[][] = [];
  for (const [id, info] of ends) {
    const list = tools[id] || [];
    for (const tool of list) {
      toolRows.push([
        td(badge(String(info.name || id))),
        td(tool.name),
        td(`${id}__${tool.name}`),
        td(tool.description || '—'),
        td(typeof tool.paramCount === 'number' ? String(tool.paramCount) : '—'),
      ]);
    }
  }
  if (!toolRows.length) {
    toolsCard.appendChild(note('还没有设备伸过来工具。'));
  } else {
    toolsCard.appendChild(table(['设备', '原始工具名', '注入给模型的名字', '说明', '参数'], toolRows));
  }
  wrap.appendChild(toolsCard);
  return wrap;
}

export async function renderDevices(host: HTMLElement, opts?: { file?: string; sessionId?: string }): Promise<void> {
  void opts;
  const refreshBtn = button('刷新桥接连接', 'ghost');
  const testBtn = button('试一句', 'ghost', () => {
    window.dispatchEvent(new CustomEvent('secretary-pavilion:open-testbench'));
  });
  const root = el('div');
  root.appendChild(
    pageHeader('设备与工具', '有哪些设备在线、每台伸过来哪些工具、怎么再接一台', [testBtn, refreshBtn]),
  );
  root.appendChild(note('每台设备右侧可「安装桥接…」：装好后秘书阁不用聊天就能直接调用它的工具、读写文件、装技能；「看它最近一次请求」可查看它发来的最近内容。'));

  const body = el('div');
  root.appendChild(body);
  root.appendChild(renderNewDeviceCard());
  root.appendChild(renderMcpHandsCard());
  host.replaceChildren(root);

  let bridgeMap = new Map<string, BridgeState>();
  let off: (() => void) | null = null;
  let lastKey = '';
  let lastState: ProxyState | null = null;

  const paint = (s: ProxyState): void => {
    const key = stateKey(s, bridgeMap);
    if (key === lastKey) return;
    lastKey = key;
    body.replaceChildren(build(s, bridgeMap, onBridgeChanged));
  };

  const refreshBridge = async (btn?: HTMLButtonElement): Promise<void> => {
    if (btn) setLoading(btn, '连接中…');
    const r = await api<{ ok?: boolean; ends?: EndBrief[] }>('/v1/admin/mcp-hands');
    if (btn) setLoading(btn, null);
    if (!r.ok) {
      if (btn) toast(r.error || '刷新桥接连接失败', { error: true });
      return;
    }
    const next = new Map<string, BridgeState>();
    for (const e of r.data?.ends || []) {
      next.set(e.id, {
        configured: Boolean(e.mcpConfigured),
        status: String(e.mcpStatus || ''),
        tsnetMobile: e.tsnetMobile || null,
        probe: e.probe || null,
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
