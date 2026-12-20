import { api, el, esc, getSettings } from '../shared.js';
import { writeClipboard } from '../clipboard.js';
import { button, card, modal, note, pill, setLoading, toast } from '../ui.js';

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

/** 为某个已接入的 agent 打开“安装桥接”引导：教程 + 下载压缩包 + 复制给 agent 的提示词；完成后自动保存连接配置。 */
export async function openBridgeGuide(end: EndBrief, { onDone }: { onDone?: () => void } = {}): Promise<void> {
  const r = await api<BridgeGuide>(`/v1/admin/mcp-hands/guide?endId=${encodeURIComponent(end.id)}`);
  if (!r.ok || !r.data) {
    toast(r.error || '生成安装引导失败', { error: true });
    return;
  }
  const g = r.data;
  let current = g;
  const body = el('div', { class: 'bridge-guide' });
  body.appendChild(el('div', { class: 'bridge-guide-intro' }, '在TA所在设备装好桥接：按步骤做，或直接点「复制给TA的提示词」发给TA自己装。'));
  const ol = el('ol', { class: 'bridge-guide-steps' });
  for (const step of g.tutorial) {
    const li = el('li');
    li.textContent = step;
    ol.appendChild(li);
  }
  body.appendChild(ol);
  const standaloneRow = el('label', { class: 'bridge-guide-standalone' });
  const standaloneBox = el('input', { type: 'checkbox' }) as HTMLInputElement;
  standaloneBox.disabled = g.standaloneAllowed !== true;
  standaloneBox.checked = g.standalone === true;
  standaloneRow.appendChild(standaloneBox);
  standaloneRow.appendChild(el('span', {}, '关闭客户端后也保持连接（手动可选，仅代理与客户端在同一台设备时可用）'));
  body.appendChild(standaloneRow);
  const standaloneHint = el('div', { class: 'bridge-guide-hint' });
  standaloneHint.textContent = g.standaloneAllowed
    ? '默认随客户端启动/退出；勾选后会额外让 agent 配置后台常驻（不开客户端也能连）。'
    : '默认随客户端启动/退出；仅代理与客户端在同一台设备时可开启“关闭客户端后也保持连接”。';
  body.appendChild(standaloneHint);
  const row = el('div', { class: 'bridge-guide-actions' });
  row.appendChild(button(`下载桥接压缩包（${g.bundleFilename}）`, 'ghost', () => void downloadBundle(g)));
  row.appendChild(
    button('复制给TA的提示词', 'ghost', async () => {
      const ok = await writeClipboard(current.prompt);
      toast(ok ? `提示词已复制，可以直接发给 ${g.name}` : '复制失败', { error: !ok });
    }),
  );
  body.appendChild(row);
  const cfgPre = el('div', { class: 'pre bridge-guide-config' });
  cfgPre.textContent = [
    `桥接 API 地址（建议）：${g.suggestedUrl}`,
    `同一台电脑可用：${g.localhostUrl}`,
    `技能目录：${g.config.skillsDir}（代理预填的默认值，agent 可按实际环境调整）`,
    `专属口令：${g.config.token}（和「普通连接」里是同一个，也写在压缩包的 config.json 里）`,
  ].join('\n');
  body.appendChild(cfgPre);
  const promptDetails = el('details', { class: 'bridge-guide-prompt' });
  promptDetails.appendChild(el('summary', {}, '查看给TA的安装提示词'));
  const promptArea = el('textarea', { readonly: 'readonly', rows: '8' });
  promptArea.value = g.prompt;
  promptDetails.appendChild(promptArea);
  promptDetails.addEventListener('toggle', () => {
    if (!promptDetails.open) return;
    const scroller = promptDetails.closest('.modal-body') as HTMLElement | null;
    if (!scroller) return;
    requestAnimationFrame(() => scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }));
  });
  body.appendChild(promptDetails);
  const applyGuide = (guide: BridgeGuide): void => {
    current = guide;
    ol.replaceChildren();
    for (const step of guide.tutorial) {
      const li = el('li');
      li.textContent = step;
      ol.appendChild(li);
    }
    promptArea.value = guide.prompt;
  };
  standaloneBox.addEventListener('change', async () => {
    const want = standaloneBox.checked;
    standaloneBox.disabled = true;
    const sg = await api<BridgeGuide>(
      `/v1/admin/mcp-hands/guide?endId=${encodeURIComponent(end.id)}&standalone=${want ? 1 : 0}`,
    );
    standaloneBox.disabled = !current.standaloneAllowed;
    if (!sg.ok || !sg.data) {
      standaloneBox.checked = !want;
      toast(sg.error || '更新安装引导失败', { error: true });
      return;
    }
    standaloneBox.checked = sg.data.standalone === true;
    applyGuide(sg.data);
  });
  const fill = await modal({ title: `为 ${g.name} 安装桥接`, body, confirmLabel: '好了，已装好桥接', cancelLabel: '关闭', className: 'modal-wide' });
  if (!fill) return;
  const act = await api('/v1/admin/mcp-hands/activate', 'POST', { endId: g.endId, url: g.suggestedUrl });
  if (!act.ok) {
    toast(act.error || '保存桥接连接失败', { error: true });
    return;
  }
  toast('桥接地址已自动填好并尝试连接；装好后状态会显示「桥接已连接」');
  onDone?.();
}

/** Agent 与工具页附带卡片：普通连接（每 agent 一个专属口令，把新的 agent 客户端接到代理聊天）。 */
export function renderMcpHandsCard(): HTMLElement {
  const root = card('连接 agent 客户端');
  root.appendChild(
    note('这里管「普通连接」：把新的 agent 软件接到代理聊天（每个 agent 一个专属口令）。接上后TA会出现在上面的 agent 卡片列表里，每张卡片都可以「安装桥接…」开放无会话调用。'),
  );
  const connectBox = el('div', { style: 'margin-top:10px' });
  root.appendChild(connectBox);
  const expandedConfirmed = new Set<string>();
  let lastAgentData: AgentConnPayload | null = null;

  const renderConnect = (info: AgentConnPayload): void => {
    lastAgentData = info;
    connectBox.replaceChildren();
    connectBox.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:6px' }, '普通连接（把新的 agent 客户端接到代理聊天）'));
    connectBox.appendChild(
      el(
        'div',
        { class: 'muted', style: 'font-size:12px;line-height:1.7' },
        '每个 agent 一个专属口令、一一对应：用哪个口令连进来就记成哪个 agent，不用在客户端另填 id。在 Operit / Hermes 的模型或 API 设置里填TA的 API 地址和口令。',
      ),
    );
    connectBox.appendChild(
      el(
        'div',
        { class: 'muted', style: 'font-size:12px;line-height:1.7' },
        '填好后先让客户端随便发一条测试消息，再点下面这个 agent 的「已连接并发送过测试」：代理会自动认出TA是哪个软件，并把TA的系统提示词处理进 tools.md 对应分节。',
      ),
    );
    const conns = Array.isArray(info.connections) ? info.connections : [];
    const apiBase = info.apiBase || '-';
    const chatEndpoint = info.chatEndpoint || '-';
    if (!conns.length) {
      connectBox.appendChild(
        el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' }, '还没有生成过普通连接口令。点下面按钮给第一个 agent（比如 hermes / operit）生成专属口令。'),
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
            : pill('还没用这个口令连过', 'off'),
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
              `已确认接入${c.confirmedName ? `（${c.confirmedName}）` : ''}${c.promptChars ? ` · 系统提示词 ${c.promptChars} 字已处理` : ''}；API 地址和口令已收起，要改客户端配置时再展开。`,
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
        { label: '专属口令（Bearer Token）', value: c.token || '' },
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
        const confirmBtn = button('已连接并发送过测试', 'primary', async () => {
          setLoading(confirmBtn, '正在处理系统提示词…');
          const r = await api<{
            ok?: boolean;
            name?: string;
            prompt?: { chars?: number };
            toolsSection?: { saved?: boolean; kept?: boolean; title?: string };
          }>(`/v1/admin/agent-connections/${encodeURIComponent(c.id)}/confirm`, 'POST', {});
          setLoading(confirmBtn, null);
          if (!r.ok) {
            toast(r.error || '确认失败', { error: true });
            return;
          }
          const d = r.data || {};
          const ts = d.toolsSection || {};
          const msg = ts.saved
            ? `已识别为 ${d.name}，系统提示词 ${d.prompt?.chars ?? 0} 字已保存到 tools.md（${ts.title || ''}）`
            : `已识别为 ${d.name}，tools.md 里已有该端分节（${ts.title || ''}），未覆盖`;
          toast(msg);
          await load();
        });
        confirmBtn.style.flexShrink = '0';
        btnRow.appendChild(confirmBtn);
      }
      btnRow.appendChild(
        button('复制这个 agent 的接入信息', 'ghost', async () => {
          const text = [
            `客户端：${c.name || c.id}（${c.id}）`,
            `API 地址（Base URL）：${apiBase}`,
            `专属口令（Bearer Token）：${c.token || ''}`,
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
    const addBtn = button('＋ 新增 agent 连接口令', 'ghost', async () => {
      const box = el('div');
      box.appendChild(
        el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:6px' }, '给新的 agent 起一个 id（英文小写，如 hermes / operit）并生成专属口令；同一个 id 重复点会复用同一个口令。'),
      );
      const idInput = el('input', { placeholder: 'agent id，如 hermes', type: 'text' });
      const nameInput = el('input', { placeholder: '显示名称，如 Hermes', type: 'text' });
      box.appendChild(idInput);
      box.appendChild(nameInput);
      const ok = await modal({ title: '新增 agent 连接口令', body: box, confirmLabel: '生成口令' });
      if (!ok) return;
      const r = await api('/v1/admin/agent-connections', 'POST', { id: idInput.value.trim(), name: nameInput.value.trim() });
      if (!r.ok) {
        toast(r.error || '生成失败', { error: true });
        return;
      }
      toast('已生成专属口令');
      await load();
    });
    addBtn.style.marginTop = '8px';
    connectBox.appendChild(addBtn);
  };

  const removeConnection = async (c: AgentConnection): Promise<void> => {
    const ok = await modal({
      title: `移除 ${c.name || c.id}？`,
      body: '会清理这个 agent 的全部连接记录：专属口令、桥接与远程配置、设备登记、截取的系统提示词、tools.md 里TA的分节和技能传送记录；聊天记录保留。手机上的桥接/助手文件需在手机端自行删除。移除后可重新接入。',
      confirmLabel: '移除',
      danger: true,
    });
    if (!ok) return;
    const r = await api<{ ok?: boolean; error?: string }>(`/v1/admin/agent-connections/${encodeURIComponent(c.id)}`, 'DELETE');
    toast(r.ok ? '已移除并清理相关记录' : r.error || '移除失败', { error: !r.ok });
    if (r.ok) void load();
  };

  const load = async (): Promise<void> => {
    const cc = await api<AgentConnPayload>('/v1/admin/agent-connections');
    if (cc.ok && cc.data) renderConnect(cc.data);
    else connectBox.replaceChildren(el('div', { class: 'status-box err' }, esc(cc.error || '读取连接口令失败')));
  };

  void load();
  return root;
}
